import express, { Router } from "express";
import { z } from "zod";
import { isValidObjectId } from "mongoose";
import { NewsletterSubscriber, Order, Product } from "../models/index.js";
import * as orderService from "../services/order.service.js";
import * as contactService from "../services/contact.service.js";
import * as stripeService from "../services/stripe.service.js";
import * as squareService from "../services/square.service.js";
import * as documentService from "../services/document.service.js";
import * as fedexService from "../services/fedex.service.js";
import * as catalogService from "../services/catalog.service.js";
import { validateBody } from "../middleware/validate.js";
import { customerIdOf } from "../middleware/auth.js";
import { generateSignedUrl, verifySignedUrl } from "../lib/signedUrl.js";
import { AppError } from "../lib/errors.js";
import { byEitherId, withIds } from "../services/product.service.js";
import { isServerEmbassy, seUnitPrice } from "../services/se-pricing.service.js";

const router = Router();

router.post(
  "/shipping-rates",
  validateBody(
    z.object({
      items: z
        .array(
          z.object({
            productId: z.string().optional(),
            sku: z.string().optional(),
            qty: z.number().int().positive().optional(),
            quantity: z.number().int().positive().optional(),
          }),
        )
        .min(1, "Cart cannot be empty"),
      shippingAddress: z
        .object({
          streetAddress: z.string().optional(),
          address: z.string().optional(),
          city: z.string().optional(),
          state: z.string().optional(),
          postalCode: z.string().optional(),
          zip: z.string().optional(),
          country: z.string().optional(),
          residential: z.boolean().optional(),
        })
        .optional()
        .default({}),
      store: z.string().optional(),
      type: z.string().optional(),
    }),
  ),
  async (req, res, next) => {
    try {
      const rawStore =
        req.body.type ||
        req.body.store ||
        (req.headers["x-store-type"] as string) ||
        (req.headers["x-store-origin"] as string) ||
        (req.headers.origin as string) ||
        "powerline";
      const storeId = stripeService.resolveStore(rawStore, req.headers.origin as string);

      const mongoIds = req.body.items
        .map((i: any) => i.productId)
        .filter((id: unknown): id is string => typeof id === "string" && isValidObjectId(id));
      const skus = req.body.items
        .map((i: any) => (typeof i.sku === "string" ? i.sku.trim() : ""))
        .filter(Boolean);

      const orConditions: Record<string, unknown>[] = [];
      if (mongoIds.length) orConditions.push(withIds(mongoIds));
      if (skus.length) orConditions.push({ sku: { $in: skus } });

      const products = orConditions.length
        ? await Product.find({ store: storeId, status: "published", $or: orConditions })
        : [];
      const productById = byEitherId(products);
      const productBySku = new Map(products.map((p) => [p.sku.toLowerCase(), p]));

      let subtotal = 0;
      const shippingItems: fedexService.ShippingItemInput[] = [];

      for (const item of req.body.items) {
        let p: any = null;
        if (item.productId && isValidObjectId(item.productId)) {
          p = productById.get(String(item.productId));
        }
        if (!p && item.sku) {
          p = productBySku.get(String(item.sku).trim().toLowerCase());
        }
        if (!p) {
          throw new AppError(400, "Invalid catalog item provided for shipping calculation.");
        }
        const qty = Math.max(1, Number(item.qty ?? item.quantity) || 1);
        subtotal += (isServerEmbassy(rawStore) ? seUnitPrice(p) : Number(p.price || 0)) * qty;
        shippingItems.push({
          sku: p.sku,
          title: p.title,
          qty,
          weightLbs: Number(p.weightLbs) || 1,
        });
      }

      const settings = await catalogService.getStoreSettings(storeId);
      const threshold = Number((settings as any)?.freeShippingThreshold ?? 199);

      const result = await fedexService.getShippingRates({
        store: storeId,
        subtotal,
        freeShippingThreshold: threshold,
        items: shippingItems,
        shippingAddress: req.body.shippingAddress,
      });

      res.json(result);
    } catch (e) {
      next(e);
    }
  },
);

// Public settings for the Square card form (no secrets).
router.get("/square/config", (req, res) => {
  const raw = (req.query.store as string) || (req.headers["x-store-origin"] as string) || "";
  res.json(squareService.getPublicSquareConfig(stripeService.resolveStore(raw, req.headers.origin as string)));
});

