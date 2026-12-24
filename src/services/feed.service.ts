import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, rename, stat } from "node:fs/promises";
import path from "node:path";
import { once } from "node:events";
import { env } from "../config/env.js";
import { exportProductsCsv } from "./product-export.service.js";
import { onProductsChanged } from "../lib/catalog-events.js";

/**
 * Product feeds for Google Merchant Center. The file is rebuilt by a daily timer
 * (scripts/generate-gmc-feed) and served at a fixed address, so Merchant Center can
 * fetch it on its own schedule. Lives outside the app folder, which each deploy replaces.
 */
export const FEED_DIR = path.resolve(
  process.env.FEED_DIR || (env.NODE_ENV === "production" ? "/srv/data/api-feeds" : "feeds"),
);

export const FEEDS: Record<string, { store: string }> = {
  "google-merchant.csv": { store: "serverembassy" },
};

/** Builds a feed into a temporary file and swaps it in, so a fetch never sees half a file. */
export async function generateFeed(name: string): Promise<{ file: string; products: number; bytes: number }> {
  const feed = FEEDS[name];
  if (!feed) throw new Error(`Unknown feed ${name}`);
  await mkdir(FEED_DIR, { recursive: true });
  const file = path.join(FEED_DIR, name);
  const tmp = `${file}.tmp-${process.pid}`;
  const out = createWriteStream(tmp, { encoding: "utf8" });
  const products = await exportProductsCsv(
    { store: feed.store, gmcOnly: true },
    (chunk) => {
      out.write(chunk);
    },
    "google",
  );
  out.end();
  await once(out, "finish");
  await rename(tmp, file);
  return { file, products, bytes: (await stat(file)).size };
}

/** When the feed file was last built, its size and its rows (null before the first build). */
export async function feedFileInfo(name: string) {
  const file = feedPath(name);
  if (!file) return null;
  try {
    const st = await stat(file);
    let lines = 0;
    for await (const chunk of createReadStream(file)) for (const b of chunk as Buffer) if (b === 10) lines++;
    return { url: `https://serverembassy.com/feeds/${name}`, builtAt: st.mtime.toISOString(), bytes: st.size, products: Math.max(0, lines - 1) };
  } catch {
    return null;
  }
}

/** Absolute path of a feed file, or null for any name that is not a known feed. */
export function feedPath(name: string): string | null {
  return FEEDS[name] ? path.join(FEED_DIR, name) : null;
}

/** Wait after the last product change, so an import or bulk edit rebuilds the feed once. */
const REBUILD_AFTER_MS = 60_000;

/**
 * Rebuilds every feed a minute after products change (the daily timer still runs too).
 * Called once by the API server at start.
 */
export function rebuildFeedsOnProductChanges() {
  let timer: NodeJS.Timeout | null = null;
  let running = false;
  let again = false;
  const schedule = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(run, REBUILD_AFTER_MS);
    timer.unref();
  };
  async function run() {
    timer = null;
    if (running) return void (again = true);
    running = true;
    try {
      for (const name of Object.keys(FEEDS)) {
        const r = await generateFeed(name);
        console.log(`feed ${name} rebuilt after product changes: ${r.products} products`);
      }
    } catch (e) {
      console.error("feed rebuild failed", e);
    } finally {
      running = false;
      if (again) {
        again = false;
        schedule();
      }
    }
  }
  return onProductsChanged(schedule);
}
