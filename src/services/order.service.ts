import { storeKey, storeNamed } from "../lib/staff-store.js";
import { byEitherId, withIds } from "./product.service.js";
import { Types, isValidObjectId } from "mongoose";
import {
  Counter,
  Customer,
  Order,
  Product,
  Quote,
  StoreSettings,
  type OrderStatus,
  type QuoteStatus,
  type TaxExemptStatus,
} from "../models/index.js";
import { AppError, mapDoc } from "../lib/errors.js";
import { paginate, totalPagesOf, type PaginationQuery } from "../lib/paginate.js";
import * as couponService from "./coupon.service.js";
import * as stripeService from "./stripe.service.js";
import * as squareService from "./square.service.js";
import * as fedexService from "./fedex.service.js";
import { sendOrderAlert, sendOrderStatusEmail, sendQuoteAlert } from "./email.service.js";
import { carrierTrackingUrl, initialOrderStatus, orderStatusLabel } from "../lib/orderStatus.js";
import { createHmac } from "node:crypto";
import { lgsPromoDiscount, lgsShipping } from "../lib/lgs-pricing.js";
import { seInStock, seUnitPrice } from "./se-pricing.service.js";

const ORDER_NUMBER_BASE = 1000;

/**
 * Glossy Scoop option prices. A product's shade, variant or colour can carry
 * its own price, kept as a spec labelled "<Group> price" with the value
 * "<choice>=<price>". The shop's line title ends "(Shade: Medium, Color: Pink)".
 * Returns the highest price among the chosen options that have one, else null.
 */
const LGS_OPTION_GROUPS = ["Shade", "Variant", "Color"];
export function lgsOptionPrice(
  specs: Array<{ label?: string | null; value?: string | null }> | undefined,
  selectedOption: string,
): number | null {
  if (!specs?.length || !selectedOption) return null;
  const chosen = new Map<string, string>();
  for (const m of selectedOption.matchAll(/\b(Shade|Variant|Color):\s*([^,()|]+)/g)) {
    chosen.set(m[1], m[2].trim().toLowerCase());
  }
  let best: number | null = null;
  for (const group of LGS_OPTION_GROUPS) {
    const want = chosen.get(group);
    if (!want) continue;
    for (const s of specs) {
      if (s?.label !== `${group} price` || typeof s.value !== "string") continue;
      const at = s.value.lastIndexOf("=");
      if (at < 1 || s.value.slice(0, at).trim().toLowerCase() !== want) continue;
      const price = Number(s.value.slice(at + 1));
      if (Number.isFinite(price) && price > 0 && (best === null || price > best)) best = price;
    }
  }
  return best;
}

export function normalizeStoreType(val?: string): string {
  // Same reading as the product queries (storeKey). An unknown name must never pass through:
  // "se" once found Server Embassy's products but skipped its prices and payment rules.
  const named = storeNamed(val);
  if (named) return named;
  const lower = (val ?? "").toLowerCase();
  if (lower.includes("scoop")) return "luckygirl";
  if (!lower.includes("power") && (lower.includes("embassy") || lower.includes("server"))) return "serverembassy";
  return "powerline";
}

async function nextOrderNumber(store = "powerline") {
  const normStore = normalizeStoreType(store);
  const prefix = normStore === "luckygirl" ? "LGS" : normStore === "powerline" ? "PL" : "SE";
  const counterKey = `orderNumber_${prefix.toLowerCase()}`;

  let counter = await Counter.findById(counterKey);
  if (!counter) {
    const last = await Order.findOne({ orderNumber: new RegExp(`^${prefix}-`) })
      .sort({ orderNumber: -1 })
      .select("orderNumber");
    const lastSeq = last ? Number(last.orderNumber.replace(`${prefix}-`, "")) : ORDER_NUMBER_BASE;
    const initialSeq = Number.isFinite(lastSeq) ? lastSeq - ORDER_NUMBER_BASE : 0;
    try {
      counter = await Counter.create({ _id: counterKey, seq: initialSeq });
    } catch (e: unknown) {
      if ((e as { code?: number }).code !== 11000) throw e;
      counter = await Counter.findById(counterKey);
    }
  }
  const updated = await Counter.findByIdAndUpdate(counterKey, { $inc: { seq: 1 } }, { new: true });
  const seq = updated?.seq ?? counter?.seq ?? 0;
  return `${prefix}-${String(ORDER_NUMBER_BASE + seq)}`;
}

export type CheckoutInput = {
  email?: string;
  customerEmail?: string;
  customerId?: string;
  paymentMethod: "stripe" | "cod" | "card" | "paypal" | "wire" | "ach" | "purchase_order" | "net_terms";
  paymentIntentId?: string;
  /** One-time card token from the Square Web Payments SDK. */
  squareSourceId?: string;
  squareVerificationToken?: string;
  shippingMethodCode?: string;
  couponCode?: string;
  /** Customer's order comment from checkout. */
  notes?: string;
  createAccount?: boolean;
  password?: string;
  billingAddress?: Record<string, unknown>;
  shippingAddress?: Record<string, unknown>;
  items: Array<{
    productId?: string;
    sku?: string;
    title?: string;
    price?: number;
    unitPrice?: number;
    qty?: number;
    quantity?: number;
    weightLbs?: number;
    image?: string;
    selectedOption?: string;
  }>;
  store?: string;
  type?: string;
  tiktokUsername?: string;
  channel?: string;
};

