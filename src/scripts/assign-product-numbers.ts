/**
 * Gives every product without one a short numeric ID (productNo): 1, 2, 3 …
 * in the order the products were created, then sets the "productNo" counter
 * to the highest number so new products continue from there.
 *
 *   node dist/scripts/assign-product-numbers.js          # dry run: counts only
 *   node dist/scripts/assign-product-numbers.js --apply  # write
 */
import "dotenv/config";
import mongoose from "mongoose";
import { env } from "../config/env.js";
import { Counter, Product } from "../models/index.js";

const apply = process.argv.includes("--apply");

async function main() {
  await mongoose.connect(env.MONGODB_URI);
  await Product.syncIndexes();
  const top = await Product.findOne({ productNo: { $type: "number" } }).sort({ productNo: -1 }).select("productNo").lean();
  let next = (top?.productNo ?? 0) + 1;
  const missing = await Product.countDocuments({ productNo: { $not: { $type: "number" } } });
  console.log(`highest productNo: ${top?.productNo ?? "none"}, products without one: ${missing}`);
  if (!apply) {
    console.log(`dry run: would number ${next} to ${next + missing - 1}`);
    return;
  }
  // Reserve the range first, so a product created while this runs gets a number above it.
  await Counter.updateOne({ _id: "productNo" }, { $max: { seq: next + missing - 1 } }, { upsert: true });
  const cursor = Product.find({ productNo: { $not: { $type: "number" } } }).sort({ createdAt: 1, _id: 1 }).select("_id").lean().cursor();
  let ops: Parameters<typeof Product.bulkWrite>[0] = [];
  let done = 0;
  for await (const p of cursor) {
    ops.push({ updateOne: { filter: { _id: p._id }, update: { $set: { productNo: next++ } } } });
    if (ops.length === 1000) {
      await Product.bulkWrite(ops, { ordered: false });
      done += ops.length;
      ops = [];
    }
  }
  if (ops.length) {
    await Product.bulkWrite(ops, { ordered: false });
    done += ops.length;
  }
  const counter = await Counter.findById("productNo").lean();
  console.log(`numbered ${done} products (up to ${next - 1}); counter = ${counter?.seq}`);
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => mongoose.disconnect());
