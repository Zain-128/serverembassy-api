import type { NextFunction, Request, Response } from "express";
import type { StaffRole } from "../models/index.js";
import { verifyToken, type JwtPayload } from "../lib/jwt.js";
import { AppError } from "../lib/errors.js";

declare global {
  namespace Express {
    interface Request {
      auth?: JwtPayload;
      /** The account's own permissions already cover this request. */
      permitted?: boolean;
    }
  }
}

export function requireAuth(req: Request, _res: Response, next: NextFunction) {
  const header = req.headers.authorization;
  if (!header?.startsWith("Bearer ")) {
    return next(new AppError(401, "Authentication required"));
  }
  try {
    req.auth = verifyToken(header.slice(7));
    next();
  } catch {
    next(new AppError(401, "Invalid or expired token"));
  }
}

/** The signed-in customer's id for routes guests can use too; undefined for guests and expired logins. */
export function customerIdOf(req: Request): string | undefined {
  const header = req.headers.authorization;
  if (!header?.startsWith("Bearer ")) return undefined;
  try {
    const auth = verifyToken(header.slice(7));
    return auth.type === "customer" ? auth.sub : undefined;
  } catch {
    return undefined;
  }
}

export function requireStaff(roles?: StaffRole[]) {
  return (req: Request, _res: Response, next: NextFunction) => {
    if (!req.auth || req.auth.type !== "staff") {
      return next(new AppError(403, "Staff access required"));
    }
    if (roles && !req.permitted && !roles.includes(req.auth.role as StaffRole)) {
      return next(new AppError(403, "Insufficient permissions"));
    }
    next();
  };
}

export function requireCustomer(req: Request, _res: Response, next: NextFunction) {
  if (!req.auth || req.auth.type !== "customer") {
    return next(new AppError(403, "Customer account required"));
  }
  next();
}