/** Stripe takes the money in the browser before the order is placed, unlike Square. */
const paidWithStripe = (input: CheckoutInput) =>
  input.paymentIntentId && !input.squareSourceId && (input.paymentMethod === "stripe" || input.paymentMethod === "card")
    ? input.paymentIntentId
    : "";

/** The order a payment already paid for: sent again (lost reply, double click), the buyer gets that same order. */
async function orderForPayment(paymentIntentId: string, input: CheckoutInput) {
  const existing = await Order.findOne({ paymentIntentId });
  if (!existing) return null;
  if (existing.email !== (input.email || input.customerEmail || "").toLowerCase().trim()) {
    throw new AppError(400, "This payment transaction ID has already been applied to another order.");
  }
  return mapDoc(existing);
}

/**
 * Places the order. When it cannot be placed, whatever the reason, a Stripe payment
 * the buyer already made is refunded.
 */
export async function createOrder(input: CheckoutInput) {
  const id = input.paymentIntentId;
  if (!id) return payAndPlace(input);
  // One at a time per payment: a double click must not fail on the stock its twin just took, and refund the twin's order.
  const before = inProgress.get(id);
  const mine = (before ?? Promise.resolve()).catch(() => {}).then(() => payAndPlace(input));
  inProgress.set(id, mine);
  try {
    return await mine;
  } finally {
    if (inProgress.get(id) === mine) inProgress.delete(id);
  }
}

const inProgress = new Map<string, Promise<unknown>>();

async function payAndPlace(input: CheckoutInput) {
  if (input.paymentIntentId) {
    const existing = await orderForPayment(input.paymentIntentId, input);
    if (existing) return existing;
  }
  const intentId = paidWithStripe(input);
  try {
    return await placeOrder(input);
  } catch (e) {
    if (!intentId) throw e;
    // A parallel request with the same payment placed the order first: nothing to refund.
    const existing = await orderForPayment(intentId, input);
    if (existing) return existing;
    const store = stripeService.resolveStore(normalizeStoreType(input.type || input.store));
    const refunded = await stripeService.refundPaymentIntent(intentId, store);
    if (refunded && e instanceof AppError) {
      throw new AppError(e.statusCode, `${e.message} Your order was not placed and your card payment has been refunded.`, e.code);
    }
    throw e;
  }
}

/** The total the server will charge for a cart, to create the card payment with. */
export async function quoteOrder(input: Omit<CheckoutInput, "paymentMethod">) {
  const storeType = normalizeStoreType(input.type || input.store);
  const priced = await priceOrder({ ...input, paymentMethod: "card" }, storeType);
  if (storeType !== "serverembassy") {
    // Said before the card is charged, not after.
    const wanted = new Map<string, number>();
    for (const { productId, sku, qty } of priced.lineItems) {
      const n = (wanted.get(String(productId)) ?? 0) + qty;
      wanted.set(String(productId), n);
      if ((priced.productById.get(String(productId))?.stock ?? 0) < n) throw new AppError(400, `Insufficient stock for ${sku}`);
    }
  }
  return { totalCents: Math.round(priced.total * 100) };
}

