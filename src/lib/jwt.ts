import jwt from "jsonwebtoken";
import { env } from "../config/env.js";
import type { StaffRole } from "../models/index.js";

export type JwtPayload = {
  sub: string;
  email: string;
  role: StaffRole | "customer";
  type: "staff" | "customer";
  /** Staff only: the sign-in passed two-factor (or the account needs none). */
  mfa?: boolean;
  /** Staff only: the StaffSession this login belongs to. */
  sid?: string;
};

/** The short-lived ticket between the password step and the code step of a staff sign-in. */
export type TwoFactorTicket = { sub: string; type: "2fa"; setup: boolean };

export function signTwoFactorTicket(sub: string, setup: boolean) {
  return jwt.sign({ sub, type: "2fa", setup }, env.JWT_SECRET, { expiresIn: "10m", audience: "staff-2fa" });
}

export function verifyTwoFactorTicket(ticket: string): TwoFactorTicket {
  const t = jwt.verify(ticket, env.JWT_SECRET, { audience: "staff-2fa" }) as TwoFactorTicket;
  if (t.type !== "2fa") throw new Error("Not a two-factor ticket");
  return t;
}

export function signToken(payload: Omit<JwtPayload, "type"> & { type?: JwtPayload["type"] }) {
  return jwt.sign(
    { ...payload, type: payload.type ?? "staff" },
    env.JWT_SECRET,
    { expiresIn: env.JWT_EXPIRES_IN as jwt.SignOptions["expiresIn"] },
  );
}

export function verifyToken(token: string): JwtPayload {
  const payload = jwt.verify(token, env.JWT_SECRET) as JwtPayload;
  // A two-factor ticket (or anything else) never passes for a login.
  if (payload.type !== "staff" && payload.type !== "customer") throw new Error("Not a login token");
  return payload;
}
