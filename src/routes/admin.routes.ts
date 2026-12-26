import express, { Router, type Request } from "express";
import { z } from "zod";
import {
  PUBLISH_STATUSES,
  PRODUCT_CONDITIONS,
  ORDER_STATUSES,
  QUOTE_STATUSES,
  TAX_EXEMPT_STATUSES,
  COUPON_TYPES,
  DOCUMENT_TYPES,
  DOCUMENT_STATUSES,
  DOCUMENT_PAYMENT_METHODS,
  REVIEW_STATUSES,
} from "../models/index.js";
import * as productService from "../services/product.service.js";
import * as catalogService from "../services/catalog.service.js";
import * as orderService from "../services/order.service.js";
import * as couponService from "../services/coupon.service.js";
import * as blogService from "../services/blog.service.js";
import { seMetaDescriptionOf, seMetaTitleOf } from "../lib/product-seo.js";
import * as seoService from "../services/seo.service.js";
import * as sePricing from "../services/se-pricing.service.js";
import * as staffService from "../services/staff.service.js";
import { keepToStore, storeKey, storeOf } from "../lib/staff-store.js";
import { PERMISSIONS, allowsRoute, isFullAdmin, permissionsOf } from "../lib/permissions.js";
import * as uploadService from "../services/upload.service.js";
import * as productExport from "../services/product-export.service.js";
import * as productImport from "../services/product-import.service.js";
import * as contactService from "../services/contact.service.js";
import * as stripeService from "../services/stripe.service.js";
import * as fedexService from "../services/fedex.service.js";
import * as analyticsService from "../services/analytics.service.js";
import * as documentService from "../services/document.service.js";
import * as storeMail from "../services/store-mail.service.js";
import * as powerlineMail from "../services/powerline-mail.service.js";
import * as reviewService from "../services/review.service.js";
import { requireAuth, requireStaff } from "../middleware/auth.js";
import { AppError } from "../lib/errors.js";
import { env } from "../config/env.js";
import type { StaffRole } from "../models/index.js";
import { assertBulkFeedReady, assertFeedReady, FEED_READY, feedIssues, IN_GOOGLE_FEED, TICKED_NOT_IN_FEED } from "../services/gmc-check.service.js";
import * as feedService from "../services/feed.service.js";
import * as sessions from "../services/staff-session.service.js";
import { Product } from "../models/index.js";
import { validateBody, validateQuery } from "../middleware/validate.js";

const router = Router();

router.use(requireAuth, requireStaff());

// Staff open only what their permissions list; admins open everything.
router.use(async (req, _res, next) => {
  try {
    const user = await staffService.staffFromToken(req.auth!, req.headers["x-store-origin"], sessions.signInFrom(req));
    req.auth!.role = user.role as StaffRole;
    await keepToStore(req, storeOf(user));
    if (!isFullAdmin(user.role)) {
      if (!allowsRoute(permissionsOf(user), req.method, req.path)) {
        throw new AppError(403, "Your account can't open this section");
      }
      req.permitted = true;
    }
    next();
  } catch (e) {
    next(e);
  }
});

// ---- Staff accounts (admins only: no permission opens these) ----
const staffFields = z.object({
  fullName: z.string().trim().max(120).optional(),
  password: z.string().min(8, "Password must be at least 8 characters").max(72).optional(),
  active: z.boolean().optional(),
  access: z.enum(["admin", "staff"]).optional(),
  permissions: z.array(z.string().max(60)).max(100).optional(),
  resetTwoFactor: z.literal(true).optional(),
});

router.get("/staff", requireStaff(["super_admin", "admin"]), async (_req, res, next) => {
  try {
    res.json({
      users: await staffService.listStaff(_req.headers["x-store-origin"]),
      permissions: PERMISSIONS.map(({ key, group, label, hint, implies }) => ({ key, group, label, hint, implies: implies ?? [] })),
    });
  } catch (e) {
    next(e);
  }
});

// Sign-ins of the store's accounts (Users & Permissions): live ones, and recently ended ones.
router.get("/staff/sessions", requireStaff(["super_admin", "admin"]), async (req, res, next) => {
  try {
    res.json(await sessions.listSessions(req.headers["x-store-origin"], req.auth!.sid));
  } catch (e) {
    next(e);
  }
});

router.delete("/staff/sessions/:sid", requireStaff(["super_admin", "admin"]), async (req, res, next) => {
  try {
    res.json(await sessions.endSession(String(req.params.sid), { id: req.auth!.sub, role: req.auth!.role, email: req.auth!.email, admin: req.headers["x-store-origin"] }));
  } catch (e) {
    next(e);
  }
});

// Every session of one account; an admin ending its own keeps the browser it asks from.
router.post("/staff/:id/sessions/end-all", requireStaff(["super_admin", "admin"]), async (req, res, next) => {
  try {
    res.json(
      await sessions.endAllSessions(String(req.params.id), {
        id: req.auth!.sub,
        role: req.auth!.role,
        email: req.auth!.email,
        admin: req.headers["x-store-origin"],
        keepSid: req.auth!.sid,
      }),
    );
  } catch (e) {
    next(e);
  }
});

router.post(
  "/staff",
  requireStaff(["super_admin", "admin"]),
  validateBody(staffFields.omit({ active: true, resetTwoFactor: true }).required({ password: true, access: true }).extend({ email: z.string().trim().email().max(200) })),
  async (req, res, next) => {
    try {
      res.status(201).json(await staffService.createStaff(req.body, req.headers["x-store-origin"]));
    } catch (e) {
      next(e);
    }
  },
);

router.patch("/staff/:id", requireStaff(["super_admin", "admin"]), validateBody(staffFields), async (req, res, next) => {
  try {
    res.json(await staffService.updateStaff(String(req.params.id), req.body, { id: req.auth!.sub, role: req.auth!.role, admin: req.headers["x-store-origin"] }));
  } catch (e) {
    next(e);
  }
});

router.get("/dashboard", async (req, res, next) => {
  try {
    const store = (req.query.type as string) || (req.query.store as string) || (req.headers["x-store-type"] as string) || (req.headers["x-store-origin"] as string) || undefined;
    res.json(await orderService.getDashboardStats(store));
  } catch (e) {
    next(e);
  }
});

/** The signed-in account's store (keepToStore sets the header). */
const adminStore = (req: Request) => storeKey(req.headers["x-store-origin"]);
const isSeAdmin = (req: Request) => sePricing.isServerEmbassy(req.headers["x-store-origin"]);

/** Server Embassy keeps staff-written meta texts in fields of their own, so an empty one follows the product title. */
function ownMeta(req: Request, body: Record<string, unknown>) {
  if (!isSeAdmin(req)) return body;
  const { metaTitle, metaDescription, ...rest } = body;
  return {
    ...rest,
    ...(metaTitle !== undefined ? { seMetaTitle: metaTitle } : {}),
    ...(metaDescription !== undefined ? { seMetaDescription: metaDescription } : {}),
  };
}
function adminView<T>(req: Request, product: T): T {
  if (!product || !isSeAdmin(req)) return product;
  const p = product as Parameters<typeof seMetaTitleOf>[0] & Parameters<typeof seMetaDescriptionOf>[0];
  const gmc = (product as { gmc?: boolean }).gmc === true;
  return {
    ...product,
    metaTitle: seMetaTitleOf(p),
    metaDescription: seMetaDescriptionOf(p),
    // Ticked for the Google feed but left out of it until these are filled in.
    feedIssues: gmc ? feedIssues(product as Parameters<typeof feedIssues>[0]) : [],
  };
}

