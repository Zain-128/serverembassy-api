import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { lookup } from "node:dns/promises";
import net from "node:net";
import path from "node:path";
import crypto from "node:crypto";
import { env } from "../config/env.js";
import { Product } from "../models/index.js";
import { MAX_UPLOAD_BYTES, UPLOAD_DIR, imageExtension } from "./upload.service.js";
import { atLeastMinSize } from "../lib/min-image-size.js";

/**
 * Product images are copied from wherever they were linked (supplier sites, CSV feeds)
 * to this server, and the product then points at our copy. The original address is kept
 * in `sourceUrl`. A file is named after the hash of its source address, so the same
 * picture used by many products is stored once.
 */

type ProductImage = {
  url: string;
  sourceUrl?: string;
  mirrorFailedAt?: Date | string;
  altText?: string;
  sortOrder?: number;
  isPrimary?: boolean;
};

const FETCH_TIMEOUT_MS = 20_000;
/** A source that failed is tried again after this long. */
const RETRY_FAILED_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

function publicOrigin(): string {
  return (env.PUBLIC_API_URL || `http://localhost:${env.PORT}`).replace(/\/$/, "");
}

/** True when the address already points at an image stored on this server. */
export function isOwnImage(url: string): boolean {
  const u = url.trim();
  return u.startsWith("/uploads/") || u.startsWith(`${publicOrigin()}/uploads/`);
}

function isPrivateAddress(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number);
    return (
      a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)
    );
  }
  const v6 = ip.toLowerCase();
  return v6 === "::1" || v6 === "::" || v6.startsWith("fc") || v6.startsWith("fd") || v6.startsWith("fe80") ||
    (v6.startsWith("::ffff:") && isPrivateAddress(v6.slice(7)));
}

async function download(source: string): Promise<Buffer> {
  const parsed = new URL(source);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("not an http(s) address");
  const { address } = await lookup(parsed.hostname);
  if (isPrivateAddress(address)) throw new Error("address points inside the network");

  const res = await fetch(parsed, {
    redirect: "follow",
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    headers: { "User-Agent": "Mozilla/5.0 (compatible; ProductImageFetcher/1.0)", Accept: "image/*,*/*;q=0.8" },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const declared = Number(res.headers.get("content-length") || 0);
  if (declared > MAX_UPLOAD_BYTES) throw new Error("image is larger than 8 MB");

  const chunks: Buffer[] = [];
  let size = 0;
  const reader = res.body?.getReader();
  if (!reader) throw new Error("empty response");
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_UPLOAD_BYTES) {
      await reader.cancel();
      throw new Error("image is larger than 8 MB");
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

async function exists(file: string) {
  try {
    return (await stat(file)).size > 0;
  } catch {
    return false;
  }
}

/**
 * The address of a picture stored here, at least 500 x 500 (lib/min-image-size). A smaller one
 * is saved again as "<name>-500.jpg": /uploads is cached for a year, so a changed picture needs
 * a new address. Big enough, or not one of ours: the same address back.
 */
export async function atLeastMinOwnImage(url: string): Promise<string> {
  if (!isOwnImage(url)) return url;
  const clean = url.trim();
  const at = clean.indexOf("/uploads/") + "/uploads/".length;
  const file = path.resolve(UPLOAD_DIR, decodeURIComponent(clean.slice(at)));
  if (!file.startsWith(UPLOAD_DIR + path.sep)) return url;
  const bigger = (s: string) => s.replace(/\.[a-z0-9]+$/i, "") + "-500.jpg";
  if (await exists(bigger(file))) return bigger(clean);

  const raw = await readFile(file);
  const { body } = await atLeastMinSize(raw, imageExtension(raw) ?? "");
  if (body === raw) return url;
  await writeFile(bigger(file), body);
  return bigger(clean);
}

/** Stores one image on this server and returns its public address. Throws when it cannot. */
export async function mirrorImage(source: string): Promise<string> {
  const hash = crypto.createHash("sha1").update(source.trim()).digest("hex");
  const dir = path.join("products", hash.slice(0, 2));
  await mkdir(path.join(UPLOAD_DIR, dir), { recursive: true });

  // Already stored for another product?
  for (const ext of ["jpg", "png", "webp", "gif", "avif"]) {
    if (await exists(path.join(UPLOAD_DIR, dir, `${hash}.${ext}`))) return atLeastMinOwnImage(`${publicOrigin()}/uploads/${dir}/${hash}.${ext}`);
  }

  const raw = await download(source.trim());
  const found = imageExtension(raw);
  if (!found) throw new Error("the file is not a JPG, PNG, WebP, GIF or AVIF image");
  // Pictures under 500 x 500 get a white border, as Google Merchant Center requires.
  const { body, ext } = await atLeastMinSize(raw, found);
  await writeFile(path.join(UPLOAD_DIR, dir, `${hash}.${ext}`), body);
  return `${publicOrigin()}/uploads/${dir}/${hash}.${ext}`;
}

/** Runs `fn` over `items`, at most `limit` at a time. */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]);
      }
    }),
  );
  return out;
}

