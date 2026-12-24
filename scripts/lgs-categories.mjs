/**
 * Glossy Scoop (store "luckygirl") categories:
 *   Lucky Lip Glossy Scoop, Deals / Bundles, The Face Edit, Eye Candy, Nail Studio, Scent Stories, Hair Glam.
 * The three scoop sizes become Single / Double / Triple Scoop (slugs and prices stay) and move, with
 * lucky-lip-gloss-scoop, into Lucky Lip Glossy Scoop. Deal 1 to Deal 4 are made as drafts with no price
 * in Deals / Bundles. Other stores are not touched.
 *
 *   node scripts/lgs-categories.mjs          dry run
 *   node scripts/lgs-categories.mjs --apply  write (safe to run again)
 *   node scripts/lgs-categories.mjs --undo   put titles and categories back, remove what was made
 */
import "dotenv/config";
import mongoose from "mongoose";

const STORE = "luckygirl";
const CATEGORIES = [
  ["lucky-lip-glossy-scoop", "Lucky Lip Glossy Scoop", "Single, Double and Triple glossy scoops, packed fresh for you"],
  ["deals-bundles", "Deals / Bundles", "Bundle deals and gift sets"],
  ["the-face-edit", "The Face Edit", "Face products"],
  ["eye-candy", "Eye Candy", "Eyes products"],
  ["nail-studio", "Nail Studio", "Nails products"],
  ["scent-stories", "Scent Stories", "Perfumes"],
  ["hair-glam", "Hair Glam", "Hair accessories"],
];
const SIZES = {
  "glossy-scoop-size-baby": "Lucky Lip Glossy Scoop – Single Scoop (6-8 items)",
  "glossy-scoop-size-deluxe": "Lucky Lip Glossy Scoop – Double Scoop (12-15 items)",
  "glossy-scoop-size-ultimate": "Lucky Lip Glossy Scoop – Triple Scoop (22-26+ items)",
};
const SCOOP_MOVES = [...Object.keys(SIZES), "lucky-lip-gloss-scoop"];
const DEALS = [1, 2, 3, 4].map((n) => ({ slug: `deal-${n}`, sku: `LGS-DEAL-${n}`, title: `Deal ${n}` }));

const mode = process.argv[2] ?? "dry";
await mongoose.connect(process.env.MONGODB_URI);
const db = mongoose.connection.db;
const cats = db.collection("storecategories");
const products = db.collection("storeproducts");
const backup = db.collection("lgs_categories_backup");
const counters = db.collection("counters");

if (mode === "--apply") {
  const ids = {};
  for (const [i, [slug, name, description]] of CATEGORIES.entries()) {
    const now = new Date();
    const r = await cats.findOneAndUpdate(
      { store: STORE, slug },
      { $setOnInsert: { store: STORE, slug, name, description, parentId: null, icon: "sparkles", showOnHomepage: true, sortOrder: i + 10, metaTitle: "", metaDescription: "", createdAt: now, madeBy: "lgs-categories" }, $set: { updatedAt: now } },
      { upsert: true, returnDocument: "after" },
    );
    ids[slug] = r._id;
  }
  for (const slug of SCOOP_MOVES) {
    const p = await products.findOne({ store: STORE, slug });
    if (!p) { console.log("missing product", slug); continue; }
    if (!(await backup.findOne({ _id: p._id }))) await backup.insertOne({ _id: p._id, slug, title: p.title, categoryId: p.categoryId });
    await products.updateOne({ _id: p._id }, { $set: { categoryId: ids["lucky-lip-glossy-scoop"], ...(SIZES[slug] ? { title: SIZES[slug] } : {}), updatedAt: new Date() } });
  }
  const model = await products.findOne({ store: STORE, slug: "glossy-scoop-size-deluxe" });
  if (!model) throw new Error("no Glossy Scoop product to take the brand from");
  for (const d of DEALS) {
    if (await products.findOne({ store: STORE, slug: d.slug })) continue;
    const { seq } = await counters.findOneAndUpdate({ _id: "productNo" }, { $inc: { seq: 1 } }, { returnDocument: "after", upsert: true });
    const now = new Date();
    await products.insertOne({
      store: STORE, sku: d.sku, productNo: seq, slug: d.slug, title: d.title, brandId: model.brandId, categoryId: ids["deals-bundles"],
      description: "", detailDescription: "", metaTitle: "", metaDescription: "", features: [], specs: [], images: [], options: [],
      condition: "new", price: 0, stock: 0, weightLbs: 1, rating: 0, reviewCount: 0, featured: false, isDeal: true, status: "draft",
      createdAt: now, updatedAt: now, madeBy: "lgs-categories",
    });
  }
  console.log("applied");
} else if (mode === "--undo") {
  for (const b of await backup.find().toArray()) await products.updateOne({ _id: b._id }, { $set: { title: b.title, categoryId: b.categoryId } });
  const del = await products.deleteMany({ store: STORE, madeBy: "lgs-categories", slug: { $in: DEALS.map((d) => d.slug) } });
  const left = await products.countDocuments({ store: STORE, categoryId: { $in: (await cats.find({ store: STORE, madeBy: "lgs-categories" }).toArray()).map((c) => c._id) } });
  if (left) console.log("categories kept: they still hold", left, "products");
  else await cats.deleteMany({ store: STORE, madeBy: "lgs-categories" });
  await backup.drop().catch(() => {});
  console.log("undone; deals removed", del.deletedCount);
} else console.log("dry run");

for (const c of await cats.find({ store: STORE }).sort({ sortOrder: 1 }).toArray()) {
  const list = await products.find({ store: STORE, categoryId: c._id }).project({ slug: 1, title: 1, price: 1, status: 1 }).toArray();
  console.log(`${c.name} (${c.slug}): ${list.length}`, list.length <= 6 ? list.map((p) => `${p.title} [${p.status} ${p.price}]`).join(" | ") : "");
}
await mongoose.disconnect();
