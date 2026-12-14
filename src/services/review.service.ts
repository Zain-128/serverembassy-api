import { createHmac, timingSafeEqual } from "node:crypto";
import { isValidObjectId, Types } from "mongoose";
import { env } from "../config/env.js";
import { AppError } from "../lib/errors.js";
import { paginate, totalPagesOf } from "../lib/paginate.js";
import { storeOrigin } from "../lib/product-seo.js";
import { Order, Product, Review, type ReviewStatus } from "../models/index.js";
import { sendReviewRequest } from "./store-mail.service.js";

/**
 * Product reviews for Server Embassy, from verified buyers only.
 *
 * A completed order gets one email with a link to /review?t=<token>. The token
 * names the order and is signed, so only someone with that link can review, and
 * only the products on that order (once each). A review shows on the product
 * page, and counts towards its rating, after an admin approves it.
 *
 * Ratings are always computed from approved reviews. Product.rating and
 * Product.reviewCount hold old seed values and are not used.
 */

const STORE = "serverembassy";

const sign = (orderId: string) =>
  createHmac("sha256", env.JWT_SECRET).update(`product-review:${orderId}`).digest("base64url");

export const reviewToken = (orderId: string) => `${orderId}.${sign(orderId)}`;

async function orderFromToken(token: string) {
  const [orderId = "", sig = ""] = token.split(".");
  const invalid = new AppError(404, "This review link is not valid. Please use the link from your email.");
  if (!/^[0-9a-f]{24}$/.test(orderId)) throw invalid;
  const expected = Buffer.from(sign(orderId));
  const given = Buffer.from(sig);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw invalid;
  const order = await Order.findOne({ _id: orderId, store: STORE });
  if (!order) throw invalid;
  if (order.status !== "completed") throw new AppError(400, "This order can be reviewed once it is completed.");
  return order;
}

/** "Alex Carter" → "Alex C." */
function shortName(order: { shippingAddress?: any; billingAddress?: any }) {
  const a = order.shippingAddress || order.billingAddress || {};
  const first = String(a.firstName || a.fullName || a.name || "").trim().split(/\s+/)[0] || "";
  const last = String(a.lastName || "").trim();
  return last ? `${first} ${last[0].toUpperCase()}.`.trim() : first;
}

// ── Asking for a review ─────────────────────────────────────────────────────

async function emailReviewLink(order: InstanceType<typeof Order>, products: string[]) {
  if (!products.length) return false;
  return sendReviewRequest({
    email: order.email,
    orderNumber: order.orderNumber,
    name: shortName(order).split(" ")[0],
    products,
    url: `${storeOrigin(STORE)}/review?t=${reviewToken(String(order._id))}`,
  });
}

/**
 * "Send review link" in the admin: for orders completed before reviews existed,
 * or to remind a buyer. Only lists products they have not reviewed yet.
 */
export async function sendReviewLink(orderId: string) {
  const order = isValidObjectId(orderId) ? await Order.findOne({ _id: orderId, store: STORE }) : null;
  if (!order) throw new AppError(404, "Order not found");
  if (order.status !== "completed") {
    throw new AppError(400, "Mark the order completed first. The customer then gets the review link by email.");
  }
  const reviewed = new Set((await Review.find({ orderId: order._id }).select("productId").lean()).map((r) => String(r.productId)));
  const open = order.items.filter((i) => i.productId && !reviewed.has(String(i.productId)));
  if (!open.length) throw new AppError(400, "The customer has already reviewed everything on this order.");
  if (!(await emailReviewLink(order, open.map((i) => i.title)))) {
    throw new AppError(502, "The email was not sent. In Email Settings → Orders, check that the product review request is switched on and its mailbox works.");
  }
  const reviewRequestedAt = new Date();
  await Order.updateOne({ _id: order._id }, { $set: { reviewRequestedAt } });
  return { reviewRequestedAt };
}

/** Emails the buyer their review link when the order completes, once per order. */
export async function requestReview(orderId: string) {
  const order = await Order.findOneAndUpdate(
    { _id: orderId, store: STORE, status: "completed", reviewRequestedAt: null },
    { $set: { reviewRequestedAt: new Date() } },
    { new: true },
  );
  if (!order) return false;
  const sent = await emailReviewLink(order, order.items.filter((i) => i.productId).map((i) => i.title));
  // Not sent (email switched off or refused): leave the order open for a later try.
  if (!sent) await Order.updateOne({ _id: order._id }, { $set: { reviewRequestedAt: null } });
  return sent;
}