function needsMirror(img: ProductImage, now = Date.now()): boolean {
  if (!img?.url || isOwnImage(img.url)) return false;
  if (!img.mirrorFailedAt) return true;
  return now - new Date(img.mirrorFailedAt).getTime() > RETRY_FAILED_AFTER_MS;
}

/**
 * Copies every outside image of a product to this server. An image that cannot be
 * fetched keeps its original address (and is retried later), so saving never fails here.
 */
export async function mirrorProductImages<T extends ProductImage>(images: T[]): Promise<{ images: T[]; changed: boolean }> {
  let changed = false;
  const result = await mapLimit(images, 4, async (img) => {
    if (!needsMirror(img)) return img;
    changed = true;
    const source = img.url.trim();
    try {
      const url = await mirrorImage(source);
      const { mirrorFailedAt: _drop, ...rest } = img;
      return { ...rest, url, sourceUrl: img.sourceUrl || source } as T;
    } catch (e) {
      console.warn(`[images] could not copy ${source}: ${e instanceof Error ? e.message : e}`);
      return { ...img, mirrorFailedAt: new Date() } as T;
    }
  });
  return { images: result, changed };
}

/** Prepares a create/update payload: outside images are replaced by copies on this server. */
export async function withMirroredImages(data: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (!Array.isArray(data.images) || data.images.length === 0) return data;
  const { images } = await mirrorProductImages(data.images as ProductImage[]);
  // Pictures uploaded in the admin, or copied before the 500 x 500 rule.
  const sized = await mapLimit(images, 4, async (img) => ({ ...img, url: await atLeastMinOwnImage(img.url).catch(() => img.url) }));
  return { ...data, images: sized };
}

let backgroundRun: Promise<void> | null = null;

/**
 * Copies the images of every product that still links to another site. Runs in the
 * background (after imports and at start-up); only one run at a time.
 */
export function mirrorPendingInBackground(): void {
  if (backgroundRun) return;
  backgroundRun = (async () => {
    const started = Date.now();
    let products = 0;
    try {
      const cutoff = new Date(Date.now() - RETRY_FAILED_AFTER_MS);
      const ownPrefix = new RegExp(`^(/uploads/|${publicOrigin().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/uploads/)`);
      const filter = {
        images: {
          $elemMatch: {
            url: { $exists: true, $ne: "", $not: ownPrefix },
            $or: [{ mirrorFailedAt: { $exists: false } }, { mirrorFailedAt: { $lt: cutoff } }],
          },
        },
      };
      const cursor = Product.find(filter).select("_id images").lean().cursor();
      for await (const doc of cursor) {
        const { images, changed } = await mirrorProductImages((doc.images ?? []) as ProductImage[]);
        if (changed) {
          await Product.updateOne({ _id: doc._id }, { $set: { images } });
          products++;
          if (products % 500 === 0) console.log(`[images] copied images for ${products} products so far`);
        }
      }
    } catch (e) {
      console.error("[images] background copy stopped:", e);
    } finally {
      if (products) console.log(`[images] copied images for ${products} products in ${Math.round((Date.now() - started) / 1000)}s`);
      backgroundRun = null;
    }
  })();
}