async function placeOrder(input: CheckoutInput) {
  if (!input.items || !input.items.length) throw new AppError(400, "Cart is empty");

  const email = (input.email || input.customerEmail || "").toLowerCase().trim();
  if (!email) throw new AppError(400, "Email is required");

  const rawStore = input.type || input.store || "powerline";
  const storeType = normalizeStoreType(rawStore);

  // Server Embassy takes card and ACH bank payments, both charged through Square.
  if (
    storeType === "serverembassy" &&
    ((input.paymentMethod !== "card" && input.paymentMethod !== "ach") || !input.squareSourceId)
  ) {
    throw new AppError(400, "Server Embassy accepts card or ACH bank payments only.");
  }
  const shipCountry = String(input.shippingAddress?.country ?? "US").trim().toUpperCase();
  if (storeType === "serverembassy" && !["", "US", "USA", "UNITED STATES"].includes(shipCountry)) {
    throw new AppError(400, "We ship within the USA only.");
  }

  // Enforce payment methods for enterprise hardware
  if (input.paymentMethod === "cod" && storeType !== "luckygirl") {
    throw new AppError(
      400,
      "Cash on Delivery is not available for Power Line enterprise hardware orders. Please select Card / ACH or Wire Transfer.",
    );
  }
  if ((input.paymentMethod === "paypal" || input.paymentMethod === "net_terms") && storeType !== "luckygirl") {
    throw new AppError(
      400,
      `${input.paymentMethod} is not supported. Please select Credit Card / ACH or Wire Transfer.`,
    );
  }

  const { subtotal, discount, shippingCost, tax, total, lineItems, productById, resolvedShipping, storeId } = await priceOrder(input, storeType);

  const decremented = new Map<string, number>();
  let squarePaymentId = "";
  let squareChargedCents = 0;
  let squarePaymentDetails: ReturnType<typeof squareService.paymentDetails> | undefined;

  try {
    for (const [i, { productId, sku, qty }] of lineItems.entries()) {
      // Items named by SKU alone (Glossy Scoop's checkout) don't count down stock.
      if (!productById.has(String(input.items[i].productId ?? ""))) continue;
      const result = await Product.updateOne(
        { _id: productId, status: "published", stock: { $gte: qty } },
        { $inc: { stock: -qty } },
      );
      if (result.modifiedCount === 0) {
        // Server Embassy sells every priced product (it orders in what it lacks): no count to take.
        if (storeType === "serverembassy" && seInStock(productById.get(String(input.items[i].productId)) ?? {})) continue;
        throw new AppError(400, `Insufficient stock for ${sku}`);
      }
      decremented.set(String(productId), (decremented.get(String(productId)) ?? 0) + qty);
    }

    const expectedAmountInCents = Math.round(total * 100);
    let paymentStatus: "paid" | "authorized" | "pending" = "pending";
    let paymentProvider = "";
    const orderNumber = await nextOrderNumber(storeType);
    if ((input.paymentMethod === "card" || input.paymentMethod === "ach") && input.squareSourceId) {
      // Square: charge here, for the total computed above from catalog prices.
      // The same call takes a card token or an ACH bank-account token.
      const payment = await squareService.chargeCard({
        store: storeId,
        sourceId: input.squareSourceId,
        verificationToken: input.squareVerificationToken,
        amountCents: expectedAmountInCents,
        orderNumber,
        email,
        // Server Embassy holds card payments; staff check them and capture in the admin (bank payments can't be held).
        manualCapture: storeType === "serverembassy" && input.paymentMethod === "card",
      });
      squarePaymentDetails = squareService.paymentDetails(payment);
      squarePaymentId = payment.id;
      squareChargedCents = payment.amount_money?.amount ?? expectedAmountInCents;
      paymentProvider = "square";
      if (payment.status === "COMPLETED") paymentStatus = "paid";
      else if (payment.status === "APPROVED") paymentStatus = "authorized";
      // ACH debits start PENDING and clear in 1–3 business days.
      else if (payment.status === "PENDING" && input.paymentMethod === "ach") paymentStatus = "pending";
      else
        throw new AppError(
          402,
          input.paymentMethod === "ach"
            ? "Your bank payment was not accepted. Please try again or pay by card."
            : "Your card payment was not completed. Please try again.",
        );
    } else if (input.paymentMethod === "stripe" || input.paymentMethod === "card") {
      paymentProvider = input.paymentIntentId ? "stripe" : "";
      if (input.paymentIntentId) {
        const intent = await stripeService.retrievePaymentIntent(input.paymentIntentId, storeId);
        const isAmountValid =
          intent &&
          intent.amount >= expectedAmountInCents &&
          intent.currency.toLowerCase() === "usd";
        if (intent?.refunded) throw new AppError(409, "This card payment was already refunded. Please pay again.");
        if (intent && !isAmountValid) {
          throw new AppError(409, "The order total changed while you were paying. Please review it and try again.");
        }

        if (intent && intent.status === "succeeded" && isAmountValid) {
          paymentStatus = "paid";
        } else if (intent && intent.status === "requires_capture" && isAmountValid) {
          paymentStatus = "authorized";
        } else {
          paymentStatus = "pending";
        }
      } else {
        paymentStatus = "pending";
      }
    }

    const customer =
      input.customerId && isValidObjectId(input.customerId) ? await Customer.exists({ _id: input.customerId }) : null;
    const order = await Order.create({
      orderNumber,
      customerId: customer?._id,
      email,
      paymentMethod: input.paymentMethod,
      paymentStatus,
      ...(storeType === "serverembassy"
        ? (() => {
            const status = initialOrderStatus(paymentStatus);
            return { status, statusHistory: [{ status, at: new Date(), by: "system", note: "Order placed" }] };
          })()
        : {}),
      paymentIntentId: squarePaymentId || input.paymentIntentId || "",
      paymentProvider,
      ...(squarePaymentDetails ? { payment: squarePaymentDetails } : {}),
      shippingMethodCode: resolvedShipping.shippingMethodCode,
      shippingMethodName: resolvedShipping.shippingMethodName,
      couponCode: input.couponCode,
      notes: typeof input.notes === "string" ? input.notes.trim().slice(0, 2000) || undefined : undefined,
      subtotal,
      discount,
      shippingCost,
      tax,
      total,
      billingAddress: input.billingAddress || {},
      shippingAddress: input.shippingAddress || {},
      items: lineItems,
      store: storeType,
      type: storeType,
      tiktokUsername: (input.tiktokUsername || "").replace("@", ""),
      channel: input.channel || (storeType === "luckygirl" ? "TikTok Live" : "web"),
    });

    if (input.createAccount && input.password && !order.customerId) {
      try {
        const existing = await Customer.findOne({ email });
        if (!existing) {
          const bcryptModule = await import("bcryptjs");
          const bcryptLib = (bcryptModule as any).default || bcryptModule;
          const passwordHash = await bcryptLib.hash(input.password, 10);
          const fullName = `${(input.billingAddress as Record<string, string>)?.firstName ?? ""} ${(input.billingAddress as Record<string, string>)?.lastName ?? ""}`.trim();
          const newCust = await Customer.create({
            email,
            passwordHash,
            fullName,
            store: storeType,
            type: storeType,
          });
          order.customerId = newCust._id;
          await order.save();
        }
      } catch (err) {
        console.warn("Auto-create customer notice:", err);
      }
    }

    // The order exists from here on: a failed count must not undo it.
    if (input.couponCode) {
      await couponService.redeemCoupon(input.couponCode, storeType).catch((err) => console.error(`Coupon use of ${orderNumber} not counted:`, err));
    }

    // Asynchronously dispatch email notifications (receipt to customer, alert to operations)
    sendOrderAlert(order as any).catch((mailErr) => {
      console.error("❌ Failed to send order notification email:", mailErr);
    });

    return mapDoc(order);
  } catch (e) {
    for (const [productId, qty] of Array.from(decremented.entries())) {
      await Product.updateOne({ _id: productId }, { $inc: { stock: qty } });
    }
    if (squarePaymentId) {
      try {
        // A hold is released; a charge is refunded.
        if (squarePaymentDetails?.squareStatus === "APPROVED") await squareService.cancelPayment(storeId, squarePaymentId);
        else await squareService.refundPayment(storeId, squarePaymentId, squareChargedCents, "Order could not be created");
      } catch (refundErr) {
        console.error(`Auto-refund of Square payment ${squarePaymentId} failed:`, refundErr);
      }
    }
    // A Stripe payment is refunded by createOrder.
    throw e;
  }
}

