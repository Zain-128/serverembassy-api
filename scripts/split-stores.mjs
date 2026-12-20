/**
 * Gives Server Embassy and Power Line products, coupons and banners of their own.
 *
 * Reads the shared collections (products, coupons, banners), which stay as they are, and fills
 * storeproducts, storecoupons and storebanners, which the API uses from this version on:
 * - every hardware product becomes one record per store. Server Embassy's keeps the id; Power
 *   Line's gets a new one and remembers the old in `sharedId` (carts and orders name it).
 * - Lucky Girl products are copied as they are.
 * - coupons and banners: one copy per store.
 *
 *   node scripts/split-stores.mjs            refuses when the new collections hold anything
 *   node scripts/split-stores.mjs --rebuild  empties them first. ONLY before the API uses them.
 */
import "dotenv/config";
import mongoose from "mongoose";

await mongoose.connect(process.env.MONGODB_URI);
const db = mongoose.connection.db;
const [products, coupons, banners] = ["storeproducts", "storecoupons", "storebanners"].map((n) => db.collection(n));
for (const c of [products, coupons, banners]) {
  if (process.argv.includes("--rebuild")) await c.deleteMany({});
  else if (await c.findOne({})) throw new Error(`${c.collectionName} is not empty`);
}
const started = new Date();
await products.createIndex({ store: 1, sku: 1 }, { unique: true, background: true });
await products.createIndex({ store: 1, slug: 1 }, { unique: true, background: true });

const lucky = { $or: [{ store: "luckygirl" }, { type: "luckygirl" }] };
const hardware = { store: { $ne: "luckygirl" }, type: { $ne: "luckygirl" } };
const out = { $merge: { into: "storeproducts", whenMatched: "fail", whenNotMatched: "insert" } };
const old = db.collection("products");
const seOnly = ["sePrice", "seCompareAtPrice", "seMetaTitle", "seMetaDescription"];
await old.aggregate([{ $match: hardware }, { $set: { store: "serverembassy", type: "serverembassy" } }, out]).toArray();
await old.aggregate([{ $match: lucky }, { $set: { store: "luckygirl", type: "luckygirl" } }, out]).toArray();

let batch = [];
const flush = async () => {
  if (batch.length) await products.insertMany(batch, { ordered: true });
  batch = [];
};
for await (const { _id, ...p } of old.find(hardware).sort({ _id: 1 })) {
  for (const k of seOnly) delete p[k];
  batch.push({ _id: new mongoose.Types.ObjectId(), ...p, sharedId: _id, store: "powerline", type: "powerline" });
  if (batch.length === 2000) await flush();
}
await flush();

for (const [from, to] of [["coupons", coupons], ["banners", banners]]) {
  const docs = await db.collection(from).find().toArray();
  const copies = ["serverembassy", "powerline", "luckygirl"].flatMap((store) => docs.map((d) => ({ ...d, _id: new mongoose.Types.ObjectId(), store })));
  if (copies.length) await to.insertMany(copies);
}

const count = async (c, store) => c.countDocuments({ store });
for (const store of ["serverembassy", "powerline", "luckygirl"])
  console.log(store, "products", await count(products, store), "coupons", await count(coupons, store), "banners", await count(banners, store));
console.log("shared before: hardware", await old.countDocuments(hardware), "lucky", await old.countDocuments(lucky), "| started", started.toISOString(), `| ${(Date.now() - started) / 1000}s`);
await mongoose.disconnect();
