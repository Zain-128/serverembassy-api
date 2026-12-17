import { Types } from "mongoose";
import { Category, Product, StoreSettings } from "../models/index.js";
import { AppError } from "../lib/errors.js";

/**
 * Server Embassy prices. A product's `price` and `compareAtPrice` are its cost
 * (what Power Line also shows). Server Embassy sells at cost + card fee % +
 * profit % (added together: $100 at 4% + 10% is $114), stored in `sePrice` and
 * `seCompareAtPrice` so the store can filter, sort and charge on them.
 * Each category may set its own percents; an empty one uses its parent's, and
 * at the top the store defaults (4% and 10%).
 */
export const DEFAULT_FEE_PERCENT = 4;
export const DEFAULT_PROFIT_PERCENT = 10;
const SETTINGS_KEY = "serverembassy";
/** Lucky Girl items are not sold on Server Embassy. */
const HARDWARE = { store: { $ne: "luckygirl" }, type: { $ne: "luckygirl" } };

export const isServerEmbassy = (store?: unknown) => /server-?embassy/i.test(String(store ?? ""));

export async function getPricingDefaults() {
  const s = await StoreSettings.findOne({ key: SETTINGS_KEY }).select("feePercent profitPercent").lean();
  return {
    feePercent: s?.feePercent ?? DEFAULT_FEE_PERCENT,
    profitPercent: s?.profitPercent ?? DEFAULT_PROFIT_PERCENT,
  };
}

export async function setPricingDefaults(input: { feePercent: number; profitPercent: number }) {
  await StoreSettings.updateOne({ key: SETTINGS_KEY }, { $set: input }, { upsert: true });
  await repriceSeProducts();
  return getPricingDefaults();
}

/** Total markup % of every category, after following parents to the defaults. */
export async function categoryMarkups() {
  const [defaults, cats] = await Promise.all([
    getPricingDefaults(),
    Category.find().select("parentId seFeePercent seProfitPercent").lean(),
  ]);
  const byId = new Map(cats.map((c) => [String(c._id), c]));
  const pick = (id: string, field: "seFeePercent" | "seProfitPercent", fallback: number) => {
    const seen = new Set<string>();
    for (let c = byId.get(id); c && !seen.has(String(c._id)); c = c.parentId ? byId.get(String(c.parentId)) : undefined) {
      seen.add(String(c._id));
      if (typeof c[field] === "number") return c[field] as number;
    }
    return fallback;
  };
  const markups = new Map<string, { feePercent: number; profitPercent: number }>();
  for (const id of byId.keys()) {
    markups.set(id, { feePercent: pick(id, "seFeePercent", defaults.feePercent), profitPercent: pick(id, "seProfitPercent", defaults.profitPercent) });
  }
  return { defaults, markups };
}

const round2 = (expr: unknown) => ({ $round: [expr, 2] });

/**
 * Writes `sePrice` / `seCompareAtPrice` of the products matching `filter` (all
 * when empty). Only products whose stored value differs are written, so running
 * it again is cheap.
 */
export async function repriceSeProducts(filter: Record<string, unknown> = {}) {
  const { defaults, markups } = await categoryMarkups();
  const groups = new Map<number, Types.ObjectId[]>();
  for (const [id, m] of markups) {
    const factor = 1 + (m.feePercent + m.profitPercent) / 100;
    groups.set(factor, [...(groups.get(factor) ?? []), new Types.ObjectId(id)]);
  }
  const allIds = [...markups.keys()].map((id) => new Types.ObjectId(id));
  const jobs: Array<[number, Record<string, unknown>]> = [...groups].map(([factor, ids]) => [factor, { categoryId: { $in: ids } }]);
  // A product whose category is gone sells at the defaults.
  jobs.push([1 + (defaults.feePercent + defaults.profitPercent) / 100, { categoryId: { $nin: allIds } }]);

  let updated = 0;
  for (const [factor, byCategory] of jobs) {
    const sePrice = round2({ $multiply: [{ $ifNull: ["$price", 0] }, factor] });
    const seCompare = { $cond: [{ $gt: ["$compareAtPrice", 0] }, round2({ $multiply: ["$compareAtPrice", factor] }), null] };
    const r = await Product.updateMany(
      {
        ...HARDWARE,
        ...filter,
        ...byCategory,
        $expr: { $or: [{ $ne: ["$sePrice", sePrice] }, { $ne: [{ $ifNull: ["$seCompareAtPrice", null] }, seCompare] }] },
      },
      [{ $set: { sePrice, seCompareAtPrice: seCompare } }],
    );
    updated += r.modifiedCount;
  }
  return updated;
}

/** Re-prices in the background; for start-up. */
export function repriceSeProductsInBackground() {
  const started = Date.now();
  repriceSeProducts()
    .then((n) => n && console.log(`[se-pricing] updated ${n} Server Embassy prices in ${Math.round((Date.now() - started) / 1000)}s`))
    .catch((e) => console.error("[se-pricing] could not update prices:", e));
}

/** A product as Server Embassy shows and sells it: its own prices in place of the cost. */
export function withSePrices<T extends Record<string, unknown>>(p: T): T {
  if (!p || typeof p.sePrice !== "number") return p;
  const { sePrice, seCompareAtPrice, ...rest } = p as Record<string, unknown>;
  const out: Record<string, unknown> = { ...rest, price: sePrice };
  if (typeof seCompareAtPrice === "number" && seCompareAtPrice > 0) out.compareAtPrice = seCompareAtPrice;
  else delete out.compareAtPrice;
  return out as T;
}

/**
 * A product for a storefront visitor: Server Embassy's prices on Server Embassy,
 * the cost elsewhere, and never the other store's numbers.
 */
export function forStorefront<T extends Record<string, unknown>>(p: T, serverEmbassy: boolean): T {
  if (serverEmbassy) return withSePrices(p);
  const { sePrice: _a, seCompareAtPrice: _b, ...rest } = p as Record<string, unknown>;
  return rest as T;
}

/** A category for a storefront visitor, without the markup %. */
export function publicCategory<T extends Record<string, unknown>>(c: T): T {
  const { seFeePercent: _a, seProfitPercent: _b, ...rest } = c as Record<string, unknown>;
  if (Array.isArray(rest.children)) rest.children = (rest.children as Record<string, unknown>[]).map(publicCategory);
  return rest as T;
}

/** What one product sells for on Server Embassy (its cost until it is first priced). */
export const seUnitPrice = (p: { price?: number | null; sePrice?: number | null }) =>
  typeof p.sePrice === "number" ? p.sePrice : Number(p.price ?? 0);
