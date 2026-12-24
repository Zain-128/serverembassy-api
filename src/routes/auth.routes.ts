import { StaffSession } from "../models/index.js";
import { signInFrom } from "../services/staff-session.service.js";
import { Router } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import * as authService from "../services/auth.service.js";
import { mapStaff, staffFromToken } from "../services/staff.service.js";
import { validateBody } from "../middleware/validate.js";
import { requireAuth, requireCustomer } from "../middleware/auth.js";

const router = Router();

// Password and code guessing: a few tries per address per quarter hour.
const signInLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many sign-in attempts. Try again in 15 minutes" },
});
router.use(["/login", "/customer/login"], signInLimit);

router.post(
  "/login",
  validateBody(z.object({ email: z.string().email(), password: z.string().min(1) })),
  async (req, res, next) => {
    try {
      const result = await authService.loginStaff(req.body.email, req.body.password, req.headers["x-store-origin"], signInFrom(req));
      res.json(result);
    } catch (e) {
      next(e);
    }
  },
);

router.post(
  "/login/2fa",
  validateBody(z.object({ ticket: z.string().min(1).max(2000), code: z.string().trim().min(6).max(20) })),
  async (req, res, next) => {
    try {
      res.json(await authService.verifyStaffCode(req.body.ticket, req.body.code, req.headers["x-store-origin"], signInFrom(req)));
    } catch (e) {
      next(e);
    }
  },
);

router.get("/me", requireAuth, async (req, res, next) => {
  try {
    res.json(mapStaff(await staffFromToken(req.auth!, req.headers["x-store-origin"], signInFrom(req))));
  } catch (e) {
    next(e);
  }
});

// Ends this browser's staff session (the admin's Sign out button).
router.post("/logout", requireAuth, async (req, res, next) => {
  try {
    if (req.auth?.type === "staff" && req.auth.sid) {
      await StaffSession.updateOne({ _id: req.auth.sid, staffId: req.auth.sub, revokedAt: null }, { revokedAt: new Date(), revokedBy: "self" });
    }
    res.json({ ok: true });
  } catch (e) {
    next(e);
  }
});

router.post(
  "/register",
  validateBody(
    z.object({
      email: z.string().email(),
      password: z.string().min(6, "Password must be at least 6 characters"),
      fullName: z.string().optional(),
      company: z.string().optional(),
      phone: z.string().optional(),
    }),
  ),
  async (req, res, next) => {
    try {
      res.status(201).json(await authService.registerCustomer(req.body));
    } catch (e) {
      next(e);
    }
  },
);

router.post(
  "/customer/login",
  validateBody(z.object({ email: z.string().email(), password: z.string().min(1) })),
  async (req, res, next) => {
    try {
      res.json(await authService.loginCustomer(req.body.email, req.body.password));
    } catch (e) {
      next(e);
    }
  },
);

router.get("/customer/me", requireAuth, requireCustomer, async (req, res, next) => {
  try {
    res.json(await authService.getCustomerProfile(req.auth!.sub));
  } catch (e) {
    next(e);
  }
});

router.delete(
  "/customer/account",
  requireAuth,
  requireCustomer,
  validateBody(z.object({ password: z.string().min(1) })),
  async (req, res, next) => {
    try {
      res.json(await authService.deleteCustomer(req.auth!.sub, req.body.password));
    } catch (e) {
      next(e);
    }
  },
);

router.post(
  "/customer/invite",
  requireAuth,
  requireCustomer,
  validateBody(z.object({ email: z.string().email() })),
  async (req, res, next) => {
    try {
      res.status(201).json(await authService.sendInvite(req.auth!.sub, req.body.email));
    } catch (e) {
      next(e);
    }
  },
);

router.get("/customer/invites", requireAuth, requireCustomer, async (req, res, next) => {
  try {
    res.json(await authService.getMyInvites(req.auth!.sub));
  } catch (e) {
    next(e);
  }
});

export default router;