/** Prices a cart from the catalog, settings, coupon and shipping quote; nothing comes from the browser. */
async function priceOrder(input: CheckoutInput, storeType: string) {
  const settingsKey = storeType === "serverembassy" ? "serverembassy" : "default";
  const settings =
    (await StoreSettings.findOne({ key: settingsKey })) ||
    (await StoreSettings.findOne({ key: "default" }));
  const threshold = settings?.freeShippingThreshold ?? 199;
  // Glossy Scoop sells in Pakistan: no US sales tax.
  const taxRate = storeType === "luckygirl" ? 0 : (settings?.taxRate ?? 0.07);

  // STRICT CATALOG INTEGRITY: Every item must be a real published catalog product
  const mongoIds = input.items
    .map((i) => i.productId)
    .filter((id): id is string => Boolean(id && isValidObjectId(id)));
  const skus = input.items
    .map((i) => i.sku?.trim())
    .filter((s): s is string => Boolean(s));

  const orConditions: Record<string, unknown>[] = [];
  if (mongoIds.length) orConditions.push(withIds(mongoIds));
  if (skus.length) orConditions.push({ sku: { $in: skus } });

  const products = orConditions.length
    ? await Product.find({ store: storeKey(storeType), status: "published", $or: orConditions })
    : [];

  const productById = byEitherId(products);
  const productBySku = new Map(products.map((p) => [p.sku.toLowerCase(), p]));

  // STRICT MULTI-TENANT & PAYMENT METHOD ENFORCEMENT:
  // Detect store types of all items in the cart directly from verified database records
  const hasHardwareItem = products.some((p) => p.store !== "luckygirl" && p.type !== "luckygirl");
  const hasLuckyGirlItem = products.some((p) => p.store === "luckygirl" || p.type === "luckygirl");

  // Prevent cross-business cart mixing
  if (hasHardwareItem && hasLuckyGirlItem) {
    throw new AppError(400, "Orders cannot combine consumer cosmetics with enterprise IT hardware.");
  }

  // Prevent Lucky Girl checkout loophole on hardware items
  if (hasHardwareItem && storeType === "luckygirl") {
    throw new AppError(
      400,
      "Enterprise hardware products cannot be ordered under Lucky Girl channels or settings.",
    );
  }

  // Hardware items NEVER allow Cash on Delivery, PayPal, or Net Terms under any circumstances
  if (hasHardwareItem) {
    if (input.paymentMethod === "cod") {
      throw new AppError(
        400,
        "Cash on Delivery is not available for Power Line enterprise hardware orders. Please select Card / ACH or Wire Transfer.",
      );
    }
    if (input.paymentMethod === "paypal" || input.paymentMethod === "net_terms") {
      throw new AppError(
        400,
        `${input.paymentMethod} is not accepted for enterprise hardware orders. Please select Credit Card / ACH or Wire Transfer.`,
      );
    }
  }

  // If order is placed for Power Line, reject any Lucky Girl items
  if (storeType !== "luckygirl" && hasLuckyGirlItem) {
    throw new AppError(400, "Selected items are not available on Power Line Devices.");
  }

  let subtotal = 0;
  const lineItems = input.items.map((item, idx) => {
    let p: any = null;
    if (item.productId && isValidObjectId(item.productId)) {
      p = productById.get(String(item.productId));
    }
    if (!p && item.sku) {
      p = productBySku.get(item.sku.trim().toLowerCase());
    }

    if (!p) {
      throw new AppError(
        400,
        `Invalid catalog item: "${item.title || item.sku || `Item ${idx + 1}`}". Every item must be an authentic published catalog product.`,
      );
    }

    // Server Embassy sells every priced product (se-pricing seInStock); the rest are "Call for price".
    if (storeType === "serverembassy" && !seInStock(p)) {
      throw new AppError(400, `${p.sku} has no price yet. Please remove it from your cart and call or request a quote for it.`);
    }

    const qty = Math.max(1, Number(item.qty ?? item.quantity) || 1);
    // Ignore any browser-submitted price; ALWAYS take verified price from database
    // (for Glossy Scoop, the chosen shade/variant/colour's own price when it has one).
    const unitPrice =
      storeType === "serverembassy"
        ? seUnitPrice(p)
        : storeType === "luckygirl"
          ? (lgsOptionPrice(p.specs, item.selectedOption || "") ?? p.price)
          : p.price;
    const title = p.title;
    const sku = p.sku;
    const productId = p._id;
    const weightLbs = p.weightLbs || 0;
    const image = p.images?.[0]?.url || item.image || "";
    const selectedOption = item.selectedOption || "";

    const lineTotal = unitPrice * qty;
    subtotal += lineTotal;
    return {
      productId,
      sku,
      title,
      qty,
      unitPrice,
      lineTotal,
      weightLbs,
      image,
      selectedOption,
    };
  });

  const storeId = stripeService.resolveStore(storeType);
  const resolvedShipping = storeType === "luckygirl"
    ? lgsShipping(input.shippingMethodCode, input.shippingAddress?.state)
    : await fedexService.resolveOrderShipping({
    store: storeId,
    subtotal,
    freeShippingThreshold: threshold,
    items: lineItems.map((li) => ({
      sku: li.sku,
      title: li.title,
      qty: li.qty,
      weightLbs: li.weightLbs,
    })),
    shippingAddress: input.shippingAddress as fedexService.ShippingAddressInput,
    shippingMethodCode: input.shippingMethodCode,
  });
  const shippingCost = resolvedShipping.shippingCost;

  let discount = 0;
  if (input.couponCode) {
    const promo = storeType === "luckygirl" ? lgsPromoDiscount(input.couponCode, subtotal) : null;
    discount = promo ?? (await couponService.validateCoupon(input.couponCode, subtotal, storeType)).discount;
  }
  const tax = (subtotal - discount) * taxRate;
  const total = subtotal - discount + shippingCost + tax;
  return { subtotal, discount, shippingCost, tax, total, lineItems, productById, resolvedShipping, storeId };
}

