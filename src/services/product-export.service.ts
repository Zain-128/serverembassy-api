import { Types, isValidObjectId } from "mongoose";
import { Brand, Category, Product } from "../models/index.js";
import { AppError } from "../lib/errors.js";
import { storeKey } from "../lib/staff-store.js";
import { isServerEmbassy, seInStock } from "./se-pricing.service.js";
import { FEED_READY, IN_GOOGLE_FEED } from "./gmc-check.service.js";
import { defaultMetaDescription, defaultMetaTitle, productSummary, productUrl, seMetaDescriptionOf, seMetaTitleOf } from "../lib/product-seo.js";

/**
 * Product CSV export in the same Google Shopping layout the admin bulk import
 * reads (ImportPage EXPECTED_COLUMNS / product-import.service), so an exported file
 * can be edited and uploaded again. `id` is the product's own id; the import matches
 * rows on `mpn`. Column names follow Google Merchant Center where one exists.
 */
export const EXPORT_COLUMNS = [
  "id",
  "sku",
  "title",
  "description",
  "detail_description",
  "meta_title",
  "meta_description",
  "link",
  "price",
  "sale_price",
  // Server Embassy: what we pay; the import reads these back as the price.
  "cost_price",
  "cost_sale_price",
  "brand",
  "gtin",
  "condition",
  "image_link",
  "additional_image_link",
  "identifier_exists",
  "mpn",
  "product_type",
  "quantity",
  "shipping",
  "tax",
  "shipping_weight",
  "availability",
  "google_product_category",
  "custom_label_0",
  // Listed in the Google Merchant feed (the product's gmc flag).
  "google_feed",
  // The feed's own title and description; empty = the website's.
  "gmc_title",
  "gmc_description",
] as const;

/**
 * Google Merchant Center feed: only attributes Google reads. The description is the
 * detail description when one is written.
 */
export const GOOGLE_FEED_COLUMNS = [
  "id",
  "title",
  "description",
  "link",
  "image_link",
  "additional_image_link",
  "availability",
  "price",
  "sale_price",
  "brand",
  "gtin",
  "mpn",
  "identifier_exists",
  "condition",
  "google_product_category",
  "product_type",
  "shipping_weight",
  "custom_label_0",
] as const;

type Column = (typeof EXPORT_COLUMNS)[number];

const CONDITION_TO_FEED: Record<string, string> = {
  new: "new",
  certified_refurbished: "refurbished",
  used: "used",
};

export const MAX_BULK_IDS = 5000;
/** "Select every matching product" in the admin: the whole catalog fits. */
export const MAX_MATCHING = 100_000;

function cleanIds(ids: string[], max = MAX_BULK_IDS) {
  if (ids.length > max) throw new AppError(400, `At most ${MAX_BULK_IDS} products at a time`);
  return ids.filter((id) => isValidObjectId(id)).map((id) => new Types.ObjectId(id));
}

