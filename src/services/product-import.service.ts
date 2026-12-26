import { Types, isValidObjectId, type AnyBulkWriteOperation } from "mongoose";
import { Brand, Category, Product, PRODUCT_CONDITIONS, PUBLISH_STATUSES } from "../models/index.js";
import { mirrorPendingInBackground } from "./image-mirror.service.js";
import { withSeoDefaults } from "./product.service.js";
import { normalizeGtin } from "../lib/gtin.js";
import { AppError } from "../lib/errors.js";
import { defaultMetaTitle, defaultSeMetaDescription } from "../lib/product-seo.js";
import { storeKey } from "../lib/staff-store.js";
import { isServerEmbassy, repriceSeProducts } from "./se-pricing.service.js";

/**
 * Bulk product import keyed on MPN.
 *
 * The MPN (manufacturer part number) is the product's identity across the
 * hardware catalog (every store except Lucky Girl, because the Server Embassy
 * and Power Line storefronts share those products). A row whose MPN already
 * exists updates that product; it never creates a second one.
 *
 * Modes:
 *  - "create": add new MPNs only; rows whose MPN exists are skipped.
 *  - "update": edit existing MPNs only; unknown MPNs are reported, not created.
 *  - "upsert": both.
 *
 * Updates are partial: only columns present in the file with a non-empty cell
 * are written, so a sheet with just `mpn,price,quantity` changes only those.
 */

export type ImportMode = "create" | "update" | "upsert";
/** Server Embassy: "slab" = the sheet's price is the cost (card fee + slab profit are added); "final" = sell at that price. */
export type ImportPricing = "slab" | "final";

export type ProductFeedRow = {
  id?: string;
  title?: string;
  description?: string;
  detailDescription?: string;
  /** Google feed's own title and description. */
  gmcTitle?: string;
  gmcDescription?: string;
  metaTitle?: string;
  metaDescription?: string;
  link?: string;
  price?: string | number;
  salePrice?: string | number;
  /** Our export's cost columns; when filled they are the price (price is then Server Embassy's own). */
  costPrice?: string | number;
  costSalePrice?: string | number;
  brand?: string;
  condition?: string;
  gtin?: string;
  imageLink?: string;
  additionalImageLink?: string;
  identifierExists?: string;
  mpn?: string;
  productType?: string;
  quantity?: string | number;
  shipping?: string;
  tax?: string;
  availability?: string;
  googleProductCategory?: string;
  /** yes / no: list the product in the Google Merchant Center feed. */
  gmc?: string;
  /** Server Embassy, yes / no: add the card fee and slab profit to this row's price (blank = the upload page's choice). */
  addSlab?: string;
  shippingWeight?: string | number;
  customLabel0?: string;
};

export type ImportIssue = { mpn: string; error: string };

export type ImportResult = {
  created: number;
  updated: number;
  /** "create" mode: MPN already in the catalog, row left alone. */
  skippedExisting: number;
  /** "update" mode: MPN not in the catalog, nothing created. */
  notFound: ImportIssue[];
  errors: ImportIssue[];
};

/** Products that share the hardware catalog (Server Embassy + Power Line). */

export const mpnKey = (value: unknown) => String(value ?? "").trim().toUpperCase();

/** Case-insensitive comparison; matches the "mpn_ci" index on products. */
const CI = { locale: "en", strength: 2 } as const;

type ExistingProduct = {
  title?: string;
  description?: string;
  condition?: string;
  _id: Types.ObjectId;
  sku: string;
  mpn?: string;
  price: number;
  compareAtPrice?: number;
};

/**
 * The store's existing products for these MPN keys. Matching is case-insensitive;
 * an older product with no MPN whose SKU equals the MPN counts as a match too.
 * More than one product on a key is reported as ambiguous.
 */
async function findByMpn(keys: string[], store: string) {
  if (!keys.length) return new Map<string, ExistingProduct[]>();
  const fields = "sku mpn title description condition price compareAtPrice";
  const [byMpn, bySku] = await Promise.all([
    Product.find({ store: storeKey(store), mpn: { $in: keys } }).collation(CI).select(fields).lean<ExistingProduct[]>(),
    Product.find({ store: storeKey(store), mpn: { $in: ["", null] }, sku: { $in: keys } }).collation(CI).select(fields).lean<ExistingProduct[]>(),
  ]);
  const docs = [...byMpn, ...bySku];

  const byKey = new Map<string, ExistingProduct[]>();
  for (const d of docs) {
    const key = mpnKey(d.mpn) || mpnKey(d.sku);
    const list = byKey.get(key) ?? [];
    if (!list.some((x) => String(x._id) === String(d._id))) list.push(d);
    byKey.set(key, list);
  }
  return byKey;
}