export async function listOrders(query: {
  page?: number;
  limit?: number;
  status?: OrderStatus;
  store?: string;
  type?: string;
  q?: string;
}) {
  const page = Math.max(1, query.page ?? 1);
  const limit = Math.min(100, query.limit ?? 20);
  const skip = (page - 1) * limit;

  const andClauses: Record<string, unknown>[] = [];
  if (query.status) andClauses.push({ status: query.status });

  const target = query.type || query.store;
  if (target && target !== "all") {
    const norm = normalizeStoreType(target);
    andClauses.push({
      $or: [{ store: norm }, { type: norm }, { store: target }, { type: target }],
    });
  }

  if (query.q) {
    const escaped = query.q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    andClauses.push({
      $or: [
        { orderNumber: { $regex: escaped, $options: "i" } },
        { customerEmail: { $regex: escaped, $options: "i" } },
        { "shippingAddress.name": { $regex: escaped, $options: "i" } },
      ],
    });
  }

  const filter = andClauses.length > 1 ? { $and: andClauses } : andClauses[0] || {};

  const [docs, total] = await Promise.all([
    Order.find(filter).sort({ placedAt: -1 }).skip(skip).limit(limit),
    Order.countDocuments(filter),
  ]);

  return {
    items: docs.map((d) => mapDoc(d)),
    total,
    page,
    limit,
    totalPages: Math.ceil(total / limit),
  };
}

export async function getOrder(id: string) {
  if (!isValidObjectId(id)) throw new AppError(404, "Order not found");
  const doc = await Order.findById(id);
  if (!doc) throw new AppError(404, "Order not found");
  const order = mapDoc(doc) as ReturnType<typeof mapDoc> & {
    items?: Array<{ productId?: unknown; productSlug?: string }>;
  };
  // Attach each product's current slug so the admin can link to its storefront page.
  const ids = (order.items ?? []).map((i) => String(i.productId ?? "")).filter(isValidObjectId);
  if (ids.length) {
    const products = await Product.find({ store: storeKey((order as { store?: string }).store), ...withIds(ids) }, { slug: 1, sharedId: 1 }).lean();
    const productById = byEitherId(products);
    order.items = (order.items ?? []).map((i) => ({ ...i, productSlug: productById.get(String(i.productId))?.slug ?? "" }));
  }
  return order;
}

export async function getOrderByOrderNumber(orderNumber: string) {
  const cleanNum = orderNumber.trim();
  const doc = await Order.findOne({ orderNumber: cleanNum });
  if (!doc) return null;
  return mapDoc(doc);
}

export async function listCustomerOrders(customerId: string, query: { page?: number; limit?: number }) {
  const page = Math.max(1, query.page ?? 1);
  const limit = Math.min(100, query.limit ?? 20);
  const skip = (page - 1) * limit;
  const filter = { customerId };

  const [docs, total] = await Promise.all([
    Order.find(filter).sort({ placedAt: -1 }).skip(skip).limit(limit),
    Order.countDocuments(filter),
  ]);

  return {
    items: docs.map((d) => mapDoc(d)),
    total,
    page,
    limit,
    totalPages: Math.ceil(total / limit),
  };
}

/** Server Embassy runs the full status flow with customer emails; other stores keep the old behaviour. */
function usesStatusFlow(doc: { store?: string | null; type?: string | null }) {
  return normalizeStoreType(doc.store || doc.type || "") === "serverembassy";
}

function customerNameOf(doc: { shippingAddress?: any; billingAddress?: any; email: string }) {
  const a = doc.shippingAddress || doc.billingAddress || {};
  return `${a.firstName || ""} ${a.lastName || ""}`.trim() || a.fullName || a.name || "";
}

type StatusChangeOptions = { by?: string; note?: string; notifyCustomer?: boolean };

/**
 * Moves an order to `status`, records it in the history, emails the customer
 * (Server Embassy only, unless turned off) and fires the outbound webhook.
 */