const productBody = z.object({
  sku: z.string().min(1),
  slug: z.string().min(1),
  title: z.string().min(1),
  brandId: z.string().min(1),
  categoryId: z.string().min(1),
  description: z.string().optional(),
  detailDescription: z.string().max(100_000).optional(),
  metaTitle: z.string().max(300).optional(),
  metaDescription: z.string().max(500).optional(),
  // Google Merchant Center's limits: 150 characters for a title, 5,000 for a description.
  gmcTitle: z.string().max(150).optional(),
  gmcDescription: z.string().max(5000).optional(),
  features: z.array(z.string()).optional(),
  specs: z.array(z.object({ label: z.string(), value: z.string() })).optional(),
  condition: z.enum(PRODUCT_CONDITIONS).optional(),
  warranty: z.string().optional(),
  price: z.number().nonnegative(),
  compareAtPrice: z.number().nonnegative().nullable().optional(),
  stock: z.number().int().nonnegative().optional(),
  weightLbs: z.number().nonnegative().optional(),
  featured: z.boolean().optional(),
  isDeal: z.boolean().optional(),
  dealEndsAt: z.string().datetime().nullable().optional(),
  status: z.enum(PUBLISH_STATUSES).optional(),
  link: z.string().optional(),
  gtin: z.string().optional(),
  mpn: z.string().optional(),
  googleProductCategory: z.string().optional(),
  gmc: z.boolean().optional(),
  /** Server Embassy sells at the cost price itself: no card fee, no slab profit. */
  seNoMarkup: z.boolean().optional(),
  customLabel0: z.string().optional(),
  shipping: z.string().optional(),
  tax: z.string().optional(),
  store: z.string().optional(),
  type: z.string().optional(),
  images: z
    .array(
      z.object({
        url: z.string(),
        sourceUrl: z.string().optional(),
        altText: z.string().optional(),
        sortOrder: z.number().optional(),
        isPrimary: z.boolean().optional(),
      }),
    )
    .optional(),
});

const percentCell = z.number().min(0).max(500).nullable().optional();
const categoryFields = z.object({
  slug: z.string().min(1),
  name: z.string().min(1),
  parentId: z.string().nullable().optional(),
  description: z.string().optional(),
  bannerTitle: z.string().optional(),
  bannerSubtitle: z.string().optional(),
  bannerImageUrl: z.string().optional(),
  icon: z.string().optional(),
  showOnHomepage: z.boolean().optional(),
  sortOrder: z.number().optional(),
  /** Server Embassy markup; null = the parent's. */
  seFeePercent: percentCell,
  seProfitPercent: percentCell,
});
const categoryBody = categoryFields.partial();

const bannerFields = z.object({
  title: z.string().min(1),
  subtitle: z.string().optional(),
  ctaLabel: z.string().optional(),
  href: z.string().min(1),
  imageUrl: z.string().optional(),
  size: z.enum(["hero", "half", "third"]).optional(),
  sortOrder: z.number().optional(),
  active: z.boolean().optional(),
});
const bannerBody = bannerFields.partial();

const settingsBody = z.object({
  storeName: z.string().optional(),
  tagline: z.string().optional(),
  phone: z.string().optional(),
  supportEmail: z.string().email().optional(),
  address: z.string().optional(),
  hours: z.string().optional(),
  freeShippingThreshold: z.number().nonnegative().optional(),
  freeShippingLabel: z.string().optional(),
  taxRate: z.number().nonnegative().max(1).optional(),
  currency: z.string().optional(),
});

const adminListQuery = z.object({
  page: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().positive().optional(),
  q: z.string().optional(),
  store: z.string().optional(),
  type: z.string().optional(),
});

const productListQuery = adminListQuery.extend({
  status: z.enum(PUBLISH_STATUSES).optional(),
  feedBlocked: z.enum(["1", "true"]).optional(),
  feed: z.enum(["in", "left-out", "off"]).optional(),
  categorySlug: z.string().optional(),
  brandSlug: z.string().optional(),
});

const orderListQuery = adminListQuery.extend({
  status: z.enum(ORDER_STATUSES).optional(),
});

router.get(
  "/products",
  validateQuery(productListQuery),
  async (req, res, next) => {
    try {
      const q = req.query as z.infer<typeof productListQuery>;
      const target = q.type || q.store || (req.headers["x-store-type"] as string) || (req.headers["x-store-origin"] as string) || undefined;
      const result = await productService.listProducts(
        {
          page: q.page,
          limit: q.limit ?? 50,
          q: q.q,
          status: q.status,
          categorySlug: q.categorySlug,
          brandSlug: q.brandSlug,
          store: target,
          type: target,
          feedBlocked: Boolean(q.feedBlocked),
          feed: q.feed,
        },
        false,
      );
      res.json({ ...result, items: result.items.map((p) => adminView(req, p)) });
    } catch (e) {
      next(e);
    }
  },
);

router.get("/products/:id", async (req, res, next) => {
  try {
    res.json(adminView(req, await productService.getProductById(req.params.id as string)));
  } catch (e) {
    next(e);
  }
});

router.post(
  "/products",
  requireStaff(["super_admin", "admin", "catalog", "uploader", "editor"]),
  validateBody(productBody),
  async (req, res, next) => {
    try {
      const { dealEndsAt, ...rest } = req.body;
      const store = adminStore(req);
      assertFeedReady(store, rest);
      await productImport.assertMpnFree(rest.mpn, store);
      const product = await productService.createProduct({
        ...ownMeta(req, rest),
        store,
        type: store,
        dealEndsAt: dealEndsAt ? new Date(dealEndsAt) : undefined,
      });
      res.status(201).json(adminView(req, product));
    } catch (e) {
      next(e);
    }
  },
);

router.patch(
  "/products/:id",
  requireStaff(["super_admin", "admin", "catalog", "uploader", "editor"]),
  validateBody(productBody.partial()),
  async (req, res, next) => {
    try {
      // A product never moves to another store.
      const { dealEndsAt, store: _store, type: _type, ...rest } = req.body;
      // Ticking the feed needs a price and an image; one already ticked may be fixed bit by bit.
      if (rest.gmc === true) {
        const now = (await productService.getProductById(req.params.id as string)) as Record<string, unknown>;
        if (now?.gmc !== true) assertFeedReady(now?.store, { price: now?.price, images: now?.images, ...rest });
      }
      if (rest.mpn !== undefined) {
        const current = await productService.getProductById(req.params.id as string);
        if (productImport.mpnKey((current as { mpn?: string } | null)?.mpn) !== productImport.mpnKey(rest.mpn)) {
          await productImport.assertMpnFree(rest.mpn, adminStore(req), req.params.id as string);
        }
      }
      const product = await productService.updateProduct(req.params.id as string, {
        ...ownMeta(req, rest),
        ...(dealEndsAt !== undefined
          ? { dealEndsAt: dealEndsAt ? new Date(dealEndsAt) : null }
          : {}),
      });
      res.json(adminView(req, product));
    } catch (e) {
      next(e);
    }
  },
);

