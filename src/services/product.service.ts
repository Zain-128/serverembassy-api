import { Types, isValidObjectId } from "mongoose";
import { Brand, Category, Product, type PublishStatus } from "../models/index.js";
import { AppError, mapDoc } from "../lib/errors.js";
import { forStorefront, isServerEmbassy, repriceSeProducts } from "./se-pricing.service.js";
import { GOOGLE_FEED_PRODUCTS } from "./product-export.service.js";
import { storeKey } from "../lib/staff-store.js";
import { withMirroredImages } from "./image-mirror.service.js";
import { FEED_BLOCKED, IN_GOOGLE_FEED, TICKED_NOT_IN_FEED } from "./gmc-check.service.js";
import { defaultMetaDescription, defaultMetaTitle, defaultSeMetaDescription, productUrl } from "../lib/product-seo.js";

const productPopulate = [
  { path: "brandId", select: "slug name" },
  { path: "categoryId", select: "slug name" },
];

type PopulatedProduct = {
  _id: Types.ObjectId;
  status: string;
  brandId: unknown;
  categoryId: unknown;
  populated: (path: string) => boolean;
};

function mapProduct(doc: PopulatedProduct | null) {
  if (!doc) return null;
  const base: Record<string, unknown> = mapDoc(
    doc as unknown as { _id: unknown; toObject?: () => Record<string, unknown> },
  );
  const brand = doc.populated("brandId")
    ? (doc.brandId as { _id: Types.ObjectId; slug: string; name: string })
    : null;
  const category = doc.populated("categoryId")
    ? (doc.categoryId as { _id: Types.ObjectId; slug: string; name: string })
    : null;

  return {
    ...(base as Record<string, unknown>),
    brandId: brand ? String(brand._id) : base.brandId,
    categoryId: category ? String(category._id) : base.categoryId,
    brand: brand ? { id: String(brand._id), slug: brand.slug, name: brand.name } : undefined,
    category: category
      ? { id: String(category._id), slug: category.slug, name: category.name }
      : undefined,
    published: base.status === "published",
  };
}

export type ProductListQuery = {
  page?: number;
  limit?: number;
  q?: string;
  categorySlug?: string;
  brandSlug?: string;
  minPrice?: number;
  maxPrice?: number;
  inStock?: boolean;
  /** Only products that are not in stock (the opposite of inStock). */
  outOfStock?: boolean;
  /** "new" or "refurbished" (certified refurbished). */
  condition?: "new" | "refurbished";
  featured?: boolean;
  deal?: boolean;
  status?: PublishStatus;
  sort?: "price_asc" | "price_desc" | "newest" | "sku" | "rating";
  store?: string;
  type?: string;
  /** Admin: only products ticked for the Google feed that miss a price or an image. */
  feedBlocked?: boolean;
  /** Admin Google Feed page: in the feed, ticked but left out, or not ticked. */
  feed?: "in" | "left-out" | "off";
  /** Show and sort Server Embassy prices instead of cost. */
  sePrices?: boolean;
};

async function getCategoryDescendantIds(categoryId: Types.ObjectId): Promise<Types.ObjectId[]> {
  const children = await Category.find({ parentId: categoryId }).select("_id");
  const nested = await Promise.all(
    children.map((c) => getCategoryDescendantIds(c._id as Types.ObjectId)),
  );
  return [...children.map((c) => c._id as Types.ObjectId), ...nested.flat()];
}

/**
 * The Mongo filter for a product listing, or null when the asked category does not exist.
 * The admin's "select every matching product" uses the same filter as the list it shows.
 */
