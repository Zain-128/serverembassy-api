/**
 * Catalog clean-up:
 * - merges duplicate categories into the group they belong to (products move, the
 *   duplicate category is deleted): memory-classification → memory,
 *   cpus-processors → processors, amd (empty) → processors;
 * - clears GTINs that are not valid (e.g. "8.86113E+11" from a spreadsheet), which
 *   Google Merchant Center would reject. Products keep brand + MPN as identifiers.
 *
 *   node dist/scripts/clean-catalog.js [--dry-run] [store=serverembassy]
 */
import "dotenv/config";
import { connectDb, disconnectDb } from "../lib/db.js";
import { Category, Product } from "../models/index.js";
import { storeKey } from "../lib/staff-store.js";
import { normalizeGtin } from "../lib/gtin.js";

const MERGES: Array<[from: string, into: string]> = [
  ["memory-classification", "memory"],
  ["cpus-processors", "processors"],
  ["amd", "processors"],
];

async function main() {
  const dryRun = process.argv.includes("--dry-run");
  const store = storeKey(process.argv.slice(2).find((a) => !a.startsWith("--")) ?? "serverembassy");
  await connectDb();

  for (const [from, into] of MERGES) {
    const [src, dst] = await Promise.all([Category.findOne({ store, slug: from }), Category.findOne({ store, slug: into })]);
    if (!src) {
      console.log(`${from}: already gone`);
      continue;
    }
    if (!dst) throw new Error(`target category ${into} not found`);
    const children = await Category.countDocuments({ parentId: src._id });
    if (children) throw new Error(`${from} has ${children} subcategories; move them first`);
    const products = await Product.countDocuments({ categoryId: src._id });
    console.log(`${from} → ${into}: ${products} products`);
    if (!dryRun) {
      await Product.updateMany({ categoryId: src._id }, { $set: { categoryId: dst._id } });
      await Category.deleteOne({ _id: src._id });
    }
  }

  const gtins = { checked: 0, cleared: 0, normalized: 0, examples: [] as string[] };
  const ops = [];
  const cursor = Product.find({ store, gtin: { $nin: ["", null] } }).select("gtin").lean().cursor();
  for await (const p of cursor) {
    gtins.checked++;
    const ok = normalizeGtin(p.gtin);
    if (ok === p.gtin) continue;
    if (ok === null) {
      gtins.cleared++;
      if (gtins.examples.length < 5) gtins.examples.push(String(p.gtin));
    } else gtins.normalized++;
    ops.push({ updateOne: { filter: { _id: p._id }, update: { $set: { gtin: ok ?? "" } } } });
  }
  if (!dryRun && ops.length) await Product.bulkWrite(ops, { ordered: false });
  console.log(dryRun ? "Dry run, nothing saved:" : "Done:", gtins);
  await disconnectDb();
}

main().catch(async (e) => {
  console.error(e);
  await disconnectDb().catch(() => {});
  process.exit(1);
});