router.delete(
  "/products/:id",
  requireStaff(["super_admin", "admin", "catalog", "uploader", "editor"]),
  async (req, res, next) => {
    try {
      await productService.deleteProduct(req.params.id as string);
      res.status(204).send();
    } catch (e) {
      next(e);
    }
  },
);

const productManagers = requireStaff(["super_admin", "admin", "catalog", "uploader", "editor"]);
const bulkIds = z.array(z.string().min(1)).min(1).max(productExport.MAX_BULK_IDS);
/** "Every product matching this search", as the products list shows it (all its pages). */
const productMatch = z
  .object({
    q: z.string().max(200).optional(),
    categorySlug: z.string().max(200).optional(),
    feedBlocked: z.boolean().optional(),
    feed: z.enum(["in", "left-out", "off"]).optional(),
  })
  .strict();
/** The selected ids, or every product matching the list's search. */
async function bulkTargetIds(req: Request, body: { ids?: string[]; match?: z.infer<typeof productMatch> }) {
  if (body.ids?.length) return body.ids;
  if (!body.match) throw new AppError(400, "No products selected");
  const store = adminStore(req);
  const ids = await productService.matchingProductIds({ ...body.match, store, type: store }, productExport.MAX_MATCHING);
  if (!ids.length) throw new AppError(400, "No products match this search");
  return ids;
}

router.post(
  "/products/bulk-delete",
  productManagers,
  validateBody(z.object({ ids: bulkIds.optional(), match: productMatch.optional() })),
  async (req, res, next) => {
    try {
      res.json(await productExport.bulkDeleteProducts(await bulkTargetIds(req, req.body), adminStore(req)));
    } catch (e) {
      next(e);
    }
  },
);

// CSV in the bulk-import layout: the chosen ids, or every product matching the search.
router.post(
  "/products/export",
  productManagers,
  validateBody(
    z.object({
      ids: bulkIds.optional(),
      match: productMatch.optional(),
      q: z.string().optional(),
      store: z.string().optional(),
      categorySlug: z.string().optional(),
      brandSlug: z.string().optional(),
    }),
  ),
  async (req, res, next) => {
    try {
      const stamp = new Date().toISOString().slice(0, 10);
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader("Content-Disposition", `attachment; filename="products-${stamp}.csv"`);
      const { match, ...opts } = req.body;
      if (match) opts.ids = await bulkTargetIds(req, { match });
      await productExport.exportProductsCsv({ ...opts, store: adminStore(req) }, (chunk) => res.write(chunk));
      res.end();
    } catch (e) {
      if (res.headersSent) return res.end();
      next(e);
    }
  },
);

const feedCell = z.union([z.string(), z.number()]).optional();
const feedRow = z.object({
  id: feedCell,
  title: feedCell,
  description: feedCell,
  detailDescription: feedCell,
  gmcTitle: feedCell,
  gmcDescription: feedCell,
  metaTitle: feedCell,
  metaDescription: feedCell,
  link: feedCell,
  price: feedCell,
  salePrice: feedCell,
  costPrice: feedCell,
  costSalePrice: feedCell,
  brand: feedCell,
  condition: feedCell,
  gtin: feedCell,
  imageLink: feedCell,
  additionalImageLink: feedCell,
  identifierExists: feedCell,
  mpn: feedCell,
  productType: feedCell,
  quantity: feedCell,
  shipping: feedCell,
  tax: feedCell,
  availability: feedCell,
  googleProductCategory: feedCell,
  gmc: feedCell,
  addSlab: feedCell,
  shippingWeight: feedCell,
  customLabel0: feedCell,
});

// Rows keyed on MPN. mode: create (new MPNs only), update (existing only), upsert (both).
router.post(
  "/products/import",
  productManagers,
  validateBody(
    z.object({
      rows: z.array(feedRow).max(1000),
      mode: z.enum(["create", "update", "upsert"]).default("upsert"),
      // Server Embassy: add the card fee and slab profit to the sheet's prices, or sell at them as they are.
      pricing: z.enum(["slab", "final"]).default("slab"),
    }),
  ),
  async (req, res, next) => {
    try {
      res.json(await productImport.importProducts(req.body.rows, req.body.mode, adminStore(req), req.body.pricing));
    } catch (e) {
      next(e);
    }
  },
);

// Which MPNs already exist, so the admin can show new vs existing before importing.
router.post(
  "/products/import/check",
  productManagers,
  validateBody(z.object({ mpns: z.array(z.string().max(200)).max(5000) })),
  async (req, res, next) => {
    try {
      res.json(await productImport.checkMpns(req.body.mpns, adminStore(req)));
    } catch (e) {
      next(e);
    }
  },
);

// Same change applied to the selected products.
router.post(
  "/products/bulk-update",
  productManagers,
  validateBody(
    z.object({
      ids: bulkIds.optional(),
      match: productMatch.optional(),
      set: z
        .object({
          status: z.enum(PUBLISH_STATUSES).optional(),
          stock: z.number().int().min(0).max(1_000_000).optional(),
          condition: z.enum(PRODUCT_CONDITIONS).optional(),
          categoryId: z.string().optional(),
          brandId: z.string().optional(),
          featured: z.boolean().optional(),
          gmc: z.boolean().optional(),
          warranty: z.string().max(80).optional(),
          weightLbs: z.number().min(0).max(10_000).optional(),
          price: z.number().min(0).max(10_000_000).optional(),
          pricePercent: z.number().min(-90).max(500).optional(),
        })
        .strict(),
    }),
  ),
  async (req, res, next) => {
    try {
      const ids = await bulkTargetIds(req, req.body);
      if (req.body.set.gmc === true) await assertBulkFeedReady(adminStore(req), ids, req.body.set.price);
      res.json(await productImport.bulkEditProducts(ids, req.body.set, adminStore(req)));
    } catch (e) {
      next(e);
    }
  },
);

// Google Merchant Center feed (Server Embassy): what it lists, what is left out, and the file.
router.get("/google-feed", productManagers, async (req, res, next) => {
  try {
    const store = adminStore(req);
    if (!sePricing.isServerEmbassy(store)) throw new AppError(404, "This store has no Google feed");
    const count = (f: Record<string, unknown>) => Product.countDocuments({ store, ...f });
    const [inFeed, leftOut, noPrice, noImage, notPublished, notTicked, ownTitle, ownDescription] = await Promise.all([
      count(IN_GOOGLE_FEED),
      count(TICKED_NOT_IN_FEED),
      count({ gmc: true, price: { $not: { $gt: 0 } } }),
      count({ gmc: true, $nor: [{ images: FEED_READY.images }] }),
      count({ gmc: true, status: { $ne: "published" } }),
      count({ gmc: { $ne: true } }),
      count({ ...IN_GOOGLE_FEED, gmcTitle: { $gt: "" } }),
      count({ ...IN_GOOGLE_FEED, gmcDescription: { $gt: "" } }),
    ]);
    res.json({
      inFeed,
      leftOut,
      reasons: { noPrice, noImage, notPublished },
      notTicked,
      ownTitle,
      ownDescription,
      file: await feedService.feedFileInfo("google-merchant.csv"),
    });
  } catch (e) {
    next(e);
  }
});

