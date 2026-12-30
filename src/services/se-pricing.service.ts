import { Types } from "mongoose";
import { Category, Product, StoreSettings } from "../models/index.js";
import { AppError } from "../lib/errors.js";
import { env } from "../config/env.js";
import { storeNamed } from "../lib/staff-store.js";
import { productSummary, seMetaDescriptionOf, seMetaTitleOf } from "../lib/product-seo.js";

/**
 * Server Embassy prices. A Server Embassy product's `price` and `compareAtPrice`
 * are its cost (Power Line's products are separate records and sell at `price`). Server Embassy sells at cost + card fee % +
 * profit % (added together: $100 at 4% + 60% is $164), stored in `sePrice` and
 * `seCompareAtPrice` so the store can filter, sort and charge on them.
 * The profit % comes from the cost's price slab; a category may set one fixed
 * profit % and its own card fee instead, which its subcategories follow.
 */
export const DEFAULT_FEE_PERCENT = 4;
/** Costs up to and including `upTo` get `percent`; the last slab (null) is everything above. */
export type ProfitSlab = { upTo: number | null; percent: number };
export const DEFAULT_PROFIT_SLABS: ProfitSlab[] = [
  { upTo: 100, percent: 60 },
  { upTo: 200, percent: 55 },
  { upTo: 300, percent: 45 },
  { upTo: 600, percent: 40 },
  { upTo: 900, percent: 35 },
  { upTo: 1200, percent: 30 },
  { upTo: 1500, percent: 27 },
  { upTo: 2000, percent: 23 },
  { upTo: 2500, percent: 17 },
  { upTo: null, percent: 10 },
];
const SETTINGS_KEY = "serverembassy";

/** Reads store names exactly as the product queries do (lib/staff-store), so any spelling that finds these products also gets their prices. */
export const isServerEmbassy = (store?: unknown) => storeNamed(store) === "serverembassy";

export async function getPricingDefaults() {
  const s = await StoreSettings.findOne({ key: SETTINGS_KEY }).select("feePercent profitSlabs").lean();
  const slabs = (s?.profitSlabs ?? []).map((x) => ({ upTo: x.upTo ?? null, percent: x.percent }));
  return { feePercent: s?.feePercent ?? DEFAULT_FEE_PERCENT, profitSlabs: slabs.length ? slabs : DEFAULT_PROFIT_SLABS };
}

export async function setPricingDefaults(input: { feePercent: number; profitSlabs: ProfitSlab[] }) {
  const slabs = input.profitSlabs;
  slabs.forEach((slab, i) => {
    const last = i === slabs.length - 1;
    if (last !== (slab.upTo === null)) throw new AppError(400, "Only the last slab is open-ended");
    if (i > 0 && slab.upTo !== null && slab.upTo <= slabs[i - 1].upTo!) throw new AppError(400, "Each slab must end above the one before it");
  });
  await StoreSettings.updateOne({ key: SETTINGS_KEY }, { $set: input }, { upsert: true });
  await repriceSeProducts();
  return getPricingDefaults();
}

