import { connectDb, disconnectDb } from "./lib/db.js";
import { createApp } from "./app.js";
import { env } from "./config/env.js";
import { mirrorPendingInBackground } from "./services/image-mirror.service.js";
import { repriceSeProductsInBackground } from "./services/se-pricing.service.js";
import { rebuildFeedsOnProductChanges } from "./services/feed.service.js";

const app = createApp();

async function start() {
  await connectDb();
  app.listen(env.PORT, () => {
    console.log(`Server Embassy API listening on http://localhost:${env.PORT}`);
  });
  // Copy any product images that still link to other sites (older products, failed retries).
  if (env.NODE_ENV === "production") setTimeout(mirrorPendingInBackground, 30_000);
  // The Google Merchant feed follows product changes within a minute or two.
  rebuildFeedsOnProductChanges();
  // Catches up Server Embassy prices (also fills them the first time).
  repriceSeProductsInBackground();
}

start().catch((err) => {
  console.error("Failed to start server:", err);
  process.exit(1);
});

process.on("SIGINT", async () => {
  await disconnectDb();
  process.exit(0);
});