/** Which of these MPNs already exist (for the pre-import check). */
export async function checkMpns(mpns: string[], store: string) {
  const keys = [...new Set(mpns.map(mpnKey).filter(Boolean))];
  const byKey = await findByMpn(keys, store);
  const existing: string[] = [];
  const ambiguous: Array<{ mpn: string; skus: string[] }> = [];
  for (const [key, list] of byKey) {
    existing.push(key);
    if (list.length > 1) ambiguous.push({ mpn: key, skus: list.map((p) => p.sku) });
  }
  return { existing, ambiguous };
}

/* ------------------------------------------------------------------ helpers */

function clean(value: unknown) {
  return value == null ? "" : String(value).trim();
}

function toNumber(value: unknown): number | undefined {
  const s = clean(value);
  if (!s) return undefined;
  const parsed = parseFloat(s.replace(/[^0-9.-]/g, ""));
  return Number.isFinite(parsed) ? parsed : undefined;
}

function slugify(value: string) {
  return value
    .toLowerCase()
    .trim()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 120)
    .replace(/-+$/g, "");
}

/** "Network & Accessories" and "network accessories" compare equal. */
function nameKey(value: string) {
  return value
    .toLowerCase()
    .replace(/&/g, " ")
    .replace(/\band\b/g, " ")
    .replace(/[^a-z0-9]+/g, "");
}

const escapeRx = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const FEED_CONDITION: Record<string, (typeof PRODUCT_CONDITIONS)[number]> = {
  new: "new",
  refurbished: "certified_refurbished",
  "certified refurbished": "certified_refurbished",
  certified_refurbished: "certified_refurbished",
  used: "used",
};

async function freeValue(field: "sku" | "slug", base: string, store: string) {
  let candidate = base;
  for (let i = 2; await Product.exists({ store, [field]: candidate }); i++) candidate = `${base}-${i}`;
  return candidate;
}

async function freeSlugFor(model: typeof Brand | typeof Category, base: string, store: string) {
  let candidate = base || "item";
  for (let i = 2; await model.exists({ store, slug: candidate }); i++) candidate = `${base || "item"}-${i}`;
  return candidate;
}

/** The store's brand by name (case-insensitive), created when missing. */
class BrandResolver {
  constructor(private store: string) {}
  private cache = new Map<string, Types.ObjectId>();
  async resolve(name: string) {
    const n = clean(name);
    if (!n) return null;
    const key = n.toLowerCase();
    const hit = this.cache.get(key);
    if (hit) return hit;
    const found = await Brand.findOne({ store: this.store, name: { $regex: `^${escapeRx(n)}$`, $options: "i" } }).select("_id").lean<{ _id: Types.ObjectId }>();
    const id = found?._id ?? (await Brand.create({ store: this.store, name: n, slug: await freeSlugFor(Brand, slugify(n), this.store) }))._id;
    this.cache.set(key, id);
    return id;
  }
}

/**
 * Category from a "Parent > Child" path, reusing existing categories by a
 * loose name match so "Network Accessories" finds "Network & Accessories".
 * A single-segment path ("Solid State Drives") matches that category wherever
 * it sits in the tree before a new top-level one is made.
 */
class CategoryResolver {
  constructor(private store: string) {}
  private all: Array<{ id: Types.ObjectId; key: string; parentId: string }> | null = null;
  private cache = new Map<string, Types.ObjectId>();

  private async load() {
    if (!this.all) {
      const cats = await Category.find({ store: this.store }).select("name parentId").lean<Array<{ _id: Types.ObjectId; name: string; parentId?: Types.ObjectId | null }>>();
      this.all = cats.map((c) => ({ id: c._id, key: nameKey(c.name), parentId: c.parentId ? String(c.parentId) : "" }));
    }
    return this.all;
  }

