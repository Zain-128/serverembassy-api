/**
 * One-off clean-up of the imported catalog:
 * - `link` pointed at the supplier's site (refurbtechltd.co.uk); it becomes our own product page.
 * - empty meta title / meta description get the same defaults new products get.
 * Values someone typed in are kept. Safe to run again.
 *
 *   node dist/scripts/fix-product-seo.js [--dry-run] [store=serverembassy]
 */
import "dotenv/config";
import type { AnyBulkWriteOperation } from "mongoose";
import { connectDb, disconnectDb } from "../lib/db.js";
import { storeKey } from "../lib/staff-store.js";
import { Product } from "../models/index.js";
import { defaultMetaDescription, defaultMetaTitle, productUrl, storeOrigin } from "../lib/product-seo.js";

async function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes("--dry-run");
  const store = args.find((a) => !a.startsWith("--")) || "serverembassy";
  const origin = storeOrigin(store);

  await connectDb();
  const counts = { scanned: 0, changed: 0, link: 0, metaTitle: 0, metaDescription: 0 };
  let ops: AnyBulkWriteOperation[] = [];
  const flush = async () => {
    if (ops.length && !dryRun) await Product.bulkWrite(ops, { ordered: false });
    ops = [];
  };

  const cursor = Product.find({ store: storeKey(store) })
    .select("slug title mpn sku condition warranty link metaTitle metaDescription")
    .lean()
    .cursor();
  for await (const p of cursor) {
    counts.scanned++;
    const set: Record<string, string> = {};
    const link = String(p.link ?? "");
    if (p.slug && !link.startsWith(`${origin}/`)) {
      set.link = productUrl(p.slug, store);
      counts.link++;
    }
    const seo = { title: p.title, mpn: p.mpn, sku: p.sku, condition: p.condition, warranty: p.warranty };
    if (!String(p.metaTitle ?? "").trim()) {
      set.metaTitle = defaultMetaTitle(seo);
      counts.metaTitle++;
    }
    if (!String(p.metaDescription ?? "").trim()) {
      set.metaDescription = defaultMetaDescription(seo);
      counts.metaDescription++;
    }
    if (Object.keys(set).length) {
      counts.changed++;
      if (counts.changed <= 3) console.log(dryRun ? "[dry run]" : "", p.sku, set);
      ops.push({ updateOne: { filter: { _id: p._id }, update: { $set: set } } });
      if (ops.length >= 1000) await flush();
    }
    if (counts.scanned % 10000 === 0) console.log(`…${counts.scanned} scanned`);
  }
  await flush();
  console.log(dryRun ? "Dry run, nothing saved:" : "Done:", counts);
  await disconnectDb();
}

main().catch(async (e) => {
  console.error(e);
  await disconnectDb().catch(() => {});
  process.exit(1);
});
