/**
 * Meta title / meta description defaults for products, and the public product address
 * on each storefront. The storefronts add " | <site name>" to the title themselves.
 */

const CONDITION_LABEL: Record<string, string> = {
  new: "New",
  certified_refurbished: "Refurbished",
  used: "Used",
};

/** Storefront origins, overridable per store with <STORE>_SITE_URL (e.g. SERVEREMBASSY_SITE_URL). */
const SITE_ORIGINS: Record<string, string> = {
  serverembassy: "https://serverembassy.com",
  powerline: "https://powerlinedevices.com",
};

export function storeOrigin(store?: string): string {
  const key = (store || "serverembassy").toLowerCase().trim();
  const fromEnv = process.env[`${key.toUpperCase()}_SITE_URL`];
  return (fromEnv || SITE_ORIGINS[key] || SITE_ORIGINS.serverembassy).replace(/\/$/, "");
}

/** Public product page, e.g. https://serverembassy.com/product/<slug>. */
export function productUrl(slug: string, store?: string): string {
  return `${storeOrigin(store)}/product/${slug}`;
}

/** Cuts at a word boundary so the result is at most `max` characters. */
function clip(text: string, max: number): string {
  const t = text.replace(/\s+/g, " ").trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max + 1);
  const space = cut.lastIndexOf(" ");
  return (space > max * 0.6 ? cut.slice(0, space) : t.slice(0, max)).replace(/[\s,;:(\-–—]+$/, "");
}

type SeoSource = {
  title?: string;
  /** The short description. */
  description?: unknown;
  mpn?: string;
  sku?: string;
  condition?: string;
  warranty?: string;
};

/** "691854-B21 - HP 200GB SATA SSD" → "691854-B21 HP 200GB SATA SSD", at most 60 characters. */
export function defaultMetaTitle(p: SeoSource): string {
  const title = (p.title || p.mpn || p.sku || "").replace(/\s+[-–—|]\s+/g, " ");
  return clip(title, 60);
}

/** The generated meta description both stores share: a 160-character summary: what it is, condition, warranty, shipping. */
export function defaultMetaDescription(p: SeoSource): string {
  const code = (p.mpn || p.sku || "").trim();
  let name = (p.title || "").replace(/\s+/g, " ").trim();
  // Titles usually start with the part number; say it once, in brackets.
  if (code && name.toLowerCase().startsWith(code.toLowerCase())) name = name.slice(code.length).replace(/^[\s\-–—|:]+/, "");
  const condition = CONDITION_LABEL[String(p.condition)] ?? "";
  const warranty = (p.warranty || "").trim();
  const facts = [condition, warranty && !/warranty/i.test(warranty) ? `${warranty} warranty` : warranty].filter(Boolean).join(", ");
  const bracket = code && name && !name.toLowerCase().includes(code.toLowerCase()) ? ` (${code})` : "";
  const head = `Buy the ${name || code}${bracket}.`;
  const factLine = facts ? ` ${facts}.` : "";
  // Longest version that fits in 160 characters; a very long title is cut instead.
  for (const tail of [" In stock and shipped all over the USA.", " Fast US shipping.", ""]) {
    const text = `${head}${factLine}${tail}`;
    if (text.length <= 160) return text;
  }
  return `${clip(`Buy the ${name || code}`, 160 - factLine.length - 2)}….${factLine}`.slice(0, 160);
}

/** A short description as one line of plain text: tags and repeated spaces removed. */
const plainText = (v: unknown) =>
  String(v ?? "")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/\s+/g, " ")
    .trim();

/**
 * Server Embassy's generated meta description: the product's short description, at most
 * 160 characters. Without one (or when it only repeats the title):
 * "CODE: what it is. Condition. Shipped all over the USA."
 */
export function defaultSeMetaDescription(p: SeoSource): string {
  const short = plainText(p.description);
  if (short && short.toLowerCase() !== plainText(p.title).toLowerCase()) return short.length > 160 ? `${clip(short, 159)}…` : short;
  return titleSeMetaDescription(p);
}

/** The part number comes first and is never cut, so similar products stay distinct. */
function titleSeMetaDescription(p: SeoSource): string {
  const code = (p.mpn || p.sku || "").trim();
  let name = (p.title || "").replace(/\s+/g, " ").trim();
  // Titles usually start with the part number; say it once.
  if (code && name.toLowerCase().startsWith(code.toLowerCase())) name = name.slice(code.length).replace(/^[\s\-–—|:]+/, "");
  const condition = CONDITION_LABEL[String(p.condition)];
  const tail = `.${condition ? ` ${condition}.` : ""} Shipped all over the USA.`;
  const head = code && name ? `${code}: ` : code;
  const room = Math.max(0, 160 - head.length - tail.length);
  const short = name.length > room ? `${clip(name, room - 1)}…` : name.replace(/\.+$/, "");
  return `${head}${short}${tail}`.replace("….", "…");
}

/** The meta title Server Embassy shows: the one staff wrote for it, else the generated one. */
export function seMetaTitleOf(p: SeoSource & { seMetaTitle?: unknown }): string {
  return String(p.seMetaTitle ?? "").trim() || defaultMetaTitle(p);
}

/** The meta description Server Embassy shows: the one staff wrote for it, else the generated one. */
export function seMetaDescriptionOf(p: SeoSource & { seMetaDescription?: unknown }): string {
  return String(p.seMetaDescription ?? "").trim() || defaultSeMetaDescription(p);
}

type SummarySource = SeoSource & {
  description?: unknown;
  brand?: unknown;
  category?: unknown;
  weightLbs?: unknown;
};

/** The product's own description, or, when that only repeats the title, its known facts as sentences. */
export function productSummary(p: SummarySource): string {
  const clean = (v: unknown) => String(v ?? "").replace(/\s+/g, " ").trim();
  const nameOf = (v: unknown) => clean(v && typeof v === "object" ? (v as { name?: unknown }).name : v);
  const title = clean(p.title);
  const own = clean(p.description);
  if (own && own.toLowerCase() !== title.toLowerCase()) return String(p.description);
  const weight = Number(p.weightLbs);
  const facts: Array<[string, string]> = [
    ["Brand", nameOf(p.brand)],
    ["Part number", clean(p.mpn)],
    ["Condition", CONDITION_LABEL[String(p.condition)] ?? ""],
    ["Category", nameOf(p.category)],
    ["Shipping weight", weight > 0 ? `${weight} lb` : ""],
  ];
  return [title, ...facts.filter(([, v]) => v).map(([k, v]) => `${k}: ${v}`)].filter(Boolean).join(". ") + ".";
}