  async resolve(path: string) {
    const segments = clean(path).split(">").map((s) => s.trim()).filter(Boolean);
    if (!segments.length) return null;
    const cacheKey = segments.map(nameKey).join(">");
    const hit = this.cache.get(cacheKey);
    if (hit) return hit;

    const all = await this.load();
    if (segments.length === 1) {
      const key = nameKey(segments[0]);
      const anywhere = all.filter((c) => c.key === key);
      // Prefer a top-level match, else the only match elsewhere in the tree.
      const pick = anywhere.find((c) => !c.parentId) ?? (anywhere.length === 1 ? anywhere[0] : undefined);
      if (pick) {
        this.cache.set(cacheKey, pick.id);
        return pick.id;
      }
    }

    let parent = "";
    let id: Types.ObjectId | null = null;
    for (const segment of segments) {
      const key = nameKey(segment);
      const found = all.find((c) => c.parentId === parent && c.key === key);
      if (found) {
        id = found.id;
      } else {
        const created = await Category.create({
          store: this.store,
          name: segment,
          slug: await freeSlugFor(Category, slugify(segment), this.store),
          parentId: parent ? new Types.ObjectId(parent) : null,
        });
        id = created._id as Types.ObjectId;
        all.push({ id, key, parentId: parent });
      }
      parent = String(id);
    }
    this.cache.set(cacheKey, id!);
    return id;
  }
}

/* ------------------------------------------------------------------- import */

/**
 * Fields from a row, only for non-empty cells. `current` (the existing
 * product) lets a sale_price-only edit keep the regular price.
 */
async function fieldsFromRow(
  row: ProductFeedRow,
  brands: BrandResolver,
  categories: CategoryResolver,
  current?: ExistingProduct,
  pricing?: ImportPricing,
) {
  const set: Record<string, unknown> = {};
  const unset: Record<string, ""> = {};
  // A row's own add_slab (yes / no) wins over the choice made on the upload page.
  const addSlab = clean(row.addSlab).toLowerCase();
  if (pricing && addSlab) {
    if (["yes", "y", "true", "1"].includes(addSlab)) pricing = "slab";
    else if (["no", "n", "false", "0"].includes(addSlab)) pricing = "final";
    else throw new Error(`add_slab "${row.addSlab}" should be yes or no`);
  }

  for (const [from, to] of [
    ["title", "title"],
    ["description", "description"],
    ["detailDescription", "detailDescription"],
    ["metaTitle", "metaTitle"],
    ["metaDescription", "metaDescription"],
    ["gmcTitle", "gmcTitle"],
    ["gmcDescription", "gmcDescription"],
    ["link", "link"],
    ["googleProductCategory", "googleProductCategory"],
    ["customLabel0", "customLabel0"],
    ["shipping", "shipping"],
    ["tax", "tax"],
  ] as const) {
    const v = clean(row[from]);
    if (v) set[to] = v;
  }

  // A GTIN mangled by a spreadsheet ("8.86113E+11") or with a wrong check digit is
  // dropped: Google rejects it, and brand + MPN still identify the product.
  const gtin = normalizeGtin(clean(row.gtin));
  if (gtin) set.gtin = gtin;

  const gmc = clean(row.gmc).toLowerCase();
  if (gmc) {
    if (["yes", "y", "true", "1"].includes(gmc)) set.gmc = true;
    else if (["no", "n", "false", "0"].includes(gmc)) set.gmc = false;
    else throw new Error(`google_feed "${row.gmc}" should be yes or no`);
  }

  if (clean(row.brand)) set.brandId = await brands.resolve(clean(row.brand));
  if (clean(row.productType)) set.categoryId = await categories.resolve(clean(row.productType));

  const condition = clean(row.condition).toLowerCase();
  if (condition) {
    const mapped = FEED_CONDITION[condition];
    if (!mapped) throw new Error(`condition "${row.condition}" should be new, refurbished or used`);
    set.condition = mapped;
  }

  // A re-uploaded export carries the cost in cost_price; its price column is the
  // Server Embassy price, made from the cost, so it is not read.
  // A sheet uploaded with final prices is read from its price columns.
  const fromCost = pricing !== "final" ? Boolean(clean(row.costPrice) || clean(row.costSalePrice)) : !clean(row.price) && !clean(row.salePrice) && Boolean(clean(row.costPrice) || clean(row.costSalePrice));
  const [priceCell, saleCell, priceName] = fromCost ? [row.costPrice, row.costSalePrice, "cost_price"] : [row.price, row.salePrice, "price"];
  const price = toNumber(priceCell);
  const sale = toNumber(saleCell);
  if (clean(priceCell) && (price == null || price < 0)) throw new Error(`${priceName} "${priceCell}" is not a number`);
  if (clean(saleCell) && (sale == null || sale < 0)) throw new Error(`${priceName.replace("price", "sale_price")} "${saleCell}" is not a number`);
  if (price != null || sale != null) {
    const regular = price ?? current?.compareAtPrice ?? current?.price;
    if (regular == null) throw new Error("price is required");
    const onSale = sale != null && sale < regular;
    set.price = onSale ? sale : regular;
    set.isDeal = onSale;
    if (onSale) set.compareAtPrice = regular;
    else unset.compareAtPrice = "";
    // Server Embassy: whether the fee and slab are added to this price.
    if (pricing) set.seNoMarkup = pricing === "final";
  }

  // image_link may hold several addresses separated by "|" (older exports);
  // additional_image_link is Google's comma-separated list of the other pictures.
  const imageLink = [clean(row.imageLink), clean(row.additionalImageLink).replace(/,\s*(?=https?:\/\/)/g, "|")]
    .filter(Boolean)
    .join("|");
  if (imageLink) {
    set.images = [...new Set(imageLink.split("|").map((u) => u.trim()))]
      .map((u) => u.trim())
      .filter(Boolean)
      .map((url, i) => ({ url, altText: clean(row.title), sortOrder: i, isPrimary: i === 0 }));
  }

  const quantity = toNumber(row.quantity);
  if (clean(row.quantity) && quantity == null) throw new Error(`quantity "${row.quantity}" is not a number`);
  const availability = clean(row.availability).toLowerCase();
  if (quantity != null) set.stock = Math.max(0, Math.round(quantity));
  if (availability) {
    const out = availability.replace(/[_-]/g, " ") === "out of stock";
    set.status = out ? "draft" : "published";
    if (out && quantity == null) set.stock = 0;
  }

  const weight = toNumber(row.shippingWeight);
  if (weight != null && weight >= 0) set.weightLbs = weight;

  return { set, unset };
}