function csvCell(value: unknown): string {
  const s = value == null ? "" : String(value);
  // Spreadsheet apps treat a leading = + - @ as a formula; prefix a quote to keep it text.
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

function money(n: unknown) {
  const v = Number(n);
  return Number.isFinite(v) ? v.toFixed(2) : "";
}

/** Export cells carry their unit, as in the store's Google sheet; the import reads the number back out. */
const withUnit = (value: string, unit: string) => (value ? `${value} ${unit}` : "");

/** Free US shipping, in Google's country:region:service:price form. */
const DEFAULT_SHIPPING = "US:::0 USD";

type ExportOptions = {
  ids?: string[];
  q?: string;
  store?: string;
  categorySlug?: string;
  brandSlug?: string;
  /** Only products marked for Google Merchant Center. */
  gmcOnly?: boolean;
};

/** The category and all its subcategories. */
async function categoryWithDescendants(slug: string, store: string): Promise<Types.ObjectId[]> {
  const all = await Category.find({ store }).select("slug parentId").lean();
  const root = all.find((c) => c.slug === slug);
  if (!root) throw new AppError(404, "Category not found");
  const ids = [root._id as Types.ObjectId];
  for (let i = 0; i < ids.length; i++) {
    for (const c of all) if (c.parentId && String(c.parentId) === String(ids[i])) ids.push(c._id as Types.ObjectId);
  }
  return ids;
}

/** What the Google feed lists: ticked, published, with a price and an image (Google refuses the rest). */
export const GOOGLE_FEED_PRODUCTS = IN_GOOGLE_FEED;

/** How many products the Google feed lists now; the storefront shows it as its stock count. */
export async function countGoogleFeedProducts() {
  return Product.countDocuments(await exportFilter({ store: "serverembassy", gmcOnly: true }));
}

/** Mongo filter for an export: chosen ids, or every product of the store matching the search and filters. */
async function exportFilter(opts: ExportOptions) {
  const store = storeKey(opts.store);
  if (opts.ids?.length) return { store, _id: { $in: cleanIds(opts.ids, MAX_MATCHING) } };
  const and: Record<string, unknown>[] = [{ store }];
  // Google refuses products without a price ("Call for Price").
  if (opts.gmcOnly) and.push(GOOGLE_FEED_PRODUCTS);
  if (opts.categorySlug) and.push({ categoryId: { $in: await categoryWithDescendants(opts.categorySlug, store) } });
  if (opts.brandSlug) {
    const brand = await Brand.findOne({ store, slug: opts.brandSlug }).select("_id").lean();
    if (!brand) throw new AppError(404, "Brand not found");
    and.push({ brandId: brand._id });
  }
  if (opts.q) {
    const rx = opts.q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    and.push({
      $or: [
        { title: { $regex: rx, $options: "i" } },
        { sku: { $regex: rx, $options: "i" } },
        { description: { $regex: rx, $options: "i" } },
      ],
    });
  }
  return { $and: and };
}

/** Writes the CSV (header + one line per product) through `write`, streaming from Mongo. */
export async function exportProductsCsv(
  opts: ExportOptions,
  write: (chunk: string) => void,
  layout: "full" | "google" = "full",
): Promise<number> {
  const columns: readonly Column[] = layout === "google" ? GOOGLE_FEED_COLUMNS : EXPORT_COLUMNS;
  const [brands, categories] = await Promise.all([
    Brand.find({ store: storeKey(opts.store) }).select("name").lean(),
    Category.find({ store: storeKey(opts.store) }).select("name parentId").lean(),
  ]);
  const brandName = new Map(brands.map((b) => [String(b._id), b.name as string]));
  const catById = new Map(categories.map((c) => [String(c._id), c]));
  const pathCache = new Map<string, string>();
  const categoryPath = (id: unknown): string => {
    const key = String(id ?? "");
    if (!key) return "";
    if (pathCache.has(key)) return pathCache.get(key)!;
    const names: string[] = [];
    let cur = catById.get(key);
    for (let guard = 0; cur && guard < 20; guard++) {
      names.unshift(cur.name as string);
      cur = cur.parentId ? catById.get(String(cur.parentId)) : undefined;
    }
    const path = names.join(" > ");
    pathCache.set(key, path);
    return path;
  };

  // Google reads plain UTF-8; the byte-order mark is for spreadsheet apps.
  write((layout === "google" ? "" : "﻿") + columns.join(",") + "\r\n");
  let count = 0;
  const cursor = Product.find(await exportFilter(opts)).sort({ createdAt: -1 }).lean().cursor();
  for await (const p of cursor) {
    const cost = Number(p.price);
    const compareCost = Number(p.compareAtPrice);
    const costOnSale = Number.isFinite(compareCost) && compareCost > cost;
    // Server Embassy sells at its own prices; Power Line at cost.
    const sePriced = isServerEmbassy(opts.store) && typeof p.sePrice === "number";
    const price = sePriced ? Number(p.sePrice) : cost;
    const compare = sePriced ? Number(p.seCompareAtPrice) : compareCost;
    const onSale = Number.isFinite(compare) && compare > price;
    const images = [...((p.images as Array<{ url: string; isPrimary?: boolean; sortOrder?: number }>) ?? [])]
      .sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary) || (a.sortOrder ?? 0) - (b.sortOrder ?? 0))
      .map((i) => i.url)
      .filter(Boolean);
    // Server Embassy: every priced product is in stock (as on the storefront); elsewhere the count decides.
    const inStock = p.status === "published" && (sePriced ? seInStock(p) : Number(p.stock) > 0);
    const seo = { title: p.title, mpn: p.mpn, sku: p.sku, condition: p.condition, warranty: p.warranty, description: p.description };
    const row: Record<Column, unknown> = {
      id: p.productNo ?? String(p._id),
      sku: p.sku,
      title: p.title,
      description: p.description,
      detail_description: p.detailDescription,
      meta_title: sePriced ? seMetaTitleOf({ ...seo, seMetaTitle: p.seMetaTitle }) : p.metaTitle || defaultMetaTitle(seo),
      meta_description: sePriced ? seMetaDescriptionOf({ ...seo, seMetaDescription: p.seMetaDescription }) : p.metaDescription || defaultMetaDescription(seo),
      // Always this storefront's own page, never the supplier's address the feed came with.
      link: productUrl(p.slug, opts.store),
      price: withUnit(money(onSale ? compare : price), "usd"),
      sale_price: onSale ? withUnit(money(price), "usd") : "",
      cost_price: withUnit(money(costOnSale ? compareCost : cost), "usd"),
      cost_sale_price: costOnSale ? withUnit(money(cost), "usd") : "",
      brand: brandName.get(String(p.brandId)) ?? "",
      gtin: p.gtin,
      condition: CONDITION_TO_FEED[String(p.condition)] ?? "new",
      image_link: images[0] ?? "",
      additional_image_link: images.slice(1, 11).join(","),
      // Google needs two of brand / GTIN / MPN to call a product identifiable.
      identifier_exists: (p.gtin ? 1 : 0) + (p.mpn ? 1 : 0) + (p.brandId ? 1 : 0) >= 2 ? "yes" : "no",
      mpn: p.mpn,
      product_type: categoryPath(p.categoryId),
      quantity: p.stock ?? 0,
      // A product's own value counts only in the full form; a bare "0 USD" names no country.
      shipping: String(p.shipping ?? "").includes(":") ? p.shipping : DEFAULT_SHIPPING,
      tax: p.tax,
      shipping_weight: withUnit(String(p.weightLbs ?? ""), "lbs"),
      availability: inStock ? "in stock" : "out of stock",
      google_product_category: p.googleProductCategory,
      custom_label_0: p.customLabel0,
      google_feed: p.gmc ? "yes" : "no",
      gmc_title: p.gmcTitle,
      gmc_description: p.gmcDescription,
    };
    if (layout === "google") {
      row.price = money(onSale ? compare : price);
      row.sale_price = onSale ? money(price) : "";
      row.title = String(p.gmcTitle || "").trim() || p.title;
      row.description =
        String(p.gmcDescription || "").trim() ||
        String(p.detailDescription || "").trim() ||
        productSummary({ ...p, brand: brandName.get(String(p.brandId)), category: catById.get(String(p.categoryId))?.name } as Parameters<typeof productSummary>[0]);
      // Google wants the unit with the weight.
      row.shipping_weight = p.weightLbs != null ? `${p.weightLbs} lb` : "";
    }
    write(columns.map((c) => csvCell(row[c])).join(",") + "\r\n");
    count++;
  }
  return count;
}

export async function bulkDeleteProducts(ids: string[], store?: string) {
  const objectIds = cleanIds(ids, MAX_MATCHING);
  if (!objectIds.length) return { deleted: 0 };
  const result = await Product.deleteMany({ _id: { $in: objectIds }, ...(store ? { store: storeKey(store) } : {}) });
  return { deleted: result.deletedCount ?? 0 };
}