router.post(
  "/create-payment-intent",
  validateBody(
    z.object({
      /** Only from storefronts that do not send `items` yet; the order still checks what was paid. */
      amount: z.number().positive("Amount must be greater than 0").optional(),
      items: z
        .array(z.object({ productId: z.string().optional(), sku: z.string().optional(), qty: z.number().int().positive() }))
        .min(1, "Cart cannot be empty")
        .optional(),
      couponCode: z.string().optional(),
      shippingMethodCode: z.string().optional(),
      shippingAddress: z.record(z.unknown()).optional(),
      currency: z.string().default("usd"),
      metadata: z.record(z.string()).optional(),
      store: z.string().optional(),
    }),
  ),
  async (req, res, next) => {
    try {
      const { amount, items, couponCode, shippingMethodCode, shippingAddress, metadata } = req.body;
      const rawStore =
        req.body.store ||
        (req.headers["x-store-origin"] as string) ||
        (req.headers["x-store-type"] as string) ||
        metadata?.store ||
        (req.headers.origin as string) ||
        "powerline";
      const storeId = stripeService.resolveStore(rawStore, req.headers.origin as string);
      if (!items && amount == null) throw new AppError(400, "Cart cannot be empty");
      const amountInCents = items
        ? (await orderService.quoteOrder({ items, couponCode, shippingMethodCode, shippingAddress, store: storeId })).totalCents
        : Math.round(amount * 100);
      const result = await stripeService.createPaymentIntent(
        amountInCents,
        "usd",
        {
          store: storeId,
          ...metadata,
        },
        storeId,
      );
      res.json({ ...result, amount: amountInCents / 100 });
    } catch (e) {
      next(e);
    }
  },
);

router.post(
  "/checkout",
  validateBody(
    z.object({
      email: z.string().email("Invalid email address"),
      paymentMethod: z.enum([
        "stripe",
        "cod",
        "card",
        "paypal",
        "wire",
        "ach",
        "purchase_order",
        "net_terms",
      ]),
      paymentIntentId: z.string().optional(),
      squareSourceId: z.string().max(512).optional(),
      squareVerificationToken: z.string().max(2048).optional(),
      shippingMethodCode: z.string().optional(),
      couponCode: z.string().optional(),
      notes: z.string().max(2000).optional(),
      createAccount: z.boolean().optional(),
      password: z.string().optional(),
      store: z.string().optional(),
      type: z.string().optional(),
      tiktokUsername: z.string().optional(),
      channel: z.string().optional(),
      billingAddress: z.record(z.unknown()).optional().default({}),
      shippingAddress: z.record(z.unknown()).optional().default({}),
      items: z
        .array(
          z.object({
            productId: z.string().optional(),
            sku: z.string().optional(),
            title: z.string().optional(),
            price: z.number().optional(),
            unitPrice: z.number().optional(),
            qty: z.number().int().positive().optional(),
            quantity: z.number().int().positive().optional(),
            image: z.string().optional(),
            selectedOption: z.string().optional(),
          }),
        )
        .min(1, "Cart cannot be empty"),
    }),
  ),
  async (req, res, next) => {
    try {
      const storeOrigin =
        req.body.type || req.body.store || (req.headers["x-store-type"] as string) || (req.headers["x-store-origin"] as string) || "powerline";
      if (req.body.paymentMethod === "cod" && storeOrigin !== "luckygirl") {
        return res.status(400).json({ error: "Cash on Delivery is not available for Power Line enterprise hardware orders. Please select Card / ACH or Wire Transfer." });
      }
      if ((req.body.paymentMethod === "paypal" || req.body.paymentMethod === "net_terms") && storeOrigin !== "luckygirl") {
        return res.status(400).json({ error: `${req.body.paymentMethod} is not currently supported. Please select Credit Card / ACH or Wire Transfer.` });
      }
      const order = await orderService.createOrder({
        ...req.body,
        // From the login, never from the body: the order shows in this customer's dashboard.
        customerId: customerIdOf(req),
        store: storeOrigin,
        type: storeOrigin,
      });
      const orderNumber = (order as any).orderNumber || (order as any).id;
      const signedTrackingUrl = generateSignedUrl(`/api/orders/${orderNumber}/receipt`, {
        expiresInSeconds: 86400 * 7, // 7 days valid
        extraParams: { orderNumber, store: storeOrigin },
      });
      res.status(201).json({ ...order, signedTrackingUrl });
    } catch (e) {
      next(e);
    }
  },
);