/** meta_title and meta_description of a Server Embassy sheet are that store's own; generated texts (from an export) are not stored. */
function toSeMeta(set: Record<string, unknown>, mpn: string, current?: ExistingProduct) {
  const before = { title: current?.title ?? "", mpn: current?.mpn || current?.sku || mpn, condition: current?.condition ?? "", description: current?.description ?? "" };
  const after = { title: String(set.title ?? before.title), mpn, condition: String(set.condition ?? before.condition), description: String(set.description ?? before.description) };
  for (const [from, to, generate] of [
    ["metaTitle", "seMetaTitle", defaultMetaTitle],
    ["metaDescription", "seMetaDescription", defaultSeMetaDescription],
  ] as const) {
    const text = set[from];
    delete set[from];
    if (typeof text === "string") set[to] = [before, after].some((p) => generate(p) === text.trim()) ? "" : text;
  }
}

export async function importProducts(rows: ProductFeedRow[], mode: ImportMode, storeName: string, pricingChoice: ImportPricing = "slab"): Promise<ImportResult> {
  const store = storeKey(storeName);
  const pricing = isServerEmbassy(store) ? pricingChoice : undefined;
  const result: ImportResult = { created: 0, updated: 0, skippedExisting: 0, notFound: [], errors: [] };
  const brands = new BrandResolver(store);
  const categories = new CategoryResolver(store);

  const keys = [...new Set(rows.map((r) => mpnKey(r.mpn)).filter(Boolean))];
  const existing = await findByMpn(keys, store);
  const seen = new Set<string>();
  const ops: AnyBulkWriteOperation[] = [];

  for (const row of rows) {
    const rawMpn = clean(row.mpn);
    const key = mpnKey(rawMpn);
    try {
      if (!key) throw new Error("mpn is required");
      if (seen.has(key)) throw new Error("MPN appears more than once in the file; only the first row was used");
      seen.add(key);

      const matches = existing.get(key) ?? [];
      if (matches.length > 1) {
        throw new Error(`MPN is shared by ${matches.length} products (SKUs ${matches.map((m) => m.sku).join(", ")}); fix that first`);
      }
      const current = matches[0];

      if (current) {
        if (mode === "create") {
          result.skippedExisting++;
          continue;
        }
        const { set, unset } = await fieldsFromRow(row, brands, categories, current, pricing);
        if (isServerEmbassy(store)) toSeMeta(set, rawMpn, current);
        if (!Object.keys(set).length && !Object.keys(unset).length) continue;
        ops.push({
          updateOne: {
            filter: { _id: current._id },
            update: { $set: set, ...(Object.keys(unset).length ? { $unset: unset } : {}) },
          },
        });
        result.updated++;
        continue;
      }

      if (mode === "update") {
        result.notFound.push({ mpn: rawMpn, error: "MPN not in the catalog" });
        continue;
      }

      const missing = (["title", "price", "brand", "productType"] as const).filter((f) => !clean(row[f]) && !(f === "price" && clean(row.costPrice)));
      if (missing.length) {
        throw new Error(`new product needs ${missing.map((m) => (m === "productType" ? "product_type" : m)).join(", ")}`);
      }
      const { set } = await fieldsFromRow(row, brands, categories, undefined, pricing);
      if (isServerEmbassy(store)) toSeMeta(set, rawMpn);
      const slug = await freeValue("slug", slugify(clean(row.title)) || slugify(rawMpn), store);
      await Product.create(
        withSeoDefaults({
          status: "published",
          stock: 1,
          ...set,
          mpn: rawMpn,
          sku: await freeValue("sku", rawMpn, store),
          slug,
          store,
          type: store,
        }),
      );
      result.created++;
    } catch (e) {
      result.errors.push({ mpn: rawMpn || "(blank)", error: e instanceof Error ? e.message : "Unknown error" });
    }
  }

  if (ops.length) await Product.bulkWrite(ops, { ordered: false });
  // Copy the new image links to this server without holding up the import.
  if (result.created || result.updated) {
    mirrorPendingInBackground();
    await repriceSeProducts();
  }
  return result;
}

