/**
 * Gives each store categories, brands and content pages of its own. Run after split-stores.mjs.
 *
 *   node scripts/split-categories.mjs           before the deploy: copies categories, brands and
 *       cmspages (which stay as they are) into storecategories, storebrands and storepages.
 *       Server Embassy's copies keep their ids; Power Line's get new ones with the old in `sharedId`.
 *   node scripts/split-categories.mjs --link    as the new API goes live: points Power Line's
 *       products at Power Line's own categories and brands. Safe to run again.
 *   node scripts/split-categories.mjs --unlink  points them back (before returning to the old API).
 */
import "dotenv/config";
import mongoose from "mongoose";

const mode = process.argv[2] ?? "copy";
await mongoose.connect(process.env.MONGODB_URI);
const db = mongoose.connection.db;
const newId = () => new mongoose.Types.ObjectId();
const started = Date.now();

async function copy() {
  for (const n of ["storecategories", "storebrands", "storepages"]) if (await db.collection(n).findOne({})) throw new Error(`${n} is not empty`);
  const isLucky = (d) => /lucky/i.test(d.slug);

  for (const [from, to] of [["categories", "storecategories"], ["brands", "storebrands"]]) {
    const docs = await db.collection(from).find().toArray();
    const hardware = docs.filter((d) => !isLucky(d));
    const ids = new Map(hardware.map((d) => [String(d._id), newId()]));
    await db.collection(to).insertMany([
      ...hardware.map((d) => ({ ...d, store: "serverembassy" })),
      ...docs.filter(isLucky).map((d) => ({ ...d, store: "luckygirl" })),
      ...hardware.map(({ _id, seFeePercent, seProfitPercent, ...d }) => ({
        ...d,
        _id: ids.get(String(_id)),
        sharedId: _id,
        store: "powerline",
        ...(d.parentId ? { parentId: ids.get(String(d.parentId)) ?? null } : {}),
      })),
    ]);
    await db.collection(to).createIndex({ store: 1, slug: 1 }, { unique: true });
  }
  const pages = await db.collection("cmspages").find().toArray();
  if (pages.length) await db.collection("storepages").insertMany(["serverembassy", "powerline", "luckygirl"].flatMap((store) => pages.map((p) => ({ ...p, _id: newId(), store }))));
}

async function link(undo) {
  for (const [field, name] of [["categoryId", "storecategories"], ["brandId", "storebrands"]]) {
    const own = await db.collection(name).find({ store: "powerline", sharedId: { $exists: true } }).project({ sharedId: 1 }).toArray();
    const ops = own.map((d) => ({
      updateMany: {
        filter: { store: "powerline", [field]: undo ? d._id : d.sharedId },
        update: { $set: { [field]: undo ? d.sharedId : d._id } },
      },
    }));
    const r = ops.length ? await db.collection("storeproducts").bulkWrite(ops, { ordered: false }) : null;
    console.log(field, "changed", r?.modifiedCount ?? 0);
  }
}

if (mode === "copy") await copy();
else if (mode === "--link" || mode === "--unlink") await link(mode === "--unlink");
else throw new Error(`unknown option ${mode}`);

for (const n of ["storecategories", "storebrands", "storepages"]) {
  const c = await Promise.all(["serverembassy", "powerline", "luckygirl"].map((store) => db.collection(n).countDocuments({ store })));
  console.log(n, "serverembassy", c[0], "powerline", c[1], "luckygirl", c[2]);
}
for (const store of ["serverembassy", "powerline", "luckygirl"]) {
  const bad = [];
  for (const [field, name] of [["categoryId", "storecategories"], ["brandId", "storebrands"]]) {
    const own = await db.collection(name).distinct("_id", { store });
    bad.push(`${field} ${await db.collection("storeproducts").countDocuments({ store, [field]: { $nin: own } })}`);
  }
  console.log(store, "products outside the store's own list:", bad.join(", "));
}
console.log(`${(Date.now() - started) / 1000}s`);
await mongoose.disconnect();