async function applyStatus(
  doc: InstanceType<typeof Order>,
  status: OrderStatus,
  opts: StatusChangeOptions & {
    shipment?: { carrier: string; service?: string; trackingNumber: string; trackingUrl?: string };
  } = {},
) {
  const previous = doc.status;
  const flow = usesStatusFlow(doc);
  const shouldEmail = flow && opts.notifyCustomer !== false && (previous !== status || Boolean(opts.shipment));
  doc.status = status;
  doc.statusHistory.push({
    status,
    at: new Date(),
    by: opts.by || "",
    note: opts.note?.trim() || "",
    customerNotified: shouldEmail,
  });
  await doc.save();

  if (shouldEmail) {
    const lastShipment = doc.shipments[doc.shipments.length - 1];
    const shipment =
      opts.shipment ??
      ((status === "dispatched" || status === "shipped") && lastShipment
        ? {
            carrier: lastShipment.carrier,
            service: lastShipment.service ?? "",
            trackingNumber: lastShipment.trackingNumber,
            trackingUrl: lastShipment.trackingUrl ?? "",
          }
        : undefined);
    sendOrderStatusEmail({
      orderNumber: doc.orderNumber,
      email: doc.email,
      store: doc.store ?? undefined,
      type: doc.type ?? undefined,
      status,
      statusLabel: orderStatusLabel(status),
      customerName: customerNameOf(doc as any),
      note: opts.note,
      total: doc.total ?? undefined,
      shipment,
    }).catch((err) => console.error("Order status email failed:", err));
    if (status === "completed" && previous !== status) {
      import("./review.service.js")
        .then((r) => r.requestReview(String(doc._id)))
        .catch((err) => console.error("Review request failed:", err));
    }
  }
  if (flow) fireOrderWebhook(doc, previous).catch(() => {});
  return mapDoc(doc);
}

/**
 * Optional outbound webhook (ORDER_WEBHOOK_URL) so other systems can follow
 * order status. Signed with ORDER_WEBHOOK_SECRET as an HMAC-SHA256 hex digest
 * in the X-Signature header.
 */
async function fireOrderWebhook(doc: InstanceType<typeof Order>, previousStatus?: string | null) {
  const url = process.env.ORDER_WEBHOOK_URL;
  if (!url) return;
  const body = JSON.stringify({
    event: "order.status_changed",
    orderNumber: doc.orderNumber,
    status: doc.status,
    statusLabel: orderStatusLabel(doc.status),
    previousStatus: previousStatus ?? null,
    paymentStatus: doc.paymentStatus,
    total: doc.total,
    email: doc.email,
    shipments: doc.shipments.map((s) => ({
      carrier: s.carrier,
      service: s.service,
      trackingNumber: s.trackingNumber,
      trackingUrl: s.trackingUrl,
      shippedAt: s.shippedAt,
    })),
    at: new Date().toISOString(),
  });
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  const secret = process.env.ORDER_WEBHOOK_SECRET;
  if (secret) headers["X-Signature"] = createHmac("sha256", secret).update(body).digest("hex");
  try {
    const res = await fetch(url, { method: "POST", headers, body, signal: AbortSignal.timeout(8000) });
    if (!res.ok) console.warn(`Order webhook ${doc.orderNumber}: HTTP ${res.status}`);
  } catch (err) {
    console.warn(`Order webhook ${doc.orderNumber} failed:`, (err as Error).message);
  }
}

export async function updateOrderStatus(id: string, status: OrderStatus, opts: StatusChangeOptions = {}) {
  if (!isValidObjectId(id)) throw new AppError(404, "Order not found");
  const doc = await Order.findById(id);
  if (!doc) throw new AppError(404, "Order not found");
  return applyStatus(doc, status, opts);
}

export async function addShipment(
  orderId: string,
  data: { carrier: string; service?: string; trackingNumber: string; trackingUrl?: string },
  opts: StatusChangeOptions & { status?: OrderStatus } = {},
) {
  if (!isValidObjectId(orderId)) throw new AppError(404, "Order not found");
  const doc = await Order.findById(orderId);
  if (!doc) throw new AppError(404, "Order not found");
  const shipment = {
    carrier: data.carrier.trim(),
    service: data.service?.trim() || "",
    trackingNumber: data.trackingNumber.trim(),
    trackingUrl: data.trackingUrl?.trim() || carrierTrackingUrl(data.carrier, data.trackingNumber),
  };
  doc.shipments.push({ ...shipment, shippedAt: new Date() });
  const status = opts.status ?? (usesStatusFlow(doc) ? "dispatched" : "shipped");
  return applyStatus(doc, status, {
    ...opts,
    note: opts.note,
    shipment,
  });
}

/**
 * Keeps the order status in step with a payment update from a webhook:
 * cleared payment → Payment Received, refund → Refunded.
 */
export async function syncStatusWithPayment(
  doc: InstanceType<typeof Order>,
  paymentStatus: string,
  by: string,
) {
  if (!usesStatusFlow(doc)) return;
  const status = doc.status as string;
  // A held card payment stays Payment Pending: staff capture it in the admin.
  if (paymentStatus === "paid" && (status === "payment_pending" || status === "pending")) {
    await applyStatus(doc, "payment_received", { by, note: "Payment cleared" });
  } else if (paymentStatus === "refunded" && status !== "refunded") {
    await applyStatus(doc, "refunded", { by, note: "Payment refunded" });
  } else if (paymentStatus === "failed" && (status === "payment_pending" || status === "pending")) {
    await applyStatus(doc, "payment_pending", { by, note: "Payment failed", notifyCustomer: false });
  }
}

// ── Card payments held on Square (Server Embassy): staff check, capture, void or refund ──