router.post("/google-feed/rebuild", productManagers, async (req, res, next) => {
  try {
    if (!sePricing.isServerEmbassy(adminStore(req))) throw new AppError(404, "This store has no Google feed");
    const r = await feedService.generateFeed("google-merchant.csv");
    res.json({ products: r.products, bytes: r.bytes, file: await feedService.feedFileInfo("google-merchant.csv") });
  } catch (e) {
    next(e);
  }
});

router.get(
  "/categories",
  validateQuery(adminListQuery),
  async (req, res, next) => {
    try {
      const q = req.query as z.infer<typeof adminListQuery>;
      res.json(await catalogService.listCategoriesPaginated(adminStore(req), { page: q.page, limit: q.limit }));
    } catch (e) {
      next(e);
    }
  },
);

router.get("/categories/all", async (req, res, next) => {
  try {
    res.json(await catalogService.listAllCategories(adminStore(req)));
  } catch (e) {
    next(e);
  }
});

router.post(
  "/categories",
  requireStaff(["super_admin", "admin", "catalog"]),
  validateBody(categoryFields),
  async (req, res, next) => {
    try {
      res.status(201).json(await catalogService.createCategory(req.body, adminStore(req)));
    } catch (e) {
      next(e);
    }
  },
);

router.patch(
  "/categories/:id",
  requireStaff(["super_admin", "admin", "catalog"]),
  validateBody(categoryBody),
  async (req, res, next) => {
    try {
      const category = await catalogService.updateCategory(req.params.id as string, req.body, adminStore(req));
      // Moving a category or changing its % changes what its products sell for.
      if (["parentId", "seFeePercent", "seProfitPercent"].some((k) => k in req.body)) await sePricing.repriceSeProducts();
      res.json(category);
    } catch (e) {
      next(e);
    }
  },
);

router.delete(
  "/categories/:id",
  requireStaff(["super_admin", "admin", "catalog"]),
  async (req, res, next) => {
    try {
      await catalogService.deleteCategory(req.params.id as string, adminStore(req));
      res.status(204).send();
    } catch (e) {
      next(e);
    }
  },
);

// Server Embassy's card fee % and profit slabs, for categories that set no % of their own.
router.get("/pricing", async (_req, res, next) => {
  try {
    res.json(await sePricing.getPricingDefaults());
  } catch (e) {
    next(e);
  }
});

router.put(
  "/pricing",
  requireStaff(["super_admin", "admin", "catalog"]),
  validateBody(
    z.object({
      feePercent: z.number().min(0).max(500),
      profitSlabs: z.array(z.object({ upTo: z.number().positive().max(100_000_000).nullable(), percent: z.number().min(0).max(500) })).min(1).max(30),
    }),
  ),
  async (req, res, next) => {
    try {
      res.json(await sePricing.setPricingDefaults(req.body));
    } catch (e) {
      next(e);
    }
  },
);

router.get("/brands", async (req, res, next) => {
  try {
    res.json(await catalogService.listBrands(adminStore(req)));
  } catch (e) {
    next(e);
  }
});

router.post(
  "/brands",
  requireStaff(["super_admin", "admin", "catalog"]),
  validateBody(
    z.object({
      slug: z.string(),
      name: z.string(),
      logoUrl: z.string().optional(),
      featured: z.boolean().optional(),
      sortOrder: z.number().optional(),
    }),
  ),
  async (req, res, next) => {
    try {
      res.status(201).json(await catalogService.createBrand(req.body, adminStore(req)));
    } catch (e) {
      next(e);
    }
  },
);

router.get(
  "/analytics",
  requireStaff(["super_admin", "admin", "finance", "sales"]),
  async (req, res, next) => {
    try {
      const days = Math.min(365, Math.max(1, Number(req.query.days) || 30));
      const store = (req.query.store as string) || (req.headers["x-store-type"] as string) || "serverembassy";
      res.json(await analyticsService.getAnalytics(store, days));
    } catch (e) {
      next(e);
    }
  },
);

router.get(
  "/orders",
  validateQuery(orderListQuery),
  async (req, res, next) => {
    try {
      const q = req.query as z.infer<typeof orderListQuery>;
      const target = q.type || q.store || (req.headers["x-store-type"] as string) || (req.headers["x-store-origin"] as string) || undefined;
      res.json(
        await orderService.listOrders({
          page: q.page,
          limit: q.limit ?? 20,
          q: q.q,
          ...(q.status ? { status: q.status } : {}),
          store: target,
          type: target,
        }),
      );
    } catch (e) {
      next(e);
    }
  },
);

router.get("/orders/:id", async (req, res, next) => {
  try {
    res.json(await orderService.getOrder(req.params.id as string));
  } catch (e) {
    next(e);
  }
});

router.patch(
  "/orders/:id/status",
  requireStaff(["super_admin", "admin", "finance"]),
  validateBody(
    z.object({
      status: z.enum(ORDER_STATUSES),
      note: z.string().max(1000).optional(),
      notifyCustomer: z.boolean().optional(),
    }),
  ),
  async (req, res, next) => {
    try {
      res.json(
        await orderService.updateOrderStatus(req.params.id as string, req.body.status, {
          by: req.auth?.email,
          note: req.body.note,
          notifyCustomer: req.body.notifyCustomer,
        }),
      );
    } catch (e) {
      next(e);
    }
  },
);

// Square card payments: Server Embassy holds them; staff check them here, then capture, void or refund.
const paymentStaff = requireStaff(["super_admin", "admin", "finance"]);
const byOf = (req: Request) => req.auth?.email || "admin";
router.post("/orders/:id/payment/refresh", paymentStaff, async (req, res, next) => {
  try {
    res.json(await orderService.refreshOrderPayment(String(req.params.id), { by: byOf(req) }));
  } catch (e) {
    next(e);
  }
});
router.post(
  "/orders/:id/payment/capture",
  paymentStaff,
  validateBody(z.object({ notifyCustomer: z.boolean().optional() })),
  async (req, res, next) => {
    try {
      res.json(await orderService.captureOrderPayment(String(req.params.id), { by: byOf(req), notifyCustomer: req.body.notifyCustomer }));
    } catch (e) {
      next(e);
    }
  },
);
router.post(
  "/orders/:id/payment/void",
  paymentStaff,
  validateBody(z.object({ note: z.string().max(500).optional(), notifyCustomer: z.boolean().optional() })),
  async (req, res, next) => {
    try {
      res.json(await orderService.voidOrderPayment(String(req.params.id), { by: byOf(req), note: req.body.note, notifyCustomer: req.body.notifyCustomer }));
    } catch (e) {
      next(e);
    }
  },
);
router.post(
  "/orders/:id/payment/refund",
  paymentStaff,
  validateBody(z.object({ amount: z.number().positive().max(10_000_000).optional(), reason: z.string().max(190).optional(), notifyCustomer: z.boolean().optional() })),
  async (req, res, next) => {
    try {
      res.json(
        await orderService.refundOrderPayment(String(req.params.id), {
          by: byOf(req),
          amount: req.body.amount,
          reason: req.body.reason,
          notifyCustomer: req.body.notifyCustomer,
        }),
      );
    } catch (e) {
      next(e);
    }
  },
);

