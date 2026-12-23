import { Category, Product } from "../models/index.js";

/**
 * Server Embassy's old WooCommerce site used other addresses, which Google still has:
 *   /{sku}-{brand}-se-{n}/            a product
 *   /product/{sku}-{brand}-{category} a product
 *   /product-category/{a}/{b}/page/2  a category
 * newAddress() gives the page of the current site to send each one to, or null when the
 * product or category no longer exists (those stay 404, so Google drops them).
 */

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
const MIN_SKU = 4; // shorter prefixes ("hp", "dell") would match the wrong product
const REFRESH_MS = 10 * 60_000;

type Lookup = { at: number; skus: Map<string, string>; categories: Set<string> };
let cache: Lookup | null = null;
let loading: Promise<Lookup> | null = null;

async function load(): Promise<Lookup> {
  const [products, categories] = await Promise.all([
    Product.find({ store: "serverembassy", status: "published" }, { sku: 1, mpn: 1, slug: 1, _id: 0 }).lean(),
    Category.find({ store: "serverembassy" }, { slug: 1, _id: 0 }).lean(),
  ]);
  const skus = new Map<string, string>();
  for (const p of products as { sku?: string; mpn?: string; slug?: string }[]) {
    if (!p.slug) continue;
    for (const code of [p.sku, p.mpn]) {
      const k = norm(code ?? "");
      if (k.length >= MIN_SKU && !skus.has(k)) skus.set(k, p.slug);
    }
  }
  return { at: Date.now(), skus, categories: new Set((categories as { slug?: string }[]).map((c) => c.slug ?? "").filter(Boolean)) };
}

async function data(): Promise<Lookup> {
  if (cache && Date.now() - cache.at < REFRESH_MS) return cache;
  if (!loading) loading = load().then((c) => (cache = c)).finally(() => (loading = null));
  // Serve the old copy while a refresh runs.
  return cache ?? loading;
}

/** The product whose SKU is the longest leading part of the old slug's words. */
function productFor(words: string[], skus: Map<string, string>) {
  for (let n = words.length; n > 0; n--) {
    const slug = skus.get(norm(words.slice(0, n).join("")));
    if (slug) return `/product/${slug}`;
  }
  return null;
}

/** A category of the old path, deepest first; inside a segment the longest run of words wins. */
function categoryFor(segments: string[], categories: Set<string>) {
  for (const seg of [...segments].reverse()) {
    const words = seg.split("-").filter(Boolean);
    for (let len = words.length; len > 0; len--) {
      for (let i = 0; i + len <= words.length; i++) {
        const run = words.slice(i, i + len).join("-");
        for (const slug of [run, `${run}s`, run.replace(/s$/, "")]) {
          if (slug && categories.has(slug)) return `/shop/${slug}`;
        }
      }
    }
  }
  return null;
}

export async function newAddress(rawPath: string): Promise<string | null> {
  const path = rawPath.split(/[?#]/)[0].toLowerCase().replace(/\/+$/, "");
  if (!path.startsWith("/") || path.length > 300) return null;
  const { skus, categories } = await data();

  const old = /^\/([a-z0-9-]+)-se-\d+$/.exec(path);
  if (old) return productFor(old[1].split("-"), skus);

  const product = /^\/product\/([a-z0-9-]+)$/.exec(path);
  if (product) return productFor(product[1].split("-"), skus);

  if (path === "/product-category" || path.startsWith("/product-category/")) {
    const segments = path.split("/").slice(2).filter((s) => s && !/^\d+$/.test(s) && s !== "page");
    return categoryFor(segments, categories) ?? "/shop";
  }
  return null;
}
