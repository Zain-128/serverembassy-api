import { Types, isValidObjectId } from "mongoose";
import { Brand, Category, Product } from "../models/index.js";
import { AppError } from "../lib/errors.js";

/**
 * Product CSV export in the same Google Shopping layout the admin bulk import
 * reads (ImportPage EXPECTED_COLUMNS / product-import.service), so an exported file
 * can be edited and uploaded again.
 */
export const EXPORT_COLUMNS = [
  "id",
  "title",
  "description",
  "link",
  "price",
  "sale_price",
  "brand",
  "gtin",
  "condition",
  "image_link",
  "mpn",
  "product_type",
  "quantity",
  "shipping",
  "tax",
  "shipping_weight",
  "availability",
  "google_product_category",
  "custom_label_0",
] as const;

const CONDITION_TO_FEED: Record<string, string> = {
  new: "new",
  certified_refurbished: "refurbished",
  used: "used",
};

export const MAX_BULK_IDS = 5000;

function cleanIds(ids: string[]) {
  if (ids.length > MAX_BULK_IDS) throw new AppError(400, `At most ${MAX_BULK_IDS} products at a time`);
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

/** Mongo filter for an export: chosen ids, or every product of the store matching the search. */
function exportFilter(opts: { ids?: string[]; q?: string; store?: string }) {
  if (opts.ids?.length) return { _id: { $in: cleanIds(opts.ids) } };
  const and: Record<string, unknown>[] = [];
  if ((opts.store || "").toLowerCase().trim() === "luckygirl") {
    and.push({ $or: [{ store: "luckygirl" }, { type: "luckygirl" }] });
  } else {
    and.push({ store: { $ne: "luckygirl" }, type: { $ne: "luckygirl" } });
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
  opts: { ids?: string[]; q?: string; store?: string },
  write: (chunk: string) => void,
): Promise<number> {
  const [brands, categories] = await Promise.all([
    Brand.find().select("name").lean(),
    Category.find().select("name parentId").lean(),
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

  write("﻿" + EXPORT_COLUMNS.join(",") + "\r\n");
  let count = 0;
  const cursor = Product.find(exportFilter(opts)).sort({ createdAt: -1 }).lean().cursor();
  for await (const p of cursor) {
    const price = Number(p.price);
    const compare = Number(p.compareAtPrice);
    const onSale = Number.isFinite(compare) && compare > price;
    const images = [...((p.images as Array<{ url: string; isPrimary?: boolean; sortOrder?: number }>) ?? [])]
      .sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary) || (a.sortOrder ?? 0) - (b.sortOrder ?? 0))
      .map((i) => i.url)
      .filter(Boolean);
    const inStock = p.status === "published" && Number(p.stock) > 0;
    const row: Record<(typeof EXPORT_COLUMNS)[number], unknown> = {
      id: p.sku,
      title: p.title,
      description: p.description,
      link: p.link,
      price: money(onSale ? compare : price),
      sale_price: onSale ? money(price) : "",
      brand: brandName.get(String(p.brandId)) ?? "",
      gtin: p.gtin,
      condition: CONDITION_TO_FEED[String(p.condition)] ?? "new",
      image_link: images.join("|"),
      mpn: p.mpn,
      product_type: categoryPath(p.categoryId),
      quantity: p.stock ?? 0,
      shipping: p.shipping,
      tax: p.tax,
      shipping_weight: p.weightLbs ?? "",
      availability: inStock ? "in stock" : "out of stock",
      google_product_category: p.googleProductCategory,
      custom_label_0: p.customLabel0,
    };
    write(EXPORT_COLUMNS.map((c) => csvCell(row[c])).join(",") + "\r\n");
    count++;
  }
  return count;
}

export async function bulkDeleteProducts(ids: string[]) {
  const objectIds = cleanIds(ids);
  if (!objectIds.length) return { deleted: 0 };
  const result = await Product.deleteMany({ _id: { $in: objectIds } });
  return { deleted: result.deletedCount ?? 0 };
}