router.post(
  "/orders/:id/shipments",
  requireStaff(["super_admin", "admin", "finance"]),
  validateBody(
    z.object({
      carrier: z.string().trim().min(1).max(60),
      service: z.string().trim().max(80).optional(),
      trackingNumber: z.string().trim().min(3).max(80),
      trackingUrl: z.string().trim().url().max(500).optional().or(z.literal("")),
      status: z.enum(["dispatched", "shipped"]).optional(),
      note: z.string().max(1000).optional(),
      notifyCustomer: z.boolean().optional(),
    }),
  ),
  async (req, res, next) => {
    try {
      const { carrier, service, trackingNumber, trackingUrl, status, note, notifyCustomer } = req.body;
      res.json(
        await orderService.addShipment(
          req.params.id as string,
          { carrier, service, trackingNumber, trackingUrl },
          { by: req.auth?.email, status, note, notifyCustomer },
        ),
      );
    } catch (e) {
      next(e);
    }
  },
);

router.get("/quotes", async (req, res, next) => {
  try {
    const store = (req.query.type as string) || (req.query.store as string) || (req.headers["x-store-type"] as string) || (req.headers["x-store-origin"] as string) || undefined;
    const page = req.query.page ? Number(req.query.page) : undefined;
    const limit = req.query.limit ? Number(req.query.limit) : undefined;
    const kind = typeof req.query.kind === "string" ? req.query.kind : undefined;
    if (page != null || limit != null || kind) {
      res.json(await orderService.listQuotesPaginated({ page, limit, store, type: store, kind }));
    } else {
      res.json(await orderService.listQuotes({ ...(store ? { store, type: store } : {}) }));
    }
  } catch (e) {
    next(e);
  }
});

router.patch(
  "/quotes/:id/status",
  requireStaff(["super_admin", "admin", "sales"]),
  validateBody(z.object({ status: z.enum(QUOTE_STATUSES) })),
  async (req, res, next) => {
    try {
      res.json(await orderService.updateQuoteStatus(req.params.id as string, req.body.status));
    } catch (e) {
      next(e);
    }
  },
);

router.get("/customers", async (req, res, next) => {
  try {
    const store = (req.query.type as string) || (req.query.store as string) || (req.headers["x-store-type"] as string) || (req.headers["x-store-origin"] as string) || undefined;
    const page = req.query.page ? Number(req.query.page) : undefined;
    const limit = req.query.limit ? Number(req.query.limit) : undefined;
    if (page != null || limit != null) {
      res.json(await orderService.listCustomersPaginated({ page, limit, store, type: store }));
    } else {
      res.json(await orderService.listCustomers(store ? { store, type: store } : undefined));
    }
  } catch (e) {
    next(e);
  }
});

router.patch(
  "/customers/:id/tax-exempt",
  requireStaff(["super_admin", "admin", "sales"]),
  validateBody(z.object({ taxExempt: z.enum(TAX_EXEMPT_STATUSES) })),
  async (req, res, next) => {
    try {
      res.json(await orderService.updateCustomerTaxExempt(req.params.id as string, req.body.taxExempt));
    } catch (e) {
      next(e);
    }
  },
);

router.get("/settings", async (req, res, next) => {
  try {
    const origin =
      (req.headers["x-store-origin"] as string) ||
      (req.headers.origin as string) ||
      (req.headers.referer as string) ||
      "";
    res.json(await catalogService.getStoreSettings(origin));
  } catch (e) {
    next(e);
  }
});

router.get("/shipping/fedex-status", async (req, res, next) => {
  try {
    const rawStore =
      (req.query.type as string) ||
      (req.query.store as string) ||
      (req.headers["x-store-origin"] as string) ||
      (req.headers["x-store-type"] as string) ||
      (req.headers.origin as string) ||
      "powerline";
    const storeId = stripeService.resolveStore(rawStore, req.headers.origin as string);
    res.json(fedexService.getFedExStatus(storeId));
  } catch (e) {
    next(e);
  }
});

router.get("/shipping/fedex-test", async (req, res, next) => {
  try {
    const rawStore =
      (req.query.type as string) ||
      (req.query.store as string) ||
      (req.headers["x-store-origin"] as string) ||
      (req.headers["x-store-type"] as string) ||
      (req.headers.origin as string) ||
      "powerline";
    const storeId = stripeService.resolveStore(rawStore, req.headers.origin as string);
    res.json(await fedexService.testFedExConnection(storeId));
  } catch (e) {
    next(e);
  }
});

router.patch(
  "/settings",
  requireStaff(["super_admin", "admin"]),
  validateBody(settingsBody),
  async (req, res, next) => {
    try {
      const origin =
        (req.headers["x-store-origin"] as string) ||
        (req.headers.origin as string) ||
        (req.headers.referer as string) ||
        "";
      res.json(await catalogService.updateStoreSettings(req.body, origin));
    } catch (e) {
      next(e);
    }
  },
);

router.get("/banners", async (req, res, next) => {
  try {
    res.json(await catalogService.listBanners(adminStore(req)));
  } catch (e) {
    next(e);
  }
});

router.post(
  "/banners",
  requireStaff(["super_admin", "admin", "content"]),
  validateBody(
    z.object({
      title: z.string(),
      subtitle: z.string().optional(),
      ctaLabel: z.string().optional(),
      href: z.string(),
      imageUrl: z.string().optional(),
      size: z.enum(["hero", "half", "third"]).optional(),
      sortOrder: z.number().optional(),
      active: z.boolean().optional(),
    }),
  ),
  async (req, res, next) => {
    try {
      res.status(201).json(await catalogService.createBanner(req.body, adminStore(req)));
    } catch (e) {
      next(e);
    }
  },
);

router.patch(
  "/banners/:id",
  requireStaff(["super_admin", "admin", "content"]),
  validateBody(bannerBody),
  async (req, res, next) => {
    try {
      res.json(await catalogService.updateBanner(req.params.id as string, req.body, adminStore(req)));
    } catch (e) {
      next(e);
    }
  },
);

router.delete(
  "/banners/:id",
  requireStaff(["super_admin", "admin", "content"]),
  async (req, res, next) => {
    try {
      await catalogService.deleteBanner(req.params.id as string, adminStore(req));
      res.status(204).send();
    } catch (e) {
      next(e);
    }
  },
);

router.get("/pages", async (req, res, next) => {
  try {
    res.json(await catalogService.listCmsPages(adminStore(req)));
  } catch (e) {
    next(e);
  }
});

router.patch(
  "/pages/:slug",
  requireStaff(["super_admin", "admin", "content"]),
  validateBody(
    z.object({
      title: z.string().optional(),
      body: z.string().optional(),
      published: z.boolean().optional(),
    }),
  ),
  async (req, res, next) => {
    try {
      res.json(await catalogService.updateCmsPage(req.params.slug as string, req.body, adminStore(req)));
    } catch (e) {
      next(e);
    }
  },
);

