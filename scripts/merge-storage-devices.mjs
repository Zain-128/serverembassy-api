/**
 * Server Embassy: "Storage Devices" sat under "Storage" by mistake. Its products move to
 * "Storage" and the category is removed. The removed category and the moved product ids are
 * saved in the `merged_categories_backup` collection so --undo can put them back.
 * Only store "serverembassy" is touched.
 *
 *   node scripts/merge-storage-devices.mjs          dry run
 *   node scripts/merge-storage-devices.mjs --apply
 *   node scripts/merge-storage-devices.mjs --undo
 */
import "dotenv/config";
import mongoose from "mongoose";

const STORE = "serverembassy", FROM = "storage-devices", TO = "storage";
const mode = process.argv[2] ?? "dry";
await mongoose.connect(process.env.MONGODB_URI);
const db = mongoose.connection.db;
const cats = db.collection("storecategories"), products = db.collection("storeproducts"), backup = db.collection("merged_categories_backup");

if (mode === "--undo") {
  const b = await backup.findOne({ store: STORE, "category.slug": FROM }, { sort: { at: -1 } });
  if (!b) throw new Error("no backup");
  await cats.insertOne(b.category);
  const r = await products.updateMany({ _id: { $in: b.productIds }, store: STORE }, { $set: { categoryId: b.category._id } });
  await backup.deleteOne({ _id: b._id });
  console.log("restored category, products", r.modifiedCount);
} else {
  const from = await cats.findOne({ store: STORE, slug: FROM });
  const to = await cats.findOne({ store: STORE, slug: TO });
  if (!from) { console.log("already merged"); await mongoose.disconnect(); process.exit(0); }
  if (!to || String(from.parentId) !== String(to._id)) throw new Error("unexpected tree");
  if (await cats.countDocuments({ store: STORE, parentId: from._id })) throw new Error("has children");
  const list = await products.find({ store: STORE, categoryId: from._id }).project({ sku: 1, name: 1 }).toArray();
  console.log(mode === "--apply" ? "moving" : "would move", list.length, "products:", list.map((p) => p.sku).join(", "));
  if (mode === "--apply") {
    await backup.insertOne({ store: STORE, at: new Date(), category: from, productIds: list.map((p) => p._id) });
    await products.updateMany({ _id: { $in: list.map((p) => p._id) }, store: STORE }, { $set: { categoryId: to._id } });
    await cats.deleteOne({ _id: from._id, store: STORE });
    console.log("merged into", to.name);
  }
}
await mongoose.disconnect();