router.post(
  "/quotes",
  validateBody(
    z.object({
      name: z.string().min(1),
      email: z.string().email(),
      phone: z.string().optional(),
      company: z.string().optional(),
      partNumber: z.string().optional(),
      quantity: z.number().int().positive().optional(),
      targetPrice: z.number().positive().optional(),
      message: z.string().optional(),
      store: z.string().optional(),
      type: z.string().optional(),
      kind: z.enum(["rfq", "rma", "b2b"]).optional(),
    }),
  ),
  async (req, res, next) => {
    try {
      const storeOrigin =
        req.body.type || req.body.store || (req.headers["x-store-type"] as string) || (req.headers["x-store-origin"] as string) || "powerline";
      const quote = await orderService.createQuote({
        ...req.body,
        store: storeOrigin,
        type: storeOrigin,
      });
      const quoteId = (quote as any).id || (quote as any)._id || "quote";
      const signedQuoteUrl = generateSignedUrl(`/api/quotes/${quoteId}/view`, {
        expiresInSeconds: 86400 * 14, // 14 days valid
        extraParams: { quoteId: String(quoteId), email: req.body.email },
      });
      res.status(201).json({ ...quote, signedQuoteUrl });
    } catch (e) {
      next(e);
    }
  },
);

router.post(
  "/newsletter",
  validateBody(z.object({ email: z.string().email(), store: z.string().optional(), type: z.string().optional() })),
  async (req, res, next) => {
    try {
      const email = req.body.email.toLowerCase();
      const store =
        req.body.type || req.body.store || (req.headers["x-store-type"] as string) || (req.headers["x-store-origin"] as string) || "powerline";
      const sub = await NewsletterSubscriber.findOneAndUpdate(
        { email },
        { email, store, type: store, unsubscribedAt: null, subscribedAt: new Date() },
        { upsert: true, new: true },
      );
      res.status(201).json(mapSubscriber(sub));
    } catch (e) {
      next(e);
    }
  },
);

router.post(
  "/contact",
  validateBody(
    z.object({
      name: z.string().min(1),
      email: z.string().email(),
      subject: z.string().optional(),
      message: z.string().min(1),
      store: z.string().optional(),
      type: z.string().optional(),
    }),
  ),
  async (req, res, next) => {
    try {
      const storeOrigin =
        req.body.type || req.body.store || (req.headers["x-store-type"] as string) || (req.headers["x-store-origin"] as string) || "powerline";
      const message = await contactService.createContactMessage({
        ...req.body,
        store: storeOrigin,
        type: storeOrigin,
      });
      res.status(201).json(message);
    } catch (e) {
      next(e);
    }
  },
);

router.get(["/orders/verify-signed", "/orders/:orderNumber/receipt"], async (req, res, next) => {
  try {
    const fullOriginalUrl = req.originalUrl;
    const verification = verifySignedUrl(fullOriginalUrl);
    if (!verification.valid) {
      return res.status(403).json({ error: verification.error || "Forbidden: Invalid or expired signed URL" });
    }
    const rawOrderNum = verification.params?.orderNumber || req.params.orderNumber;
    if (!rawOrderNum) {
      return res.status(400).json({ error: "Missing orderNumber in signed parameters" });
    }
    const orderNumber = Array.isArray(rawOrderNum) ? rawOrderNum[0] : String(rawOrderNum);
    const order = await orderService.getOrderByOrderNumber(orderNumber);
    if (!order) {
      return res.status(404).json({ error: "Order not found" });
    }
    res.json({ verified: true, order });
  } catch (e) {
    next(e);
  }
});

// Square webhook: keeps order payment status in sync (ACH clearing, failures, refunds).
// Subscribe to payment.updated at https://<api host>/api/square/webhook?store=serverembassy
router.post("/square/webhook", async (req, res) => {
  const store = stripeService.resolveStore((req.query.store as string) || "serverembassy");
  const raw: Buffer | string = (req as any).rawBody || JSON.stringify(req.body ?? {});
  const fallbackUrl = `https://${req.headers.host}${req.originalUrl}`;
  const signature = req.headers["x-square-hmacsha256-signature"] as string | undefined;
  if (!squareService.verifyWebhook(store, signature, fallbackUrl, raw)) {
    return res.status(401).json({ error: "Invalid signature" });
  }

  try {
    const event = req.body as { type?: string; data?: { object?: { payment?: any } } };
    const payment = event?.data?.object?.payment;
    if (event?.type?.startsWith("payment.") && payment?.id) {
      // Payment-link payments on admin invoices (Estimates & Invoices).
      if (await documentService.handleSquarePayment(payment).catch(() => false)) {
        res.json({ received: true });
        return;
      }
      const next = squareService.paymentStatusFromSquare(payment);
      if (next) {
        const order = await Order.findOne({ paymentProvider: "square", paymentIntentId: payment.id });
        // Never move a refunded order back, and never downgrade paid to authorized.
        const current = order?.paymentStatus;
        const allowed =
          order &&
          current !== next &&
          current !== "refunded" &&
          !(current === "paid" && (next === "authorized" || next === "failed" || next === "voided"));
        // Keep the card checks (risk, AVS, CVV) up to date either way.
        if (order) order.set("payment", { ...(order.payment ? JSON.parse(JSON.stringify(order.payment)) : {}), ...Object.fromEntries(Object.entries(squareService.paymentDetails(payment)).filter(([, v]) => v !== undefined)) });
        if (order && !allowed) await order.save();
        if (allowed) {
          order.paymentStatus = next;
          await order.save();
          console.log(`Square webhook: order ${order.orderNumber} payment ${current} -> ${next}`);
          await orderService.syncStatusWithPayment(order, next, "square-webhook");
        }
      }
    }
    res.json({ received: true });
  } catch (err) {
    console.error("Square webhook handling failed:", err);
    res.status(500).json({ error: "Webhook handling failed" });
  }
});

