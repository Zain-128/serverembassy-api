import bcrypt from "bcryptjs";
import { Customer, StaffUser, Invite, Order } from "../models/index.js";
import { AppError } from "../lib/errors.js";
import QRCode from "qrcode";
import { isValidObjectId } from "mongoose";
import { signToken, signTwoFactorTicket, verifyTwoFactorTicket } from "../lib/jwt.js";
import { barredFrom, storeOf } from "../lib/staff-store.js";
import { hashBackupCode, matchingStep, newBackupCodes, newSecret, openSecret, otpauthUrl, sealSecret } from "../lib/totp.js";
import { mapStaff, needsTwoFactor } from "./staff.service.js";
import { startSession, type SignInFrom } from "./staff-session.service.js";

/** Repeated wrong codes lock the account's code step for a while. */
const MAX_CODE_FAILURES = 5;
const CODE_LOCK_MS = 15 * 60 * 1000;
const ISSUERS: Record<string, string> = { serverembassy: "Server Embassy Admin", powerline: "Power Line Admin" };

type StaffDoc = Parameters<typeof mapStaff>[0];

async function staffSession(user: StaffDoc, from: SignInFrom) {
  return { token: await startSession(user, from), user: mapStaff(user) };
}

/**
 * Step one of a staff sign-in: the password. Accounts that need two-factor get a ticket for
 * step two instead of a login; one without an authenticator yet also gets the QR code to scan.
 */
export async function loginStaff(email: string, password: string, admin?: unknown, from: SignInFrom = {}) {
  const user = await StaffUser.findOne({ email: email.toLowerCase() });
  if (!user || user.active === false || barredFrom(user, admin)) {
    throw new AppError(401, "Invalid email or password");
  }

  const valid = await bcrypt.compare(password, user.passwordHash);
  if (!valid) {
    throw new AppError(401, "Invalid email or password");
  }

  if (!needsTwoFactor(user)) return staffSession(user, from);
  if (user.twoFactor?.enabled && user.twoFactor.secret) {
    return { twoFactor: "verify" as const, ticket: signTwoFactorTicket(String(user._id), false) };
  }
  // Keep a secret already shown, so a QR code scanned before a page reload still works.
  let secret = user.twoFactor?.pendingSecret ? openSecret(user.twoFactor.pendingSecret) : "";
  if (!secret) {
    secret = newSecret();
    user.set("twoFactor.pendingSecret", sealSecret(secret));
    await user.save();
  }
  const url = otpauthUrl(secret, user.email, ISSUERS[storeOf(user)] ?? "Server Embassy Admin");
  return {
    twoFactor: "setup" as const,
    ticket: signTwoFactorTicket(String(user._id), true),
    secret,
    qrCode: await QRCode.toDataURL(url, { margin: 1, width: 240 }),
  };
}

/**
 * Step two: a code from the authenticator app (or a backup code). The first code after
 * setup turns two-factor on and returns the backup codes, shown once.
 */
export async function verifyStaffCode(ticket: string, code: string, admin?: unknown, from: SignInFrom = {}) {
  let t;
  try {
    t = verifyTwoFactorTicket(ticket);
  } catch {
    throw new AppError(401, "This sign-in has expired. Enter your email and password again");
  }
  const user = isValidObjectId(t.sub) ? await StaffUser.findById(t.sub) : null;
  if (!user || user.active === false || barredFrom(user, admin)) throw new AppError(401, "Invalid email or password");
  const tf = user.twoFactor;
  if (tf?.lockedUntil && tf.lockedUntil.getTime() > Date.now()) {
    throw new AppError(429, "Too many wrong codes. Try again in 15 minutes");
  }

  const setup = !tf?.enabled;
  if (setup !== t.setup) throw new AppError(401, "This sign-in has expired. Enter your email and password again");
  const sealed = setup ? tf?.pendingSecret : tf?.secret;
  if (!sealed) throw new AppError(401, "This sign-in has expired. Enter your email and password again");
  const secret = openSecret(sealed);

  const step = matchingStep(secret, code, tf?.lastStep ?? -1);
  const backupHash = !setup && step === null ? hashBackupCode(code) : "";
  const backupUsed = Boolean(backupHash) && (tf?.backupCodes ?? []).includes(backupHash);

  if (step === null && !backupUsed) {
    const failures = (tf?.failures ?? 0) + 1;
    user.set("twoFactor.failures", failures >= MAX_CODE_FAILURES ? 0 : failures);
    if (failures >= MAX_CODE_FAILURES) user.set("twoFactor.lockedUntil", new Date(Date.now() + CODE_LOCK_MS));
    await user.save();
    throw new AppError(401, "Wrong code. Check the code in your authenticator app and try again");
  }

  user.set("twoFactor.failures", 0);
  user.set("twoFactor.lockedUntil", undefined);
  if (step !== null) user.set("twoFactor.lastStep", step);
  if (backupUsed) user.set("twoFactor.backupCodes", (tf?.backupCodes ?? []).filter((h) => h !== backupHash));

  let backupCodes: string[] | undefined;
  if (setup) {
    backupCodes = newBackupCodes();
    user.set("twoFactor.enabled", true);
    user.set("twoFactor.secret", sealed);
    user.set("twoFactor.pendingSecret", undefined);
    user.set("twoFactor.enabledAt", new Date());
    user.set("twoFactor.backupCodes", backupCodes.map(hashBackupCode));
  }
  await user.save();
  return {
    ...(await staffSession(user, from)),
    ...(backupCodes ? { backupCodes } : {}),
    ...(backupUsed ? { backupCodesLeft: user.twoFactor?.backupCodes?.length ?? 0 } : {}),
  };
}

