/**
 * Sets Quote.kind (rfq / rma / b2b) on quotes saved before the field existed,
 * from their part number and message.  node dist/scripts/backfill-quote-kinds.js [--apply]
 */
import "dotenv/config";
import mongoose from "mongoose";
import { env } from "../config/env.js";
import { Quote } from "../models/index.js";
import { quoteKindOf } from "../services/store-mail.service.js";

async function main() {
  await mongoose.connect(env.MONGODB_URI);
  const apply = process.argv.includes("--apply");
  const docs = await Quote.find({}).select("partNumber message kind").lean();
  const counts: Record<string, number> = { rfq: 0, rma: 0, b2b: 0 };
  const ops = [];
  for (const d of docs) {
    const kind = quoteKindOf({ partNumber: d.partNumber ?? "", message: d.message ?? "" });
    counts[kind]++;
    if (d.kind !== kind) ops.push({ updateOne: { filter: { _id: d._id }, update: { $set: { kind } } } });
  }
  console.log(`quotes: ${docs.length}`, counts, `to change: ${ops.length}`);
  if (apply && ops.length) await Quote.bulkWrite(ops);
  if (apply) console.log("applied");
}
main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => mongoose.disconnect());