router.post("/stripe/webhook", express.raw({ type: "application/json" }), async (req, res) => {
  const sig = req.headers["stripe-signature"];
  if (!sig) {
    return res.status(400).json({ error: "Missing stripe-signature header" });
  }

  const rawPayload = (req as any).rawBody || req.body;
  const storeQuery = (req.query.store as string) || (req.headers["x-store-origin"] as string);
  const targetStore = storeQuery ? stripeService.resolveStore(storeQuery) : "powerline";

  const powerlineConfig = stripeService.getStripeConfig("powerline");
  const serverembassyConfig = stripeService.getStripeConfig("serverembassy");
  const luckygirlConfig = stripeService.getStripeConfig("luckygirl");

  const candidates: Array<{ store: stripeService.StoreId; secret: string }> = [];
  if (targetStore === "powerline" && powerlineConfig.webhookSecret) {
    candidates.push({ store: "powerline", secret: powerlineConfig.webhookSecret });
  } else if (targetStore === "serverembassy" && serverembassyConfig.webhookSecret) {
    candidates.push({ store: "serverembassy", secret: serverembassyConfig.webhookSecret });
  } else if (targetStore === "luckygirl" && luckygirlConfig.webhookSecret) {
    candidates.push({ store: "luckygirl", secret: luckygirlConfig.webhookSecret });
  }

  if (powerlineConfig.webhookSecret && !candidates.some((c) => c.secret === powerlineConfig.webhookSecret)) {
    candidates.push({ store: "powerline", secret: powerlineConfig.webhookSecret });
  }
  if (serverembassyConfig.webhookSecret && !candidates.some((c) => c.secret === serverembassyConfig.webhookSecret)) {
    candidates.push({ store: "serverembassy", secret: serverembassyConfig.webhookSecret });
  }
  if (luckygirlConfig.webhookSecret && !candidates.some((c) => c.secret === luckygirlConfig.webhookSecret)) {
    candidates.push({ store: "luckygirl", secret: luckygirlConfig.webhookSecret });
  }

  if (candidates.length === 0) {
    return res.status(400).json({ error: "Missing STRIPE_WEBHOOK_SECRET in environment" });
  }

  let event: any = null;
  let matchedStore: stripeService.StoreId = "powerline";
  let lastError: any = null;

  for (const candidate of candidates) {
    try {
      event = stripeService.constructWebhookEvent(rawPayload, sig as string, candidate.secret, candidate.store);
      matchedStore = candidate.store;
      break;
    } catch (err) {
      lastError = err;
    }
  }

  if (!event) {
    return res.status(400).json({ error: `Webhook signature verification failed: ${lastError?.message || "Invalid signature"}` });
  }

  try {
    const next =
      event.type === "payment_intent.succeeded" ? "paid" : event.type === "payment_intent.payment_failed" ? "failed" : null;
    if (next) {
      const pi = event.data.object as any;
      const order = await Order.findOne({ paymentIntentId: pi.id });
      const short = order && next === "paid" && (pi.currency !== "usd" || (pi.amount_received ?? 0) < Math.round(order.total * 100));
      if (short) {
        console.error(`Stripe webhook: ${pi.id} paid ${pi.amount_received} ${pi.currency} for order ${order.orderNumber} of ${order.total}; left ${order.paymentStatus}`);
      }
      // A late "failed" event (an earlier try with the same payment) never undoes a payment.
      const late = order?.paymentStatus === "paid" && next === "failed";
      if (order && !short && !late && order.paymentStatus !== next && order.paymentStatus !== "refunded") {
        order.paymentStatus = next;
        await order.save();
        await orderService.syncStatusWithPayment(order, next, "stripe-webhook");
      }
    }
    res.json({ received: true, store: matchedStore });
  } catch (err: any) {
    res.status(500).json({ error: `Webhook processing failed: ${err.message}` });
  }
});

function mapSubscriber(doc: { _id: unknown; email: string }) {
  return { id: String(doc._id), email: doc.email };
}

export default router;