/**
 * Throws 409 when another product of the store already uses this MPN.
 * `selfId` is the product being edited.
 */
export async function assertMpnFree(mpn: unknown, store: string, selfId?: string) {
  const key = mpnKey(mpn);
  if (!key) return;
  const clash = await Product.findOne({
    store: storeKey(store),
    mpn: key,
    ...(selfId && isValidObjectId(selfId) ? { _id: { $ne: new Types.ObjectId(selfId) } } : {}),
  })
    .collation(CI)
    .select("sku title")
    .lean<{ sku: string; title: string }>();
  if (clash) throw new AppError(409, `MPN ${key} is already used by ${clash.sku} (${clash.title}).`);
}

/* -------------------------------------------------------------- bulk edit */

export type BulkEdit = {
  status?: (typeof PUBLISH_STATUSES)[number];
  stock?: number;
  condition?: (typeof PRODUCT_CONDITIONS)[number];
  categoryId?: string;
  brandId?: string;
  featured?: boolean;
  gmc?: boolean;
  warranty?: string;
  weightLbs?: number;
  /** New selling price for every selected product. */
  price?: number;
  /** Or move every price by this percent (e.g. -10 or 5). */
  pricePercent?: number;
};

/** Applies the same change to many products. */
export async function bulkEditProducts(ids: string[], edit: BulkEdit, store: string) {
  const objectIds = ids.filter((id) => isValidObjectId(id)).map((id) => new Types.ObjectId(id));
  if (!objectIds.length) throw new AppError(400, "No products selected");
  if (edit.price != null && edit.pricePercent != null) throw new AppError(400, "Set a price or a percent change, not both");

  const set: Record<string, unknown> = {};
  for (const k of ["status", "stock", "condition", "featured", "gmc", "warranty", "weightLbs"] as const) {
    if (edit[k] !== undefined) set[k] = edit[k];
  }
  for (const k of ["categoryId", "brandId"] as const) {
    const v = edit[k];
    if (v === undefined) continue;
    if (!isValidObjectId(v)) throw new AppError(400, `Invalid ${k}`);
    const exists = await (k === "brandId" ? Brand : Category).exists({ _id: v, store });
    if (!exists) throw new AppError(400, k === "brandId" ? "Brand not found" : "Category not found");
    set[k] = new Types.ObjectId(v);
  }

  const stages: Record<string, unknown>[] = [];
  if (Object.keys(set).length) stages.push({ $set: set });
  if (edit.price != null) {
    const p = Math.round(edit.price * 100) / 100;
    // A compare-at price that is no longer above the new price is dropped.
    stages.push({
      $set: {
        price: p,
        compareAtPrice: { $cond: [{ $gt: ["$compareAtPrice", p] }, "$compareAtPrice", "$$REMOVE"] },
        isDeal: { $gt: ["$compareAtPrice", p] },
      },
    });
  } else if (edit.pricePercent != null) {
    const f = 1 + edit.pricePercent / 100;
    stages.push({
      $set: {
        price: { $round: [{ $multiply: ["$price", f] }, 2] },
        compareAtPrice: {
          $cond: [{ $gt: ["$compareAtPrice", null] }, { $round: [{ $multiply: ["$compareAtPrice", f] }, 2] }, "$$REMOVE"],
        },
      },
    });
  }
  if (!stages.length) throw new AppError(400, "Nothing to change");

  const r = await Product.updateMany({ _id: { $in: objectIds }, store }, stages);
  await repriceSeProducts({ _id: { $in: objectIds }, store });
  return { matched: r.matchedCount, updated: r.modifiedCount };
}