export async function productListFilter(query: ProductListQuery, publicOnly = true) {
  const store = storeKey(query.type || query.store);
  const filter: Record<string, unknown> = { store };

  if (publicOnly) {
    filter.status = "published";
  } else if (query.status) {
    filter.status = query.status;
  }

  const andClauses: Record<string, unknown>[] = [];

  if (query.q) {
    const escaped = query.q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    andClauses.push({
      $or: [
        { title: { $regex: escaped, $options: "i" } },
        { sku: { $regex: escaped, $options: "i" } },
        { description: { $regex: escaped, $options: "i" } },
        ...(/^\d{1,6}$/.test(query.q.trim()) ? [{ productNo: Number(query.q.trim()) }] : []),
      ],
    });
  }

  if (query.feedBlocked) andClauses.push(FEED_BLOCKED);
  if (query.feed === "in") andClauses.push(IN_GOOGLE_FEED);
  else if (query.feed === "left-out") andClauses.push(TICKED_NOT_IN_FEED);
  else if (query.feed === "off") andClauses.push({ gmc: { $ne: true } });

  if (andClauses.length > 0) {
    filter.$and = andClauses;
  }

  if (query.categorySlug) {
    let cat = await Category.findOne({ store, slug: query.categorySlug });
    if (!cat && query.categorySlug.endsWith("s")) {
      cat = await Category.findOne({ store, slug: query.categorySlug.replace(/s$/, "") });
    } else if (!cat) {
      cat = await Category.findOne({ store, slug: `${query.categorySlug}s` });
    }
    if (!cat) return null;
    const ids = await getCategoryDescendantIds(cat._id as Types.ObjectId);
    filter.categoryId = { $in: [cat._id, ...ids] };
  }

  if (query.brandSlug) {
    const brand = await Brand.findOne({ store, slug: query.brandSlug });
    if (brand) filter.brandId = brand._id;
  }

  // Server Embassy filters and sorts on its own prices.
  const priceField = query.sePrices ? "sePrice" : "price";
  if (query.minPrice != null || query.maxPrice != null) {
    const range: Record<string, number> = {};
    if (query.minPrice != null) range.$gte = query.minPrice;
    if (query.maxPrice != null) range.$lte = query.maxPrice;
    filter[priceField] = range;
  }

  // Server Embassy: a priced product is in stock (se-pricing seInStock); elsewhere the count decides.
  if (query.inStock && !query.outOfStock) {
    if (query.sePrices) filter.sePrice = { ...(filter.sePrice as object), $gt: 0 };
    else filter.stock = { $gt: 0 };
  } else if (query.outOfStock && !query.inStock) {
    if (query.sePrices) andClauses.push({ $or: [{ sePrice: { $exists: false } }, { sePrice: { $not: { $gt: 0 } } }] });
    else filter.stock = { $not: { $gt: 0 } };
  }
  if (query.condition === "new") filter.condition = "new";
  else if (query.condition === "refurbished") filter.condition = "certified_refurbished";
  if (andClauses.length > 0) filter.$and = andClauses;
  if (query.featured) filter.featured = true;
  if (query.deal) filter.isDeal = true;

  return { filter, priceField };
}

/** Ids of every product the listing would show (all pages), in no particular order. */
export async function matchingProductIds(query: ProductListQuery, max: number): Promise<string[]> {
  const built = await productListFilter(query, false);
  if (!built) return [];
  const docs = await Product.find(built.filter).select({ _id: 1 }).limit(max + 1).lean();
  if (docs.length > max) throw new AppError(400, `At most ${max} products at a time`);
  return docs.map((d) => String(d._id));
}

export async function listProducts(query: ProductListQuery, publicOnly = true) {
  const page = Math.max(1, query.page ?? 1);
  const limit = Math.min(100, Math.max(1, query.limit ?? 24));
  const skip = (page - 1) * limit;

  const built = await productListFilter(query, publicOnly);
  if (!built) return { items: [], total: 0, page, limit, totalPages: 0 };
  const { filter, priceField } = built;

  const sort: Record<string, 1 | -1> =
    query.sort === "price_asc"
      ? { [priceField]: 1 }
      : query.sort === "price_desc"
        ? { [priceField]: -1 }
        : query.sort === "sku"
          ? { sku: 1 }
          : query.sort === "rating"
            ? { rating: -1 }
            : { createdAt: -1 };

  const [docs, total] = await Promise.all([
    // Imported products share a createdAt; _id keeps every product on exactly one page.
    Product.find(filter).populate(productPopulate).sort({ ...sort, _id: -1 }).skip(skip).limit(limit),
    Product.countDocuments(filter),
  ]);

  return {
    items: docs.map((d) => (publicOnly ? forStorefront(mapProduct(d)!, Boolean(query.sePrices)) : mapProduct(d)!)),
    total,
    page,
    limit,
    totalPages: Math.ceil(total / limit),
  };
}