router.patch(
  "/brands/:id",
  requireStaff(["super_admin", "admin", "catalog"]),
  validateBody(
    z.object({
      slug: z.string().optional(),
      name: z.string().optional(),
      featured: z.boolean().optional(),
      sortOrder: z.number().optional(),
    }),
  ),
  async (req, res, next) => {
    try {
      res.json(await catalogService.updateBrand(req.params.id as string, req.body, adminStore(req)));
    } catch (e) {
      next(e);
    }
  },
);

router.delete(
  "/brands/:id",
  requireStaff(["super_admin", "admin", "catalog"]),
  async (req, res, next) => {
    try {
      await catalogService.deleteBrand(req.params.id as string, adminStore(req));
      res.status(204).send();
    } catch (e) {
      next(e);
    }
  },
);

router.post(
  "/pages",
  requireStaff(["super_admin", "admin", "content"]),
  validateBody(
    z.object({
      slug: z.string().min(1),
      title: z.string().min(1),
      body: z.string().default(""),
      published: z.boolean().default(true),
    }),
  ),
  async (req, res, next) => {
    try {
      res.status(201).json(await catalogService.createCmsPage(req.body, adminStore(req)));
    } catch (e) {
      next(e);
    }
  },
);

router.delete(
  "/pages/:slug",
  requireStaff(["super_admin", "admin", "content"]),
  async (req, res, next) => {
    try {
      await catalogService.deleteCmsPage(req.params.slug as string, adminStore(req));
      res.status(204).send();
    } catch (e) {
      next(e);
    }
  },
);

// ---- SEO: meta title and description of categories and fixed pages ----
const seoEditors = requireStaff(["super_admin", "admin", "catalog", "content", "editor"]);
const seoFields = z.object({
  metaTitle: z.string().trim().max(200),
  metaDescription: z.string().trim().max(500),
});

router.get("/seo/pages", seoEditors, async (_req, res, next) => {
  try {
    res.json(await seoService.listPages());
  } catch (e) {
    next(e);
  }
});

router.patch("/seo/pages", seoEditors, validateBody(seoFields.extend({ path: z.string().max(200) })), async (req, res, next) => {
  try {
    const { path, ...input } = req.body;
    res.json(await seoService.updatePage(path, input));
  } catch (e) {
    next(e);
  }
});

router.patch("/seo/products/:id", seoEditors, validateBody(seoFields), async (req, res, next) => {
  try {
    const { metaTitle, metaDescription } = req.body;
    res.json(adminView(req, await productService.updateProduct(req.params.id as string, ownMeta(req, { metaTitle, metaDescription }))));
  } catch (e) {
    next(e);
  }
});

router.patch("/seo/categories/:id", seoEditors, validateBody(seoFields), async (req, res, next) => {
  try {
    res.json(await seoService.updateCategorySeo(req.params.id as string, req.body));
  } catch (e) {
    next(e);
  }
});

// ---- Blog ----
const blogFields = z.object({
  slug: z.string().max(120),
  store: z.string().max(40),
  title: z.string().min(1).max(200),
  metaTitle: z.string().max(120),
  description: z.string().max(320),
  excerpt: z.string().max(400),
  topic: z.string().max(60),
  coverImage: z.string().max(500),
  author: z.string().max(120),
  body: z.string().max(200_000),
  faqs: z.array(z.object({ question: z.string().min(1), answer: z.string().min(1) })).max(20),
  published: z.boolean(),
  publishedAt: z.union([z.string().datetime({ offset: true }), z.null()]),
});
const blogEditors = requireStaff(["super_admin", "admin", "content", "editor"]);

// Image upload for products and the blog: the raw image file is the request body.
router.post(
  "/uploads",
  blogEditors,
  express.raw({ type: () => true, limit: uploadService.MAX_UPLOAD_BYTES }),
  async (req, res, next) => {
    try {
      const filePath = await uploadService.saveImage(req.body);
      const origin = env.PUBLIC_API_URL?.replace(/\/$/, "") || `${req.protocol}://${req.get("host")}`;
      res.status(201).json({ url: `${origin}${filePath}`, path: filePath });
    } catch (e) {
      next(e);
    }
  },
);

router.get("/blog", validateQuery(z.object({ store: z.string().optional() })), async (req, res, next) => {
  try {
    res.json(await blogService.listAll(req.query.store as string | undefined));
  } catch (e) {
    next(e);
  }
});

router.get("/blog/:id", async (req, res, next) => {
  try {
    res.json(await blogService.getById(req.params.id as string));
  } catch (e) {
    next(e);
  }
});

router.post("/blog", blogEditors, validateBody(blogFields.partial().extend({ title: z.string().min(1).max(200) })), async (req, res, next) => {
  try {
    res.status(201).json(await blogService.createPost(req.body));
  } catch (e) {
    next(e);
  }
});

router.patch("/blog/:id", blogEditors, validateBody(blogFields.partial()), async (req, res, next) => {
  try {
    res.json(await blogService.updatePost(req.params.id as string, req.body));
  } catch (e) {
    next(e);
  }
});

router.delete("/blog/:id", blogEditors, async (req, res, next) => {
  try {
    await blogService.deletePost(req.params.id as string);
    res.status(204).send();
  } catch (e) {
    next(e);
  }
});

router.get("/coupons", async (req, res, next) => {
  try {
    res.json(await couponService.listCoupons(adminStore(req)));
  } catch (e) {
    next(e);
  }
});

router.post(
  "/coupons",
  requireStaff(["super_admin", "admin", "catalog"]),
  validateBody(
    z.object({
      code: z.string().min(1),
      type: z.enum(COUPON_TYPES),
      value: z.number().positive(),
      minSubtotal: z.number().nonnegative().optional(),
      maxDiscount: z.number().nonnegative().optional(),
      expiresAt: z.string().datetime().optional(),
      usageLimit: z.number().int().nonnegative().optional(),
      active: z.boolean().optional(),
    }),
  ),
  async (req, res, next) => {
    try {
      res.status(201).json(await couponService.createCoupon(req.body, adminStore(req)));
    } catch (e) {
      next(e);
    }
  },
);

router.patch(
  "/coupons/:id",
  requireStaff(["super_admin", "admin", "catalog"]),
  validateBody(
    z.object({
      code: z.string().min(1).optional(),
      type: z.enum(COUPON_TYPES).optional(),
      value: z.number().positive().optional(),
      minSubtotal: z.number().nonnegative().optional(),
      maxDiscount: z.number().nonnegative().nullable().optional(),
      expiresAt: z.string().datetime().nullable().optional(),
      usageLimit: z.number().int().nonnegative().nullable().optional(),
      active: z.boolean().optional(),
    }),
  ),
  async (req, res, next) => {
    try {
      res.json(await couponService.updateCoupon(req.params.id as string, req.body, adminStore(req)));
    } catch (e) {
      next(e);
    }
  },
);

router.delete(
  "/coupons/:id",
  requireStaff(["super_admin", "admin", "catalog"]),
  async (req, res, next) => {
    try {
      await couponService.deleteCoupon(req.params.id as string, adminStore(req));
      res.status(204).send();
    } catch (e) {
      next(e);
    }
  },
);

