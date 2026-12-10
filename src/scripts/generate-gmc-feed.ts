/**
 * Rebuilds the Google Merchant Center feed: every published product marked gmc = yes.
 * Run daily by the systemd timer gmc-feed.timer on the server.
 *
 *   node dist/scripts/generate-gmc-feed.js
 */
import "dotenv/config";
import { connectDb, disconnectDb } from "../lib/db.js";
import { FEEDS, generateFeed } from "../services/feed.service.js";

async function main() {
  await connectDb();
  for (const name of Object.keys(FEEDS)) {
    const started = Date.now();
    const r = await generateFeed(name);
    console.log(`${new Date().toISOString()} ${name}: ${r.products} products, ${Math.round(r.bytes / 1024)} KB, ${Date.now() - started} ms`);
  }
  await disconnectDb();
}

main().catch(async (e) => {
  console.error(e);
  await disconnectDb().catch(() => {});
  process.exit(1);
});