/**
 * Lightweight listing for XML sitemaps: only slug + updatedAt, up to 5,000 per
 * page, in a stable order (_id) so pages never overlap or skip products.
 * Same products as the store's own listing (published).
 */
export async function listSitemapProducts(query: { store?: string; page?: number; limit?: number; stock?: "in" | "order" }) {
  const page = Math.max(1, query.page ?? 1);
  const limit = Math.min(5000, Math.max(1, query.limit ?? 5000));
  const filter = {
    store: storeKey(query.store),
    status: "published",
    // Server Embassy lists its own stock (the Google feed products) in a sitemap of its own.
    ...(query.stock === "in" ? { $and: [GOOGLE_FEED_PRODUCTS] } : {}),
    ...(query.stock === "order" ? { $nor: [GOOGLE_FEED_PRODUCTS] } : {}),
  };
  const [docs, total] = await Promise.all([
    Product.find(filter)
      .select({ slug: 1, updatedAt: 1, _id: 0 })
      .sort({ _id: 1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    Product.countDocuments(filter),
  ]);
  return {
    items: docs.map((d) => ({
      slug: d.slug as string,
      updatedAt: d.updatedAt ? new Date(d.updatedAt as Date).toISOString() : null,
    })),
    total,
    page,
    limit,
    totalPages: Math.ceil(total / limit),
  };
}

export async function getProductBySlug(slug: string, publicOnly = true, store?: string) {
  const filter: Record<string, unknown> = { store: storeKey(store), slug };
  if (publicOnly) filter.status = "published";
  const doc = await Product.findOne(filter).populate(productPopulate);
  if (!doc) throw new AppError(404, "Product not found");
  return publicOnly ? forStorefront(mapProduct(doc)!, isServerEmbassy(store)) : mapProduct(doc);
}

export async function getProductById(id: string) {
  if (!isValidObjectId(id)) throw new AppError(404, "Product not found");
  const doc = await Product.findById(id).populate(productPopulate);
  if (!doc) throw new AppError(404, "Product not found");
  return mapProduct(doc);
}

/** Matches products by id, or by the id they had while the stores shared one catalog. */
export const withIds = (ids: string[]) => ({ $or: [{ _id: { $in: ids } }, { sharedId: { $in: ids } }] });

/** Finds a product among `docs` by either id. */
export function byEitherId<T extends { _id: unknown; sharedId?: unknown }>(docs: T[]): Map<string, T> {
  const map = new Map<string, T>();
  for (const d of docs) if (d.sharedId) map.set(String(d.sharedId), d);
  for (const d of docs) map.set(String(d._id), d);
  return map;
}

/** A store's published products for a cart or wishlist, under the ids it asked for. */
export async function getProductsByIds(ids: string[], store?: string) {
  const validIds = ids.filter((id) => isValidObjectId(id));
  if (!validIds.length) return [];
  const docs = await Product.find({ store: storeKey(store), status: "published", ...withIds(validIds) }).populate(productPopulate);
  const byId = byEitherId(docs);
  return [...new Set(validIds)].flatMap((id) => {
    const doc = byId.get(id);
    return doc ? [{ ...forStorefront(mapProduct(doc)!, isServerEmbassy(store)), id }] : [];
  });
}

/** Fills an empty meta title, meta description and product link for a new product. */
export function withSeoDefaults<T extends Record<string, unknown>>(data: T): T {
  const src = data as { title?: string; mpn?: string; sku?: string; condition?: string; warranty?: string; slug?: string; store?: string };
  const out: Record<string, unknown> = { ...data };
  if (!String(out.metaTitle ?? "").trim()) out.metaTitle = defaultMetaTitle(src);
  if (!String(out.metaDescription ?? "").trim()) out.metaDescription = defaultMetaDescription(src);
  if (!String(out.link ?? "").trim() && src.slug) out.link = productUrl(src.slug, src.store ?? "serverembassy");
  return out as T;
}

/** Server Embassy's own meta fields and the text generated for each. */
const SE_META = { seMetaTitle: defaultMetaTitle, seMetaDescription: defaultSeMetaDescription } as const;
const SE_META_KEYS = Object.keys(SE_META) as (keyof typeof SE_META)[];
type SeMetaSource = { title?: string; mpn?: string; sku?: string; condition?: string; description?: unknown };

/** The admin form sends generated texts back unchanged; kept empty, they go on following the title. */
function generatedSeMeta(values: Partial<Record<keyof typeof SE_META, unknown>>, product: SeMetaSource) {
  const same = SE_META_KEYS.filter((k) => values[k] && String(values[k]).trim() === SE_META[k](product));
  return Object.fromEntries(same.map((k) => [k, ""]));
}
async function dropGeneratedSeMeta(doc: { _id: unknown; seMetaTitle?: string | null; seMetaDescription?: string | null } & SeMetaSource) {
  const empty = generatedSeMeta(doc, doc);
  if (Object.keys(empty).length) await Product.updateOne({ _id: doc._id }, { $set: empty });
}

/** A product's category and brand must be its own store's. */
async function assertOwnTaxonomy(store: unknown, data: Record<string, unknown>) {
  const own = { store: storeKey(store) };
  if (data.categoryId !== undefined && !(isValidObjectId(data.categoryId) && (await Category.exists({ _id: String(data.categoryId), ...own })))) {
    throw new AppError(400, "This category is not in your store any more. Reload the page and pick it again.");
  }
  if (data.brandId !== undefined && !(isValidObjectId(data.brandId) && (await Brand.exists({ _id: String(data.brandId), ...own })))) {
    throw new AppError(400, "This brand is not in your store any more. Reload the page and pick it again.");
  }
}

export async function createProduct(data: Record<string, unknown>) {
  await assertOwnTaxonomy(data.store, data);
  const doc = await Product.create(withSeoDefaults(await withMirroredImages(data)));
  await dropGeneratedSeMeta(doc);
  await repriceSeProducts({ _id: doc._id });
  const populated = await Product.findById(doc._id).populate(productPopulate);
  return mapProduct(populated)!;
}

export async function updateProduct(id: string, data: Record<string, unknown>) {
  if (!isValidObjectId(id)) throw new AppError(404, "Product not found");
  if (data.categoryId !== undefined || data.brandId !== undefined) {
    const product = await Product.findById(id).select("store").lean();
    if (!product) throw new AppError(404, "Product not found");
    await assertOwnTaxonomy(product.store, data);
  }
  let patch = await withMirroredImages(data);
  // A meta field sent empty is filled again from the (possibly new) title.
  if (["metaTitle", "metaDescription"].some((k) => k in patch && !String(patch[k] ?? "").trim())) {
    const current = await Product.findById(id).select("title mpn sku condition warranty slug").lean();
    if (!current) throw new AppError(404, "Product not found");
    const filled: Record<string, unknown> = withSeoDefaults({ ...(current as Record<string, unknown>), ...patch, link: "x" });
    patch = { ...patch };
    for (const k of ["metaTitle", "metaDescription"]) if (k in patch && !String(patch[k] ?? "").trim()) patch[k] = filled[k];
  }
  if (patch.seMetaTitle || patch.seMetaDescription) {
    // Texts generated from the old title, sent back along with a new one.
    const before = await Product.findById(id).select("title mpn sku condition description").lean();
    if (before) patch = { ...patch, ...generatedSeMeta(patch, before) };
  }
  const found = await Product.findByIdAndUpdate(id, patch, { new: true });
  if (!found) throw new AppError(404, "Product not found");
  await dropGeneratedSeMeta(found);
  await repriceSeProducts({ _id: found._id });
  return mapProduct(await Product.findById(found._id).populate(productPopulate));
}

export async function deleteProduct(id: string) {
  if (!isValidObjectId(id)) throw new AppError(404, "Product not found");
  const result = await Product.findByIdAndDelete(id);
  if (!result) throw new AppError(404, "Product not found");
}
