/**
 * Adds blog posts from JSON files, skipping any slug the store already has
 * (existing posts are never overwritten, so edits made in the admin survive).
 *
 *   node dist/scripts/seed-blog.js <dir-with-json-files> [store=serverembassy]
 *
 * Each file: { slug, title, metaTitle, description, excerpt, topic, body, faqs }.
 */
import fs from "fs";
import path from "path";
import "dotenv/config";
import { connectDb, disconnectDb } from "../lib/db.js";
import { BlogPost } from "../models/index.js";

async function main() {
  const [dir, store = "serverembassy"] = process.argv.slice(2);
  if (!dir) throw new Error("Usage: seed-blog <dir> [store]");
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
  await connectDb();
  let added = 0;
  for (const f of files) {
    const post = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
    if (!post.slug || !post.title || !post.body) {
      console.log(`skip ${f}: missing slug, title or body`);
      continue;
    }
    if (await BlogPost.exists({ store, slug: post.slug })) {
      console.log(`exists ${post.slug}`);
      continue;
    }
    await BlogPost.create({ ...post, store, published: true, publishedAt: new Date() });
    console.log(`added ${post.slug}`);
    added++;
  }
  console.log(`${added} post(s) added to ${store}`);
  await disconnectDb();
}

main().catch(async (e) => {
  console.error(e);
  await disconnectDb().catch(() => {});
  process.exit(1);
});
