import express from "express";
import cors from "cors";
import helmet from "helmet";
import compression from "compression";
import rateLimit from "express-rate-limit";
import { env } from "./config/env.js";
import { AppError } from "./lib/errors.js";
import { UPLOAD_DIR } from "./services/upload.service.js";
import { errorHandler, notFound } from "./middleware/error-handler.js";
import authRoutes from "./routes/auth.routes.js";
import storeRoutes from "./routes/store.routes.js";
import checkoutRoutes from "./routes/checkout.routes.js";
import adminRoutes from "./routes/admin.routes.js";
import { feedPath } from "./services/feed.service.js";
import * as documentService from "./services/document.service.js";
import aiAgentRoutes from "./routes/ai-agent.routes.js";

export function createApp() {
  const app = express();

  app.set("trust proxy", 1);
  // Admin-uploaded images, embedded by the storefronts on other origins.
  app.use(
    "/uploads",
    (_req, res, next) => {
      res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
      res.setHeader("X-Content-Type-Options", "nosniff");
      next();
    },
    express.static(UPLOAD_DIR, { maxAge: "365d", immutable: true, index: false, dotfiles: "deny" }),
  );
  // Product feeds (Google Merchant Center fetches these daily); always the latest file.
  app.get("/feeds/:name", (req, res, next) => {
    const file = feedPath(String(req.params.name));
    if (!file) return next();
    res.setHeader("Cache-Control", "no-cache");
    res.type("text/csv; charset=utf-8");
    res.sendFile(file, { dotfiles: "deny" }, (err) => {
      if (err && !res.headersSent) res.status(404).json({ error: "Feed not generated yet" });
    });
  });
  // Customer-facing estimate / invoice / purchase order (serverembassy.com/documents/<token>
  // rewrites here). The token is the only key, so the page is noindex and never cached.
  const documentHeaders = (res: express.Response) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Robots-Tag", "noindex, nofollow");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'none'; style-src 'unsafe-inline'; img-src https: data:; script-src-attr 'unsafe-inline'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'",
    );
  };
  app.get("/documents/:token", async (req, res, next) => {
    try {
      const doc = await documentService.getByToken(String(req.params.token));
      if (!doc) return next();
      await documentService.markViewed(doc);
      const paidNotice = req.query.paid === "1";
      if (doc.type === "invoice" && doc.status !== "paid" && doc.payment?.squareOrderId) {
        await documentService.refreshPayment(doc).catch((err) => console.error("Invoice payment check failed:", err));
      }
      documentHeaders(res);
      res.type("html").send(await documentService.renderDocumentHtml(doc, { paidNotice }));
    } catch (e) {
      next(e);
    }
  });
  app.get("/documents/:token/pay", async (req, res, next) => {
    try {
      const doc = await documentService.getByToken(String(req.params.token));
      if (!doc) return next();
      const url = await documentService.ensurePaymentLink(doc);
      res.setHeader("Cache-Control", "no-store");
      res.redirect(303, url);
    } catch (e) {
      // Paid, void or Square unavailable: back to the invoice page, which says why.
      console.error("Invoice pay link failed:", e);
      const doc = await documentService.getByToken(String(req.params.token)).catch(() => null);
      if (doc) return res.redirect(303, documentService.publicUrl(doc.publicToken));
      next(e);
    }
  });
  app.use(helmet());
  app.use(compression());
  app.use(
    cors({
      origin: (origin, callback) => {
        if (!origin) return callback(null, true);
        const cleanOrigin = origin.replace(/\/$/, "").toLowerCase();

        // Exact trusted origins for Power Line Devices, Server Embassy, and configured admin sites
        const trustedOrigins = new Set([
          "https://powerlinedevices.com",
          "https://www.powerlinedevices.com",
          "https://serverembassy.com",
          "https://www.serverembassy.com",
          ...env.corsOrigins.map((o) => o.replace(/\/$/, "").toLowerCase()),
        ]);

        if (trustedOrigins.has(cleanOrigin)) {
          return callback(null, true);
        }

        // Development-only exact port allowances (never substring)
        if (env.isDev) {
          const devOrigins = new Set([
            "http://localhost:3000",
            "http://localhost:3001",
            "http://localhost:3002",
            "http://localhost:5173",
            "http://localhost:5174",
            "http://127.0.0.1:3000",
            "http://127.0.0.1:3001",
            "http://127.0.0.1:5173",
          ]);
          if (devOrigins.has(cleanOrigin)) {
            return callback(null, true);
          }
        }

        return callback(new AppError(403, "Origin not allowed by CORS"));
      },
      credentials: true,
    }),
  );
  app.use(
    express.json({
      limit: "2mb",
      verify: (req: any, _res, buf) => {
        req.rawBody = buf;
      },
    }),
  );

  // The storefronts render pages on the same server and call this API from
  // there, so every visitor's page view arrives from the server's own IP.
  // Counting those against one 300/15min bucket 429s the whole site (product
  // pages then 404). Requests from loopback or RATE_LIMIT_SKIP_IPS are exempt;
  // real visitors are still limited per IP.
  const skipIps = new Set(
    ["127.0.0.1", "::1", "::ffff:127.0.0.1"].concat(
      (process.env.RATE_LIMIT_SKIP_IPS ?? "")
        .split(",")
        .map((ip) => ip.trim())
        .filter(Boolean),
    ),
  );
  const isInternal = (ip?: string) => !!ip && (skipIps.has(ip) || skipIps.has(ip.replace(/^::ffff:/, "")));

  app.use(
    rateLimit({
      windowMs: 15 * 60 * 1000,
      max: env.isDev ? 1000 : 300,
      standardHeaders: true,
      legacyHeaders: false,
      // req.ip is the real client (trust proxy 1); the socket is always nginx on loopback.
      skip: (req) => isInternal(req.ip),
    }),
  );

  app.get("/health", (_req, res) => {
    res.json({ ok: true, service: "powerline-api" });
  });

  app.use("/api/auth", authRoutes);
  app.use("/api/store", storeRoutes);
  app.use("/api", checkoutRoutes);
  app.use("/api/checkout", checkoutRoutes);
  app.use("/api/admin", adminRoutes);
  app.use("/api", aiAgentRoutes);

  app.use(notFound);
  app.use(errorHandler);

  return app;
}
