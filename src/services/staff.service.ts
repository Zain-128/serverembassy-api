import bcrypt from "bcryptjs";
import { isValidObjectId } from "mongoose";
import { StaffUser, type StaffRole } from "../models/index.js";
import { AppError } from "../lib/errors.js";
import type { JwtPayload } from "../lib/jwt.js";
import { isFullAdmin, normalizePermissions, permissionsOf } from "../lib/permissions.js";
import { isServerEmbassy } from "./se-pricing.service.js";

/** Power Line accounts are not used in, or shown by, the Server Embassy admin. */
export const barredFrom = (user: { store?: string | null }, admin?: unknown) => user.store === "powerline" && isServerEmbassy(admin);

/**
 * The account behind a staff token, read on every admin request so that a
 * disabled account, a new password or changed permissions count immediately.
 */
export async function staffFromToken(auth: JwtPayload & { iat?: number }, admin?: unknown) {
  const user = auth.type === "staff" && isValidObjectId(auth.sub) ? await StaffUser.findById(auth.sub) : null;
  if (!user || user.active === false) throw new AppError(401, "This account is no longer active");
  if (barredFrom(user, admin)) throw new AppError(401, "This account belongs to another store");
  // Token times are whole seconds.
  if (user.passwordChangedAt && (auth.iat ?? 0) < Math.floor(user.passwordChangedAt.getTime() / 1000)) {
    throw new AppError(401, "Your password was changed. Please sign in again");
  }
  return user;
}

type StaffDoc = Awaited<ReturnType<typeof staffFromToken>>;

export function mapStaff(user: StaffDoc) {
  return {
    id: String(user._id),
    email: user.email,
    fullName: user.fullName,
    role: user.role,
    active: user.active !== false,
    fullAccess: isFullAdmin(user.role),
    permissions: permissionsOf(user),
  };
}

export async function listStaff(admin?: unknown) {
  const users = await StaffUser.find().sort({ email: 1 });
  return users.filter((u) => !barredFrom(u, admin)).map(mapStaff);
}

export type StaffInput = {
  fullName?: string;
  password?: string;
  active?: boolean;
  /** "admin" opens everything; "staff" only the chosen permissions. */
  access?: "admin" | "staff";
  permissions?: string[];
};

function accessFields(access: "admin" | "staff", permissions: string[] = []) {
  if (access === "admin") return { role: "admin" as StaffRole, permissions: undefined };
  const list = normalizePermissions(permissions);
  if (!list.length) throw new AppError(400, "Choose at least one permission");
  return { role: "staff" as StaffRole, permissions: list };
}

export async function createStaff(input: StaffInput & { email: string; password: string; access: "admin" | "staff" }) {
  const email = input.email.trim().toLowerCase();
  if (await StaffUser.exists({ email })) throw new AppError(409, "A user with this email already exists");
  const user = await StaffUser.create({
    email,
    fullName: input.fullName ?? "",
    passwordHash: await bcrypt.hash(input.password, 12),
    active: true,
    ...accessFields(input.access, input.permissions),
  });
  return mapStaff(user);
}

export async function updateStaff(id: string, input: StaffInput, actor: { id: string; role: string; admin?: unknown }) {
  const user = isValidObjectId(id) ? await StaffUser.findById(id) : null;
  if (!user || barredFrom(user, actor.admin)) throw new AppError(404, "User not found");
  const self = actor.id === String(user._id);
  if (user.role === "super_admin" && actor.role !== "super_admin") {
    throw new AppError(403, "Only a super admin can change this account");
  }
  if (self && (input.active === false || input.access !== undefined)) {
    throw new AppError(400, "You can't disable your own account or change its access");
  }
  if (user.role === "super_admin" && input.access !== undefined) {
    throw new AppError(400, "A super admin always has full access");
  }
  if (input.fullName !== undefined) user.fullName = input.fullName;
  if (input.active !== undefined) user.active = input.active;
  if (input.access !== undefined) user.set(accessFields(input.access, input.permissions));
  if (input.password) {
    user.passwordHash = await bcrypt.hash(input.password, 12);
    user.passwordChangedAt = new Date();
  }
  await user.save();
  return mapStaff(user);
}