type PaymentActor = { by: string };

async function squareOrder(id: string) {
  const doc = isValidObjectId(id) ? await Order.findById(id) : null;
  if (!doc) throw new AppError(404, "Order not found");
  if (doc.paymentProvider !== "square" || !doc.paymentIntentId) throw new AppError(400, "This order has no Square payment");
  return doc;
}
const storeOfOrder = (doc: { store?: string | null; type?: string | null }) =>
  stripeService.resolveStore(doc.store || doc.type || "serverembassy");

function keepDetails(doc: InstanceType<typeof Order>, p: squareService.SquarePayment) {
  const prev = ((doc.payment as unknown as { toObject?: () => Record<string, unknown> })?.toObject?.() ?? doc.payment ?? {}) as Record<string, unknown>;
  const next = squareService.paymentDetails(p);
  const known = Object.fromEntries(Object.entries(next).filter(([, v]) => v !== undefined));
  doc.set("payment", { ...prev, ...known, holdUntil: next.holdUntil });
}

/** Reads the payment from Square again (risk, AVS, CVV, status) and follows a change made in Square's dashboard. */
export async function refreshOrderPayment(id: string, actor: PaymentActor) {
  const doc = await squareOrder(id);
  const p = await squareService.getPayment(storeOfOrder(doc), doc.paymentIntentId!);
  keepDetails(doc, p);
  const next = squareService.paymentStatusFromSquare(p);
  const current = doc.paymentStatus;
  const move =
    next && next !== current && current !== "refunded" && !(current === "paid" && (next === "authorized" || next === "failed" || next === "voided"));
  if (move) doc.paymentStatus = next;
  await doc.save();
  if (move) await syncStatusWithPayment(doc, next, actor.by);
  return mapDoc(doc);
}

/** Captures a held card payment: the customer's card is charged now. */
export async function captureOrderPayment(id: string, actor: PaymentActor & { notifyCustomer?: boolean }) {
  const doc = await squareOrder(id);
  if (doc.paymentStatus !== "authorized") throw new AppError(400, "Only a held (authorized) payment can be captured");
  const p = await squareService.completePayment(storeOfOrder(doc), doc.paymentIntentId!);
  keepDetails(doc, p);
  doc.set("payment.capturedAt", new Date());
  doc.set("payment.capturedBy", actor.by);
  doc.paymentStatus = "paid";
  await doc.save();
  if (usesStatusFlow(doc) && (doc.status === "payment_pending" || doc.status === "pending")) {
    return applyStatus(doc, "payment_received", {
      by: actor.by,
      note: `Card payment captured (Square ${doc.paymentIntentId})`,
      notifyCustomer: actor.notifyCustomer,
    });
  }
  return mapDoc(doc);
}

/** Voids a held card payment: nothing is charged, and the order is cancelled. */
export async function voidOrderPayment(id: string, actor: PaymentActor & { note?: string; notifyCustomer?: boolean }) {
  const doc = await squareOrder(id);
  if (doc.paymentStatus !== "authorized") {
    throw new AppError(400, "Only a held (authorized) payment can be voided. Refund a captured payment instead");
  }
  const p = await squareService.cancelPayment(storeOfOrder(doc), doc.paymentIntentId!);
  keepDetails(doc, p);
  doc.set("payment.voidedAt", new Date());
  doc.set("payment.voidedBy", actor.by);
  doc.paymentStatus = "voided";
  await doc.save();
  if (usesStatusFlow(doc) && doc.status !== "cancelled") {
    return applyStatus(doc, "cancelled", {
      by: actor.by,
      note: actor.note || "Card hold voided: payment not taken",
      notifyCustomer: actor.notifyCustomer ?? false,
    });
  }
  return mapDoc(doc);
}

/** Refunds a captured card payment, all of it or part. */
export async function refundOrderPayment(
  id: string,
  actor: PaymentActor & { amount?: number; reason?: string; notifyCustomer?: boolean },
) {
  const doc = await squareOrder(id);
  if (doc.paymentStatus !== "paid") {
    throw new AppError(400, doc.paymentStatus === "authorized" ? "This payment is only held: void it instead" : "Only a captured payment can be refunded");
  }
  const captured = Number(doc.payment?.amountCents ?? Math.round((doc.total ?? 0) * 100));
  const already = Number(doc.payment?.refundedCents ?? 0);
  const left = captured - already;
  const cents = actor.amount != null ? Math.round(actor.amount * 100) : left;
  if (!(cents > 0) || cents > left) throw new AppError(400, "Refund between 0.01 and " + (left / 100).toFixed(2) + " USD");
  const { refund } = await squareService.refundPayment(
    storeOfOrder(doc),
    doc.paymentIntentId!,
    cents,
    actor.reason || "Refund for order " + doc.orderNumber,
  );
  const refunds = [
    ...((doc.payment?.refunds as unknown[] | undefined) ?? []),
    { refundId: refund.id, amountCents: cents, status: refund.status, reason: actor.reason || "", by: actor.by, at: new Date() },
  ];
  doc.set("payment.refunds", refunds);
  doc.set("payment.refundedCents", already + cents);
  const full = already + cents >= captured;
  if (full) doc.paymentStatus = "refunded";
  await doc.save();
  if (full && usesStatusFlow(doc) && doc.status !== "refunded") {
    return applyStatus(doc, "refunded", { by: actor.by, note: actor.reason || "Payment refunded", notifyCustomer: actor.notifyCustomer });
  }
  return mapDoc(doc);
}