router.get("/messages", async (req, res, next) => {
  try {
    const store = (req.query.type as string) || (req.query.store as string) || (req.headers["x-store-type"] as string) || (req.headers["x-store-origin"] as string) || undefined;
    const filter = store ? { store, type: store } : {};
    // The Server Embassy admin asks for a page and expects { items, total, ... }; older clients get the plain list.
    if (req.query.page || req.query.limit) {
      res.json(
        await contactService.listContactMessagesPaginated({
          page: Number(req.query.page) || undefined,
          limit: Number(req.query.limit) || undefined,
          ...filter,
        }),
      );
      return;
    }
    res.json(await contactService.listContactMessages(filter));
  } catch (e) {
    next(e);
  }
});

router.patch(
  "/messages/:id",
  validateBody(z.object({ read: z.boolean() })),
  async (req, res, next) => {
    try {
      res.json(await contactService.markContactMessageRead(req.params.id as string, req.body.read));
    } catch (e) {
      next(e);
    }
  },
);

router.delete(
  "/messages/:id",
  async (req, res, next) => {
    try {
      await contactService.deleteContactMessage(req.params.id as string);
      res.status(204).send();
    } catch (e) {
      next(e);
    }
  },
);

// ── Product reviews ─────────────────────────────────────────────────────────

const reviewStaff = requireStaff(["super_admin", "admin", "content"]);

router.get(
  "/reviews",
  reviewStaff,
  validateQuery(
    z.object({
      page: z.coerce.number().int().min(1).optional(),
      limit: z.coerce.number().int().min(1).max(100).optional(),
      status: z.enum(REVIEW_STATUSES).optional(),
    }),
  ),
  async (req, res, next) => {
    try {
      res.json(await reviewService.listReviews(req.query as Parameters<typeof reviewService.listReviews>[0]));
    } catch (e) {
      next(e);
    }
  },
);

router.patch("/reviews/:id", reviewStaff, validateBody(z.object({ status: z.enum(REVIEW_STATUSES) })), async (req, res, next) => {
  try {
    res.json(await reviewService.setReviewStatus(String(req.params.id), req.body.status));
  } catch (e) {
    next(e);
  }
});

router.post("/orders/:id/review-request", requireStaff(["super_admin", "admin", "finance"]), async (req, res, next) => {
  try {
    res.json(await reviewService.sendReviewLink(String(req.params.id)));
  } catch (e) {
    next(e);
  }
});

router.delete("/reviews/:id", reviewStaff, async (req, res, next) => {
  try {
    await reviewService.deleteReview(String(req.params.id));
    res.status(204).send();
  } catch (e) {
    next(e);
  }
});

// ── Estimates, invoices and purchase orders ─────────────────────────────────

const docStaff = requireStaff(["super_admin", "admin", "sales", "finance"]);
const docParty = z
  .object({
    name: z.string().max(200).optional(),
    company: z.string().max(200).optional(),
    address: z.string().max(1000).optional(),
    phone: z.string().max(60).optional(),
    email: z.string().max(200).optional(),
  })
  .partial();
const docBody = z.object({
  type: z.enum(DOCUMENT_TYPES).optional(),
  number: z.string().max(40).optional(),
  date: z.string().max(40).optional(),
  dueDate: z.string().max(40).nullable().optional(),
  status: z.enum(DOCUMENT_STATUSES).optional(),
  party: docParty.optional(),
  shipTo: docParty.optional(),
  items: z
    .array(
      z.object({
        sku: z.string().max(120).optional(),
        description: z.string().max(1000).optional(),
        details: z.string().max(4000).optional(),
        qty: z.coerce.number().min(0).max(1_000_000).optional(),
        rate: z.coerce.number().min(0).max(100_000_000).optional(),
        tax: z.coerce.number().min(0).max(100_000_000).optional(),
      }),
    )
    .max(200)
    .optional(),
  shipping: z.coerce.number().min(0).max(10_000_000).optional(),
  ccFeePercent: z.coerce.number().min(0).max(20).optional(),
  notes: z.string().max(4000).optional(),
});

router.get("/documents/settings", docStaff, async (_req, res, next) => {
  try {
    res.json(await documentService.getSettings());
  } catch (e) {
    next(e);
  }
});

router.put(
  "/documents/settings",
  requireStaff(["super_admin", "admin", "finance"]),
  validateBody(
    z.object({
      bankDetails: z.string().max(2000).optional(),
      ccFeePercent: z.coerce.number().min(0).max(20).optional(),
      footer: z.string().max(300).optional(),
      itemDetails: z.string().max(4000).optional(),
      estimateValidDays: z.coerce.number().int().min(0).max(365).optional(),
      invoiceDueDays: z.coerce.number().int().min(0).max(365).optional(),
    }),
  ),
  async (req, res, next) => {
    try {
      res.json(await documentService.updateSettings(req.body));
    } catch (e) {
      next(e);
    }
  },
);

router.get("/documents/defaults/:type", docStaff, async (req, res, next) => {
  try {
    const type = z.enum(DOCUMENT_TYPES).parse(req.params.type);
    res.json(await documentService.newDocumentDefaults(type));
  } catch (e) {
    next(e);
  }
});

router.get("/documents", docStaff, async (req, res, next) => {
  try {
    const type = req.query.type ? z.enum(DOCUMENT_TYPES).parse(req.query.type) : undefined;
    res.json(
      await documentService.listDocuments({
        type,
        q: typeof req.query.q === "string" ? req.query.q : undefined,
        status: typeof req.query.status === "string" ? req.query.status : undefined,
        page: req.query.page ? Number(req.query.page) : undefined,
        limit: req.query.limit ? Number(req.query.limit) : undefined,
      }),
    );
  } catch (e) {
    next(e);
  }
});

router.get("/documents/:id", docStaff, async (req, res, next) => {
  try {
    res.json(await documentService.getDocument(String(req.params.id)));
  } catch (e) {
    next(e);
  }
});

router.post("/documents", docStaff, validateBody(docBody.extend({ type: z.enum(DOCUMENT_TYPES) })), async (req, res, next) => {
  try {
    res.status(201).json(await documentService.createDocument(req.body, req.auth?.email ?? ""));
  } catch (e) {
    next(e);
  }
});

router.patch("/documents/:id", docStaff, validateBody(docBody.omit({ type: true })), async (req, res, next) => {
  try {
    res.json(await documentService.updateDocument(String(req.params.id), req.body));
  } catch (e) {
    next(e);
  }
});

router.delete("/documents/:id", docStaff, async (req, res, next) => {
  try {
    res.json(await documentService.deleteDocument(String(req.params.id)));
  } catch (e) {
    next(e);
  }
});

router.post("/documents/:id/convert", docStaff, async (req, res, next) => {
  try {
    res.status(201).json(await documentService.convertToInvoice(String(req.params.id), req.auth?.email ?? ""));
  } catch (e) {
    next(e);
  }
});

router.post(
  "/documents/:id/send",
  docStaff,
  validateBody(z.object({ to: z.string().email().max(200).optional().or(z.literal("")), message: z.string().max(2000).optional() })),
  async (req, res, next) => {
    try {
      res.json(await documentService.sendDocument(String(req.params.id), req.body));
    } catch (e) {
      next(e);
    }
  },
);

