import jwt from "jsonwebtoken";
import { isValidObjectId, Types } from "mongoose";
import { StaffSession, StaffUser } from "../models/index.js";
import { AppError } from "../lib/errors.js";
import { signToken, type JwtPayload } from "../lib/jwt.js";
import { barredFrom, storeOf } from "../lib/staff-store.js";

/** Where a sign-in came from, taken from the request. */
export type SignInFrom = { ip?: string; userAgent?: string };

/** The browser's address and user agent (trust proxy gives the real client address). */
export function signInFrom(req: { ip?: string; headers: Record<string, unknown> }): SignInFrom {
  return { ip: req.ip ?? "", userAgent: String(req.headers["user-agent"] ?? "") };
}

/** "last seen" is written at most this often, not on every request. */
const SEEN_EVERY_MS = 5 * 60 * 1000;

/** A new session and the login token that carries it. */
export async function startSession(
  user: { _id: unknown; email: string; role: string; store?: string | null },
  from: SignInFrom = {},
) {
  const sid = new Types.ObjectId();
  const token = signToken({
    sub: String(user._id),
    email: user.email,
    role: user.role as JwtPayload["role"],
    type: "staff",
    mfa: true,
    sid: String(sid),
  });
  const exp = (jwt.decode(token) as { exp?: number } | null)?.exp;
  await StaffSession.create({
    _id: sid,
    staffId: user._id,
    store: storeOf(user),
    ip: (from.ip ?? "").slice(0, 64),
    userAgent: (from.userAgent ?? "").slice(0, 400),
    expiresAt: exp ? new Date(exp * 1000) : new Date(Date.now() + 7 * 24 * 3600 * 1000),
  });
  return token;
}

/** Checks the token's session on each admin request; a signed-out one ends the login. */
export async function checkSession(staffId: string, sid: string, from: SignInFrom = {}) {
  const s = isValidObjectId(sid) ? await StaffSession.findById(sid).lean() : null;
  if (!s || String(s.staffId) !== staffId || s.revokedAt || s.expiresAt.getTime() < Date.now()) {
    throw new AppError(401, "This sign-in was ended. Please sign in again");
  }
  if (Date.now() - new Date(s.lastSeenAt).getTime() > SEEN_EVERY_MS) {
    void StaffSession.updateOne({ _id: s._id }, { lastSeenAt: new Date(), ...(from.ip ? { ip: from.ip.slice(0, 64) } : {}) }).catch(() => {});
  }
}

/** "Chrome on Windows" from a browser's user agent. */
export function deviceName(ua: string) {
  const browser =
    /Edg\//.test(ua) ? "Edge" : /OPR\/|Opera/.test(ua) ? "Opera" : /Firefox\//.test(ua) ? "Firefox" : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : /curl|node|axios|python/i.test(ua) ? "Script" : "Browser";
  const os = /iPhone/.test(ua)
    ? "iPhone"
    : /iPad/.test(ua)
      ? "iPad"
      : /Android/.test(ua)
        ? "Android"
        : /Windows/.test(ua)
          ? "Windows"
          : /Mac OS X|Macintosh/.test(ua)
            ? "Mac"
            : /Linux/.test(ua)
              ? "Linux"
              : "";
  return os ? `${browser} on ${os}` : browser;
}

function mapSession(s: { _id: unknown; staffId: unknown; ip?: string; userAgent?: string; createdAt?: Date; lastSeenAt?: Date; expiresAt: Date; revokedAt?: Date | null; revokedBy?: string | null }, currentSid?: string) {
  return {
    id: String(s._id),
    staffId: String(s.staffId),
    device: deviceName(s.userAgent ?? ""),
    userAgent: s.userAgent ?? "",
    ip: s.ip ?? "",
    signedInAt: s.createdAt,
    lastSeenAt: s.lastSeenAt,
    expiresAt: s.expiresAt,
    endedAt: s.revokedAt ?? null,
    endedBy: s.revokedBy ?? null,
    current: Boolean(currentSid) && String(s._id) === currentSid,
  };
}

/** Accounts this admin can see (its own store's). */
async function visibleStaff(admin: unknown) {
  const users = await StaffUser.find().select("email fullName role store").lean();
  return users.filter((u) => !barredFrom(u, admin));
}

/**
 * Sessions of the store's accounts: every live one, and the recently ended ones
 * (signed out, or run out) of the last 14 days.
 */
export async function listSessions(admin: unknown, currentSid?: string) {
  const users = await visibleStaff(admin);
  const ids = users.map((u) => u._id);
  const since = new Date(Date.now() - 14 * 24 * 3600 * 1000);
  const now = new Date();
  const [live, ended] = await Promise.all([
    StaffSession.find({ staffId: { $in: ids }, revokedAt: null, expiresAt: { $gt: now } }).sort({ lastSeenAt: -1 }).lean(),
    StaffSession.find({ staffId: { $in: ids }, $or: [{ revokedAt: { $gte: since } }, { expiresAt: { $gte: since, $lte: now }, revokedAt: null }] })
      .sort({ updatedAt: -1 })
      .limit(50)
      .lean(),
  ]);
  const who = new Map(users.map((u) => [String(u._id), { email: u.email, fullName: u.fullName ?? "" }]));
  const withUser = (s: Parameters<typeof mapSession>[0]) => ({ ...mapSession(s, currentSid), user: who.get(String(s.staffId)) ?? null });
  return { live: live.map(withUser), ended: ended.map(withUser) };
}

/** Signs out one session of an account this admin can see. */
export async function endSession(sessionId: string, actor: { id: string; role: string; email: string; admin: unknown }) {
  const s = isValidObjectId(sessionId) ? await StaffSession.findById(sessionId) : null;
  const owner = s ? await StaffUser.findById(s.staffId).select("role store").lean() : null;
  if (!s || !owner || barredFrom(owner, actor.admin)) throw new AppError(404, "Session not found");
  if (owner.role === "super_admin" && actor.role !== "super_admin" && String(owner._id) !== actor.id) {
    throw new AppError(403, "Only a super admin can sign out this account");
  }
  if (!s.revokedAt) {
    s.revokedAt = new Date();
    s.revokedBy = String(owner._id) === actor.id ? "self" : actor.email;
    await s.save();
  }
  return { ok: true };
}

/** Signs out every session of one account (the account itself keeps the current one when it asks). */
export async function endAllSessions(staffId: string, actor: { id: string; role: string; email: string; admin: unknown; keepSid?: string }) {
  const owner = isValidObjectId(staffId) ? await StaffUser.findById(staffId).select("role store").lean() : null;
  if (!owner || barredFrom(owner, actor.admin)) throw new AppError(404, "User not found");
  if (owner.role === "super_admin" && actor.role !== "super_admin" && String(owner._id) !== actor.id) {
    throw new AppError(403, "Only a super admin can sign out this account");
  }
  const self = String(owner._id) === actor.id;
  const r = await StaffSession.updateMany(
    { staffId: owner._id, revokedAt: null, ...(self && actor.keepSid ? { _id: { $ne: new Types.ObjectId(actor.keepSid) } } : {}) },
    { revokedAt: new Date(), revokedBy: self ? "self" : actor.email },
  );
  return { ended: r.modifiedCount };
}