// ── The buyer's review page ─────────────────────────────────────────────────

export async function getReviewForm(token: string) {
  const order = await orderFromToken(token);
  const ids = order.items.map((i) => i.productId).filter(Boolean);
  const [products, reviews] = await Promise.all([
    Product.find({ _id: { $in: ids } }).select("slug images").lean(),
    Review.find({ orderId: order._id }).select("productId").lean(),
  ]);
  const seen = new Set<string>();
  const items = order.items.flatMap((i) => {
    const id = i.productId ? String(i.productId) : "";
    const product = products.find((p) => String(p._id) === id);
    if (!product || seen.has(id)) return [];
    seen.add(id);
    const images = product.images ?? [];
    return [
      {
        productId: id,
        title: i.title,
        sku: i.sku,
        slug: product.slug,
        image: (images.find((x) => x.isPrimary) ?? images[0])?.url || "",
        reviewed: reviews.some((r) => String(r.productId) === id),
      },
    ];
  });
  return { orderNumber: order.orderNumber, name: shortName(order), items };
}

export type ReviewInput = { productId: string; rating: number; title?: string; body: string; name: string };

export async function submitReview(token: string, input: ReviewInput) {
  const order = await orderFromToken(token);
  if (!order.items.some((i) => i.productId && String(i.productId) === input.productId)) {
    throw new AppError(400, "That product is not on this order.");
  }
  try {
    await Review.create({
      store: STORE,
      productId: input.productId,
      orderId: order._id,
      orderNumber: order.orderNumber,
      email: order.email,
      name: input.name,
      rating: input.rating,
      title: input.title ?? "",
      body: input.body,
    });
  } catch (err) {
    if ((err as { code?: number }).code === 11000) throw new AppError(409, "You have already reviewed this product.");
    throw err;
  }
  return { ok: true };
}

// ── Product page ────────────────────────────────────────────────────────────

export async function getProductReviews(productId: string) {
  if (!isValidObjectId(productId)) return { rating: 0, count: 0, items: [] };
  const filter = { store: STORE, productId: new Types.ObjectId(productId), status: "approved" };
  const [stats, docs] = await Promise.all([
    Review.aggregate<{ rating: number; count: number }>([
      { $match: filter },
      { $group: { _id: null, rating: { $avg: "$rating" }, count: { $sum: 1 } } },
    ]),
    Review.find(filter).sort({ createdAt: -1 }).limit(50).lean(),
  ]);
  return {
    rating: Math.round((stats[0]?.rating ?? 0) * 10) / 10,
    count: stats[0]?.count ?? 0,
    // Public fields only: never the buyer's email or order number.
    items: docs.map((r) => ({ id: String(r._id), name: r.name, rating: r.rating, title: r.title, body: r.body, createdAt: r.createdAt })),
  };
}

// ── Admin ───────────────────────────────────────────────────────────────────

export async function listReviews(query: { page?: number; limit?: number; status?: ReviewStatus }) {
  const { page, limit, skip } = paginate(query, 25);
  const filter = { store: STORE, ...(query.status ? { status: query.status } : {}) };
  const [docs, total] = await Promise.all([
    Review.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).populate("productId", "title sku slug").lean(),
    Review.countDocuments(filter),
  ]);
  return {
    items: docs.map(({ _id, productId, ...r }) => {
      const p = productId as unknown as { _id: Types.ObjectId; title: string; sku: string; slug: string } | null;
      return { id: String(_id), ...r, product: p ? { id: String(p._id), title: p.title, sku: p.sku, slug: p.slug } : null };
    }),
    total,
    page,
    limit,
    totalPages: totalPagesOf(total, limit),
  };
}

export async function setReviewStatus(id: string, status: ReviewStatus) {
  const doc = isValidObjectId(id)
    ? await Review.findOneAndUpdate({ _id: id, store: STORE }, { $set: { status } }, { new: true })
    : null;
  if (!doc) throw new AppError(404, "Review not found");
  return { id: String(doc._id), status: doc.status };
}

export async function deleteReview(id: string) {
  const doc = isValidObjectId(id) ? await Review.findOneAndDelete({ _id: id, store: STORE }) : null;
  if (!doc) throw new AppError(404, "Review not found");
}
