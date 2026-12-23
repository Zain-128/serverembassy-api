/**
 * Server Embassy product numbers (the "id" of exports and the Google feed) must have four to six
 * digits. Products numbered below 1000 get the next six-digit numbers (100001, 100002 …, in their
 * old order); every other number stays. The old number is kept in `oldProductNo`.
 * Server Embassy's counter continues after the highest six-digit number. Other stores are not touched.
 *
 *   node scripts/se-six-digit-ids.mjs          dry run: counts only
 *   node scripts/se-six-digit-ids.mjs --apply  write (safe to run again: only numbers below 1000 change)
 *   node scripts/se-six-digit-ids.mjs --undo   give those products their old numbers back
 */
import "dotenv/config";
import mongoose from "mongoose";

const FLOOR = 100000;
const mode = process.argv[2] ?? "dry";
await mongoose.connect(process.env.MONGODB_URI);
const db = mongoose.connection.db;
const products = db.collection("storeproducts");
const counters = db.collection("counters");
const se = { store: "serverembassy" };
const short = { ...se, productNo: { $type: "number", $lt: 1000 } };

if (mode === "--apply") {
  await counters.updateOne({ _id: "productNo_serverembassy" }, { $max: { seq: FLOOR } }, { upsert: true });
  const list = await products.find(short).sort({ productNo: 1 }).project({ productNo: 1 }).toArray();
  for (const p of list) {
    const { seq } = await counters.findOneAndUpdate({ _id: "productNo_serverembassy" }, { $inc: { seq: 1 } }, { returnDocument: "after" });
    await products.updateOne({ _id: p._id }, { $set: { productNo: seq, oldProductNo: p.productNo } });
  }
  console.log("renumbered", list.length);
} else if (mode === "--undo") {
  const r = await products.updateMany({ ...se, oldProductNo: { $type: "number" } }, [{ $set: { productNo: "$oldProductNo" } }, { $unset: "oldProductNo" }]);
  const [top] = await products.find({ ...se, productNo: { $gt: FLOOR } }).sort({ productNo: -1 }).limit(1).toArray();
  // New products continue after any six-digit number still in use.
  await counters.updateOne({ _id: "productNo_serverembassy" }, { $set: { seq: top?.productNo ?? FLOOR } }, { upsert: true });
  console.log("numbered back", r.modifiedCount);
} else console.log("dry run: would renumber", await products.countDocuments(short));

const digits = await products.aggregate([{ $match: { ...se, productNo: { $type: "number" } } }, { $group: { _id: { $strLenCP: { $toString: "$productNo" } }, n: { $sum: 1 } } }, { $sort: { _id: 1 } }]).toArray();
console.log("Server Embassy ids by digits", JSON.stringify(digits.map((d) => [d._id, d.n])), "counter", (await counters.findOne({ _id: "productNo_serverembassy" }))?.seq ?? "none");
await mongoose.disconnect();