function signCustomerToken(customer: { _id: unknown; email: string }) {
  return signToken({
    sub: String(customer._id),
    email: customer.email,
    role: "customer",
    type: "customer",
  });
}

export async function registerCustomer(input: {
  email: string;
  password: string;
  fullName?: string;
  company?: string;
  phone?: string;
}) {
  const email = input.email.toLowerCase();
  const existing = await Customer.findOne({ email });
  if (existing) throw new AppError(409, "An account with this email already exists");

  const passwordHash = await bcrypt.hash(input.password, 10);
  const customer = await Customer.create({
    email,
    passwordHash,
    fullName: input.fullName ?? "",
    company: input.company,
    phone: input.phone,
  });

  return { token: signCustomerToken(customer), user: mapCustomerProfile(customer) };
}

export async function loginCustomer(email: string, password: string) {
  const customer = await Customer.findOne({ email: email.toLowerCase() });
  if (!customer?.passwordHash) {
    throw new AppError(401, "Invalid email or password");
  }

  const valid = await bcrypt.compare(password, customer.passwordHash);
  if (!valid) {
    throw new AppError(401, "Invalid email or password");
  }

  return { token: signCustomerToken(customer), user: mapCustomerProfile(customer) };
}

export async function getCustomerProfile(id: string) {
  const customer = await Customer.findById(id);
  if (!customer) throw new AppError(404, "User not found");
  return mapCustomerProfile(customer);
}

function mapCustomerProfile(customer: {
  _id: unknown;
  email: string;
  fullName: string;
  company?: string | null;
  phone?: string | null;
  taxExempt: string;
  netTermsEnabled: boolean;
}) {
  return {
    id: String(customer._id),
    email: customer.email,
    fullName: customer.fullName,
    company: customer.company ?? undefined,
    phone: customer.phone ?? undefined,
    taxExempt: customer.taxExempt,
    netTermsEnabled: customer.netTermsEnabled,
  };
}

export async function deleteCustomer(id: string, password: string) {
  const customer = await Customer.findById(id);
  if (!customer) throw new AppError(404, "Account not found");

  if (!customer.passwordHash) throw new AppError(400, "Account has no password set");

  const valid = await bcrypt.compare(password, customer.passwordHash);
  if (!valid) throw new AppError(401, "Incorrect password");

  const deletedEmail = `deleted_${String(customer._id)}@deleted.com`;

  await Order.updateMany(
    { customerId: customer._id },
    {
      $set: {
        customerId: null,
        email: deletedEmail,
        billingAddress: {},
        shippingAddress: {},
        notes: "Customer account deleted",
      },
    },
  );

  await Invite.deleteMany({ inviterId: customer._id });
  await Customer.findByIdAndDelete(id);

  return { message: "Account deleted successfully" };
}

export async function sendInvite(inviterId: string, email: string) {
  const inviter = await Customer.findById(inviterId);
  if (!inviter) throw new AppError(404, "Account not found");

  const normalizedEmail = email.toLowerCase();
  if (normalizedEmail === inviter.email.toLowerCase()) {
    throw new AppError(400, "You cannot invite yourself");
  }

  const existing = await Invite.findOne({ inviterId, email: normalizedEmail });
  if (existing) throw new AppError(409, "You have already invited this email");

  const invite = await Invite.create({ inviterId, email: normalizedEmail });

  return {
    id: String(invite._id),
    email: invite.email,
    status: invite.status,
    createdAt: invite.createdAt,
  };
}

export async function getMyInvites(inviterId: string) {
  const invites = await Invite.find({ inviterId }).sort({ createdAt: -1 });
  const inviteCount = invites.length;

  return {
    inviteCount,
    invites: invites.map((i) => ({
      id: String(i._id),
      email: i.email,
      status: i.status,
      createdAt: i.createdAt,
    })),
  };
}

export async function getInviteLeaderboard() {
  const results = await Invite.aggregate([
    { $group: { _id: "$inviterId", inviteCount: { $sum: 1 } } },
    { $sort: { inviteCount: -1, _id: 1 } },
    { $limit: 50 },
    {
      $lookup: {
        from: "customers",
        localField: "_id",
        foreignField: "_id",
        as: "customer",
      },
    },
    { $unwind: "$customer" },
    {
      $project: {
        _id: 0,
        fullName: "$customer.fullName",
        inviteCount: 1,
      },
    },
  ]);

  // The page is public: a rank and "Alex C." only, never an email, account id or full name.
  return results.map((r: { fullName?: string; inviteCount: number }, i) => {
    const [first = "", ...others] = String(r.fullName ?? "").trim().split(/\s+/);
    const last = others.at(-1);
    return { id: String(i + 1), fullName: last ? `${first} ${last[0].toUpperCase()}.` : first, inviteCount: r.inviteCount };
  });
}