/** Every category's card fee, and its fixed profit % when it or a parent sets one (else null: by slab). */
export async function categoryMarkups() {
  const [defaults, cats] = await Promise.all([
    getPricingDefaults(),
    Category.find({ store: "serverembassy" }).select("parentId seFeePercent seProfitPercent").lean(),
  ]);
  const byId = new Map(cats.map((c) => [String(c._id), c]));
  const pick = (id: string, field: "seFeePercent" | "seProfitPercent") => {
    const seen = new Set<string>();
    for (let c = byId.get(id); c && !seen.has(String(c._id)); c = c.parentId ? byId.get(String(c.parentId)) : undefined) {
      seen.add(String(c._id));
      if (typeof c[field] === "number") return c[field] as number;
    }
    return null;
  };
  const markups = new Map<string, { feePercent: number; profitPercent: number | null }>();
  for (const id of byId.keys()) {
    markups.set(id, { feePercent: pick(id, "seFeePercent") ?? defaults.feePercent, profitPercent: pick(id, "seProfitPercent") });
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
  const slabs = defaults.profitSlabs;
  // Profit % of a product's cost, as a Mongo expression.
  const bySlab = {
    $switch: {
      branches: slabs.slice(0, -1).map((x) => ({ case: { $lte: ["$price", x.upTo] }, then: x.percent })),
      default: slabs[slabs.length - 1].percent,
    },
  };
  const groups = new Map<string, { feePercent: number; profitPercent: number | null; ids: Types.ObjectId[] }>();
  for (const [id, m] of markups) {
    const key = `${m.feePercent}|${m.profitPercent}`;
    if (!groups.has(key)) groups.set(key, { ...m, ids: [] });
    groups.get(key)!.ids.push(new Types.ObjectId(id));
  }
  const allIds = [...markups.keys()].map((id) => new Types.ObjectId(id));
  const factorOf = (fee: number, profit: number | null) =>
    profit === null ? { $add: [1, { $divide: [{ $add: [fee, bySlab] }, 100] }] } : 1 + (fee + profit) / 100;
  const jobs: Array<[unknown, Record<string, unknown>]> = [...groups.values()].map((g) => [factorOf(g.feePercent, g.profitPercent), { categoryId: { $in: g.ids } }]);
  // A product whose category is gone sells at the defaults.
  jobs.push([factorOf(defaults.feePercent, null), { categoryId: { $nin: allIds } }]);
  // Prices uploaded "as they are" get no fee and no slab.
  for (const job of jobs) job[1] = { ...job[1], seNoMarkup: { $ne: true } };
  jobs.push([1, { seNoMarkup: true }]);

  let updated = 0;
  for (const [factor, byCategory] of jobs) {
    const sePrice = round2({ $multiply: [{ $ifNull: ["$price", 0] }, factor] });
    // No crossed-out price: `compareAtPrice` came with the supplier's data (cost x 1.5) and
    // was never charged here, which Google treats as a misleading discount.
    const seCompare = null;
    const r = await Product.updateMany(
      {
        ...filter,
        store: "serverembassy",
        ...byCategory,
        $expr: { $or: [{ $ne: ["$sePrice", sePrice] }, { $ne: [{ $ifNull: ["$seCompareAtPrice", null] }, seCompare] }] },
      },
      [{ $set: { sePrice, seCompareAtPrice: seCompare } }],
    );
    updated += r.modifiedCount;
  }
  // A catalog-wide change (slabs, a category's %) must not wait for the nightly feed.
  if (updated && !Object.keys(filter).length) await refreshGoogleFeed();
  return updated;
}

async function refreshGoogleFeed() {
  if (env.NODE_ENV !== "production" && !process.env.FEED_DIR) return;
  try {
    const { generateFeed } = await import("./feed.service.js");
    const feed = await generateFeed("google-merchant.csv");
    console.log(`[se-pricing] Google feed rebuilt with the new prices: ${feed.products} products`);
  } catch (e) {
    console.error("[se-pricing] could not rebuild the Google feed:", e);
  }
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
  const { sePrice, seCompareAtPrice, seMetaTitle, seMetaDescription, seNoMarkup: _markup, ...rest } = p as Record<string, unknown>;
  const out: Record<string, unknown> = {
    ...rest,
    price: sePrice,
    description: productSummary(rest),
    metaTitle: seMetaTitleOf({ ...rest, seMetaTitle }),
    metaDescription: seMetaDescriptionOf({ ...rest, seMetaDescription }),
  };
  // Every priced product is in stock on Server Embassy (we order it in); unpriced ones are on quote.
  out.stock = seInStock({ sePrice }) ? Math.max(Number(rest.stock) || 0, 1) : 0;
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
  const { sePrice: _a, seCompareAtPrice: _b, seMetaTitle: _c, seMetaDescription: _d, seNoMarkup: _e, ...rest } = p as Record<string, unknown>;
  return rest as T;
}

/** A category for a storefront visitor, without the markup %. */
export function publicCategory<T extends Record<string, unknown>>(c: T): T {
  const { seFeePercent: _a, seProfitPercent: _b, ...rest } = c as Record<string, unknown>;
  if (Array.isArray(rest.children)) rest.children = (rest.children as Record<string, unknown>[]).map(publicCategory);
  return rest as T;
}

/** Server Embassy: a product with a selling price is in stock, whatever its stock count. */
export const seInStock = (p: { sePrice?: unknown }) => typeof p.sePrice === "number" && p.sePrice > 0;

/** What one product sells for on Server Embassy (its cost until it is first priced). */
export const seUnitPrice = (p: { price?: number | null; sePrice?: number | null }) =>
  typeof p.sePrice === "number" ? p.sePrice : Number(p.price ?? 0);
