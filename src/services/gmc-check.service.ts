import { Types, isValidObjectId } from "mongoose";
import { Product } from "../models/index.js";
import { AppError } from "../lib/errors.js";
import { isServerEmbassy } from "./se-pricing.service.js";

/**
 * Server Embassy's Google Merchant feed lists only products Google accepts: a price and an
 * image. A product ticked for the feed without them is refused when saved, and staff see
 * what is missing in the product list.
 */

export type FeedIssue = "price" | "image";

/** Mongo filter: has a price and at least one image. */
export const FEED_READY = {
  price: { $gt: 0 },
  images: { $elemMatch: { url: { $type: "string", $gt: "" } } },
};

/** Mongo filter: ticked for the feed but missing a price or an image. */
/** What the Google feed lists: ticked, published, with a price and an image. */
export const IN_GOOGLE_FEED = { gmc: true, status: "published", ...FEED_READY };
/** Ticked for the feed but left out of it (no price, no image, or not published). */
export const TICKED_NOT_IN_FEED = { gmc: true, $nor: [IN_GOOGLE_FEED] };

export const FEED_BLOCKED = {
  gmc: true,
  $or: [{ price: { $not: { $gt: 0 } } }, { images: { $not: { $elemMatch: { url: { $type: "string", $gt: "" } } } } }],
};

type Checkable = { price?: unknown; images?: unknown; gmc?: unknown };

export function feedIssues(p: Checkable): FeedIssue[] {
  const issues: FeedIssue[] = [];
  if (!(Number(p.price) > 0)) issues.push("price");
  const images = Array.isArray(p.images) ? (p.images as { url?: unknown }[]) : [];
  if (!images.some((i) => typeof i?.url === "string" && i.url.trim())) issues.push("image");
  return issues;
}

const words = (issues: FeedIssue[]) => issues.map((i) => (i === "price" ? "a price" : "an image")).join(" and ");

/** Refuses saving a Server Embassy product ticked for the feed without a price or an image. */
export function assertFeedReady(store: unknown, p: Checkable) {
  if (!isServerEmbassy(store) || p.gmc !== true) return;
  const issues = feedIssues(p);
  if (issues.length) {
    throw new AppError(400, `Add ${words(issues)} before you put this product in the Google Merchant feed`);
  }
}

/** Bulk edit: refuses ticking the feed when any selected product would be missing something. */
export async function assertBulkFeedReady(store: string, ids: string[], newPrice?: number) {
  if (!isServerEmbassy(store)) return;
  const _id = { $in: ids.filter((id) => isValidObjectId(id)).map((id) => new Types.ObjectId(id)) };
  const priceOk = newPrice != null && newPrice > 0;
  const blocked = await Product.find(
    { store, _id, $or: [...(priceOk ? [] : [{ price: { $not: { $gt: 0 } } }]), FEED_BLOCKED.$or[1]] },
    { sku: 1, price: 1, images: 1 },
  )
    .limit(1000)
    .lean();
  if (!blocked.length) return;
  const noPrice = priceOk ? 0 : blocked.filter((p) => !(Number(p.price) > 0)).length;
  const noImage = blocked.filter((p) => feedIssues(p as Checkable).includes("image")).length;
  const parts = [noPrice ? `${noPrice} without a price` : "", noImage ? `${noImage} without an image` : ""].filter(Boolean);
  const skus = blocked.slice(0, 5).map((p) => p.sku).join(", ");
  throw new AppError(
    400,
    `${blocked.length} of the selected products can't go in the Google Merchant feed (${parts.join(", ")}): ${skus}${blocked.length > 5 ? " …" : ""}. Fill them in first, or leave them out.`,
  );
}