router.post("/documents/:id/payment-link", docStaff, async (req, res, next) => {
  try {
    res.json(await documentService.createPaymentLinkFor(String(req.params.id)));
  } catch (e) {
    next(e);
  }
});

router.post("/documents/:id/refresh-payment", docStaff, async (req, res, next) => {
  try {
    res.json(await documentService.refreshPaymentById(String(req.params.id)));
  } catch (e) {
    next(e);
  }
});

router.post(
  "/documents/:id/mark-paid",
  requireStaff(["super_admin", "admin", "finance", "sales"]),
  validateBody(
    z.object({
      method: z.enum(DOCUMENT_PAYMENT_METHODS),
      reference: z.string().max(200).optional(),
      amount: z.coerce.number().min(0).max(100_000_000).optional(),
      paidAt: z.string().max(40).optional(),
    }),
  ),
  async (req, res, next) => {
    try {
      res.json(await documentService.markPaid(String(req.params.id), req.body));
    } catch (e) {
      next(e);
    }
  },
);

router.post("/documents/:id/mark-unpaid", requireStaff(["super_admin", "admin", "finance"]), async (req, res, next) => {
  try {
    res.json(await documentService.markUnpaid(String(req.params.id)));
  } catch (e) {
    next(e);
  }
});

// ── Email settings (Server Embassy) ─────────────────────────────────────────

const mailAdmins = requireStaff(["super_admin", "admin"]);

router.get("/mail/accounts", mailAdmins, async (_req, res, next) => {
  try {
    res.json(await storeMail.listAccounts());
  } catch (e) {
    next(e);
  }
});

router.put(
  "/mail/accounts",
  mailAdmins,
  validateBody(
    z.object({
      email: z.string().email().max(200),
      fromName: z.string().max(120).optional(),
      username: z.string().max(200).optional(),
      password: z.string().max(300).nullable().optional(),
      host: z.string().max(200).optional(),
      port: z.coerce.number().int().min(1).max(65535).optional(),
      secure: z.boolean().optional(),
    }),
  ),
  async (req, res, next) => {
    try {
      res.json(await storeMail.saveAccount(req.body));
    } catch (e) {
      next(e);
    }
  },
);

router.delete("/mail/accounts/:email", mailAdmins, async (req, res, next) => {
  try {
    res.json(await storeMail.deleteAccount(String(req.params.email)));
  } catch (e) {
    next(e);
  }
});

router.post(
  "/mail/accounts/test",
  mailAdmins,
  validateBody(z.object({ email: z.string().email(), to: z.string().email().optional().or(z.literal("")) })),
  async (req, res, next) => {
    try {
      res.json(await storeMail.testAccount(req.body.email, req.body.to || undefined));
    } catch (e) {
      next(e);
    }
  },
);

router.get("/mail/events", mailAdmins, async (_req, res, next) => {
  try {
    res.json(await storeMail.getEventSettings());
  } catch (e) {
    next(e);
  }
});

router.put(
  "/mail/events/:key",
  mailAdmins,
  validateBody(
    z.object({
      enabled: z.boolean().optional(),
      fromEmail: z.string().max(200).optional(),
      to: z.array(z.string().max(200)).max(20).optional(),
      cc: z.array(z.string().max(200)).max(20).optional(),
      bcc: z.array(z.string().max(200)).max(20).optional(),
      replyTo: z.string().max(200).optional(),
      subject: z.string().max(300).optional(),
      heading: z.string().max(300).optional(),
      body: z.string().max(5000).optional(),
      button: z.string().max(80).optional(),
    }),
  ),
  async (req, res, next) => {
    try {
      res.json(await storeMail.saveEventSettings(String(req.params.key), req.body));
    } catch (e) {
      next(e);
    }
  },
);

router.post("/mail/events/:key/reset", mailAdmins, async (req, res, next) => {
  try {
    res.json(await storeMail.resetEventText(String(req.params.key)));
  } catch (e) {
    next(e);
  }
});

router.post("/mail/events/:key/test", mailAdmins, validateBody(z.object({ to: z.string().email() })), async (req, res, next) => {
  try {
    res.json(await storeMail.sendTest(String(req.params.key), req.body.to));
  } catch (e) {
    next(e);
  }
});

// ── Email settings (Power Line) ─────────────────────────────────────────────

// keepToStore has set this header to the account's own store.
router.use("/powerline-mail", mailAdmins, (req, _res, next) =>
  next(req.headers["x-store-origin"] === "powerline" ? undefined : new AppError(403, "This section belongs to Power Line")),
);

router.get("/powerline-mail", async (_req, res, next) => {
  try {
    const [accounts, routes, texts] = await Promise.all([powerlineMail.listAccounts(), powerlineMail.getRoutes(), powerlineMail.getTexts()]);
    res.json({ accounts, routes, texts });
  } catch (e) {
    next(e);
  }
});

router.put(
  "/powerline-mail/accounts",
  validateBody(
    z.object({
      email: z.string().trim().email().max(200),
      fromName: z.string().max(120).optional(),
      username: z.string().max(200).optional(),
      password: z.string().max(300).nullable().optional(),
      host: z.string().max(200).optional(),
      port: z.coerce.number().int().min(1).max(65535).optional(),
    }),
  ),
  async (req, res, next) => {
    try {
      res.json(await powerlineMail.saveAccount(req.body));
    } catch (e) {
      next(e);
    }
  },
);

router.delete("/powerline-mail/accounts/:email", async (req, res, next) => {
  try {
    res.json(await powerlineMail.deleteAccount(String(req.params.email)));
  } catch (e) {
    next(e);
  }
});

router.post(
  "/powerline-mail/accounts/test",
  validateBody(z.object({ email: z.string().email(), to: z.string().email().optional().or(z.literal("")) })),
  async (req, res, next) => {
    try {
      res.json(await powerlineMail.testAccount(req.body.email, req.body.to || undefined));
    } catch (e) {
      next(e);
    }
  },
);

router.put(
  "/powerline-mail/routes/:key",
  validateBody(z.object({ fromEmail: z.string().max(200), to: z.array(z.string().max(200)).max(20) })),
  async (req, res, next) => {
    try {
      res.json(await powerlineMail.saveRoute(String(req.params.key), req.body));
    } catch (e) {
      next(e);
    }
  },
);

const mailWording = z.object({ subject: z.string().max(300), heading: z.string().max(300), body: z.string().max(5000) });

router.put("/powerline-mail/texts/:key", validateBody(mailWording), async (req, res, next) => {
  try {
    res.json(await powerlineMail.saveText(String(req.params.key), req.body));
  } catch (e) {
    next(e);
  }
});

router.post("/powerline-mail/texts/:key/preview", validateBody(mailWording), async (req, res, next) => {
  try {
    res.json(await powerlineMail.previewText(String(req.params.key), req.body));
  } catch (e) {
    next(e);
  }
});

router.post("/powerline-mail/texts/:key/test", validateBody(mailWording.extend({ to: z.string().email() })), async (req, res, next) => {
  try {
    const { to, ...draft } = req.body;
    res.json(await powerlineMail.testText(String(req.params.key), draft, to));
  } catch (e) {
    next(e);
  }
});

export default router;
