/**
 * Google Merchant Center refuses product images under 500 x 500 from 31 January 2027.
 * New pictures are handled when they are copied here; this does the ones stored before:
 * each smaller picture gets a 500 x 500 copy (white border) under a new address, and the
 * product points at it. The old file stays, so the change can be undone. Safe to run again.
 *
 *   node dist/scripts/enlarge-small-images.js [--dry-run] [store=serverembassy]
 */
import "dotenv/config";
import { readFile } from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import { connectDb, disconnectDb } from "../lib/db.js";
import { MIN_IMAGE_SIDE } from "../lib/min-image-size.js";
import { storeKey } from "../lib/staff-store.js";
import { Product } from "../models/index.js";
import { generateFeed } from "../services/feed.service.js";
import { atLeastMinOwnImage, isOwnImage } from "../services/image-mirror.service.js";
import { UPLOAD_DIR } from "../services/upload.service.js";

const counts = { products: 0, images: 0, small: 0, productsChanged: 0, notOnThisServer: 0, unreadable: 0, stillSmall: 0 };

/** New address of a picture, or null when it stays as it is. Each file is looked at once. */
const seen = new Map<string, Promise<string | null>>();
async function check(url: string, dryRun: boolean): Promise<string | null> {
  counts.images++;
  if (!isOwnImage(url)) {
    counts.notOnThisServer++;
    return null;
  }
  try {
    const file = path.join(UPLOAD_DIR, decodeURIComponent(url.slice(url.indexOf("/uploads/") + 9)));
    const { width = 0, height = 0 } = await sharp(await readFile(file)).metadata();
    if (Math.min(width, height) >= MIN_IMAGE_SIDE) return null;
    counts.small++;
    if (dryRun) return null;
    const bigger = await atLeastMinOwnImage(url);
    if (bigger !== url) return bigger;
    counts.stillSmall++; // animated
    console.log("left as it is:", url);
  } catch (e) {
    counts.unreadable++;
    console.log("could not read:", url, e instanceof Error ? e.message : e);
  }
  return null;
}

async function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes("--dry-run");
  const store = storeKey(args.find((a) => !a.startsWith("--")) || "serverembassy");
  await connectDb();

  const cursor = Product.find({ store, "images.0": { $exists: true } }).select("images.url").lean().cursor();
  await cursor.eachAsync(
    async (p) => {
      let changed = false;
      for (const url of new Set((p.images ?? []).map((i) => i.url))) {
        if (!url) continue;
        if (!seen.has(url)) seen.set(url, check(url, dryRun));
        const bigger = await seen.get(url);
        if (!bigger) continue;
        // Only this picture's address, so an edit made meanwhile in the admin is kept.
        await Product.updateOne({ _id: p._id }, { $set: { "images.$[i].url": bigger } }, { arrayFilters: [{ "i.url": url }] });
        changed = true;
      }
      if (changed) counts.productsChanged++;
      if (++counts.products % 5000 === 0) console.log(`...${counts.products} products`);
    },
    { parallel: 4 },
  );

  console.log(dryRun ? "Dry run, nothing saved:" : "Done:", counts);
  if (!dryRun && store === "serverembassy" && counts.productsChanged) {
    const feed = await generateFeed("google-merchant.csv");
    console.log(`Google feed rebuilt: ${feed.products} products`);
  }
  await disconnectDb();
}

main().catch(async (e) => {
  console.error(e);
  await disconnectDb().catch(() => {});
  process.exit(1);
});
