/**
 * Rewrites the generated meta descriptions of hardware products with the current
 * wording (part number first, so no two are alike). Descriptions someone typed in
 * do not match the generated patterns and are kept. Safe to run again.
 *
 *   node dist/scripts/refresh-meta-descriptions.js [--dry-run]
 */
import "dotenv/config";
import type { AnyBulkWriteOperation } from "mongoose";
import { connectDb, disconnectDb } from "../lib/db.js";
import { Product } from "../models/index.js";
import { defaultMetaDescription } from "../lib/product-seo.js";

/** "Buy the X. New, 30 Days Warranty. Tested, in stock..." as generated until December 2026. */
const OLD = /^Buy the [\s\S]*(Tested, in stock and shipped fast across the US\.|Fast US shipping\.|In stock and shipped all over the USA\.|(New|Certified refurbished|Refurbished|Used)(, [^.]*)?\.)$/;

async function main() {
  const dryRun = process.argv.includes("--dry-run");
  await connectDb();
  const counts = { scanned: 0, changed: 0, kept: 0, longest: 0 };
  const seen = new Map<string, number>();
  let ops: AnyBulkWriteOperation[] = [];
  const flush = async () => {
    if (ops.length && !dryRun) await Product.bulkWrite(ops, { ordered: false });
    ops = [];
  };
  const cursor = Product.find({ store: { $ne: "luckygirl" }, type: { $ne: "luckygirl" } })
    .select("title mpn sku condition warranty metaDescription")
    .lean()
    .cursor();
  for await (const p of cursor) {
    counts.scanned++;
    const now = String(p.metaDescription ?? "").trim();
    let next = now;
    if (!now || OLD.test(now)) {
      next = defaultMetaDescription({ title: p.title, mpn: p.mpn, sku: p.sku, condition: p.condition, warranty: p.warranty });
    } else counts.kept++;
    counts.longest = Math.max(counts.longest, next.length);
    seen.set(next, (seen.get(next) ?? 0) + 1);
    if (next === now) continue;
    counts.changed++;
    if (counts.changed <= 4) console.log(next);
    ops.push({ updateOne: { filter: { _id: p._id }, update: { $set: { metaDescription: next } } } });
    if (ops.length >= 1000) await flush();
  }
  await flush();
  const shared = [...seen.values()].filter((n) => n > 1).reduce((a, b) => a + b, 0);
  console.log(dryRun ? "Dry run, nothing saved:" : "Done:", counts, "| products sharing a description:", shared);
  await disconnectDb();
}

main().catch(async (e) => {
  console.error(e);
  await disconnectDb().catch(() => {});
  process.exit(1);
});
