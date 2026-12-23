/**
 * Server Embassy product numbers (the "id" of exports and the Google feed) become six digits:
 * 100000 is added to each (1 -> 100001, 65593 -> 165593), and Server Embassy's own counter
 * continues after the highest. Other stores are not touched.
 *
 *   node scripts/se-six-digit-ids.mjs          dry run: counts only
 *   node scripts/se-six-digit-ids.mjs --apply  write (only numbers below 100000 change, so it is safe to run again)
 *   node scripts/se-six-digit-ids.mjs --undo   subtract 100000 again
 */
import "dotenv/config";
import mongoose from "mongoose";

const FLOOR = 100000;
const mode = process.argv[2] ?? "dry";
await mongoose.connect(process.env.MONGODB_URI);
const db = mongoose.connection.db;
const products = db.collection("storeproducts");
const se = { store: "serverembassy" };
const short = { ...se, productNo: { $type: "number", $lt: FLOOR } };
const long = { ...se, productNo: { $type: "number", $gt: FLOOR } };

if (mode === "--apply") {
  const r = await products.updateMany(short, [{ $set: { productNo: { $add: ["$productNo", FLOOR] } } }]);
  console.log("renumbered", r.modifiedCount);
} else if (mode === "--undo") {
  const r = await products.updateMany(long, [{ $set: { productNo: { $subtract: ["$productNo", FLOOR] } } }]);
  console.log("numbered back", r.modifiedCount);
  // New products then start again just above 100000; old numbers are all lower.
  await db.collection("counters").deleteOne({ _id: "productNo_serverembassy" });
} else console.log("dry run: would renumber", await products.countDocuments(short));

const [top] = await products.find(se).sort({ productNo: -1 }).limit(1).project({ productNo: 1 }).toArray();
if (mode === "--apply") await db.collection("counters").updateOne({ _id: "productNo_serverembassy" }, { $max: { seq: top?.productNo ?? FLOOR } }, { upsert: true });
const digits = await products.aggregate([{ $match: { ...se, productNo: { $type: "number" } } }, { $group: { _id: { $strLenCP: { $toString: "$productNo" } }, n: { $sum: 1 } } }, { $sort: { _id: 1 } }]).toArray();
console.log("Server Embassy digits", JSON.stringify(digits), "highest", top?.productNo, "counter", JSON.stringify(await db.collection("counters").findOne({ _id: "productNo_serverembassy" })));
await mongoose.disconnect();