export async function listQuotes(filterParam?: { store?: string; type?: string }) {
  const filter: Record<string, unknown> = {};
  const target = filterParam?.type || filterParam?.store;
  if (target && target !== "all") {
    const norm = normalizeStoreType(target);
    filter.$or = [{ store: norm }, { type: norm }, { store: target }, { type: target }];
  }
  const docs = await Quote.find(filter).sort({ createdAt: -1 });
  return docs.map((d) => mapDoc(d));
}

export async function listQuotesPaginated(query: PaginationQuery & { store?: string; type?: string; kind?: string }) {
  const { page, limit, skip } = paginate(query);
  const filter: Record<string, unknown> = {};
  if (query.kind === "rfq" || query.kind === "rma" || query.kind === "b2b") filter.kind = query.kind;
  const target = query.type || query.store;
  if (target && target !== "all") {
    const norm = normalizeStoreType(target);
    filter.$or = [{ store: norm }, { type: norm }, { store: target }, { type: target }];
  }
  const [docs, total] = await Promise.all([
    Quote.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit),
    Quote.countDocuments(filter),
  ]);
  return {
    items: docs.map((d) => mapDoc(d)),
    total,
    page,
    limit,
    totalPages: totalPagesOf(total, limit),
  };
}

export async function createQuote(data: Record<string, unknown>) {
  const { quoteKindOf } = await import("./store-mail.service.js");
  const doc = await Quote.create({ ...data, kind: quoteKindOf(data as { kind?: string; partNumber?: string; message?: string }) });
  // Asynchronously dispatch email alerts (admin notification & customer acknowledgment)
  sendQuoteAlert(doc as any).catch((mailErr) => {
    console.error("❌ Failed to send quote notification email:", mailErr);
  });
  return mapDoc(doc);
}

export async function updateQuoteStatus(id: string, status: QuoteStatus) {
  if (!isValidObjectId(id)) throw new AppError(404, "Quote not found");
  const doc = await Quote.findByIdAndUpdate(id, { status }, { new: true });
  if (!doc) throw new AppError(404, "Quote not found");
  return mapDoc(doc);
}

export async function listCustomers(filterParam?: { store?: string; type?: string }) {
  const filter: Record<string, unknown> = {};
  const target = filterParam?.type || filterParam?.store;
  if (target && target !== "all") {
    const norm = normalizeStoreType(target);
    filter.$or = [{ store: norm }, { type: norm }, { store: target }, { type: target }];
  }
  const docs = await Customer.find(filter).select("-passwordHash").sort({ createdAt: -1 });
  const withCounts = await Promise.all(
    docs.map(async (c) => {
      const orders = await Order.countDocuments({ customerId: c._id });
      return { ...mapDoc(c), orderCount: orders };
    }),
  );
  return withCounts;
}

export async function listCustomersPaginated(query: PaginationQuery & { store?: string; type?: string }) {
  const { page, limit, skip } = paginate(query);
  const filter: Record<string, unknown> = {};
  const target = query.type || query.store;
  if (target && target !== "all") {
    const norm = normalizeStoreType(target);
    filter.$or = [{ store: norm }, { type: norm }, { store: target }, { type: target }];
  }
  const [docs, total] = await Promise.all([
    Customer.find(filter).select("-passwordHash").sort({ createdAt: -1 }).skip(skip).limit(limit),
    Customer.countDocuments(filter),
  ]);
  const withCounts = await Promise.all(
    docs.map(async (c) => {
      const orders = await Order.countDocuments({ customerId: c._id });
      return { ...mapDoc(c), orderCount: orders };
    }),
  );
  return {
    items: withCounts,
    total,
    page,
    limit,
    totalPages: totalPagesOf(total, limit),
  };
}

export async function updateCustomerTaxExempt(id: string, taxExempt: TaxExemptStatus) {
  if (!isValidObjectId(id)) throw new AppError(404, "Customer not found");
  const doc = await Customer.findByIdAndUpdate(id, { taxExempt }, { new: true }).select("-passwordHash");
  if (!doc) throw new AppError(404, "Customer not found");
  return mapDoc(doc);
}

export async function getDashboardStats(store?: string, type?: string) {
  const target = type || store;
  let storeFilter: Record<string, unknown> = {};
  if (target && target !== "all") {
    const norm = normalizeStoreType(target);
    storeFilter = { $or: [{ store: norm }, { type: norm }, { store: target }, { type: target }] };
  }

  const productFilter: Record<string, unknown> = { ...storeFilter };
  const orderFilter: Record<string, unknown> = { ...storeFilter };
  const quoteFilter: Record<string, unknown> = {
    status: "new",
    ...storeFilter,
  };

  const [productCount, orderCount, newQuotes, processingOrders] = await Promise.all([
    Product.countDocuments(productFilter),
    Order.countDocuments(orderFilter),
    Quote.countDocuments(quoteFilter),
    Order.countDocuments({ ...orderFilter, status: { $in: ["payment_received", "processing"] } }),
  ]);

  const paidMatch: Record<string, unknown> = { paymentStatus: "paid", ...storeFilter };

  const paid = await Order.aggregate([
    { $match: paidMatch },
    { $group: { _id: null, revenue: { $sum: "$total" } } },
  ]);

  return {
    productCount,
    orderCount,
    newQuotes,
    processingOrders,
    revenue: paid[0]?.revenue ?? 0,
    store: target || "all",
    type: target || "all",
  };
}
