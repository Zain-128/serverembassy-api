import { Router, type Request } from "express";
import { z } from "zod";
import * as productService from "../services/product.service.js";
import * as catalogService from "../services/catalog.service.js";
import * as orderService from "../services/order.service.js";
import * as couponService from "../services/coupon.service.js";
import * as authService from "../services/auth.service.js";
import * as blogService from "../services/blog.service.js";
import * as seoService from "../services/seo.service.js";
import { countGoogleFeedProducts } from "../services/product-export.service.js";
import { storeKey } from "../lib/staff-store.js";
import { isServerEmbassy, publicCategory } from "../services/se-pricing.service.js";
import * as analyticsService from "../services/analytics.service.js";
import * as reviewService from "../services/review.service.js";
import { newAddress } from "../services/legacy-redirect.service.js";
import { validateQuery, validateBody } from "../middleware/validate.js";
import { requireAuth, requireCustomer } from "../middleware/auth.js";
import { AppError } from "../lib/errors.js";

const router = Router();

/** The store a storefront request comes from. */
const storeFrom = (req: Request) => storeKey(req.headers["x-store-origin"] || req.headers["x-store-type"] || req.query.store);

const listQuerySchema = z.object({
  page: z.coerce.number().optional(),
  limit: z.coerce.number().optional(),
  q: z.string().optional(),
  category: z.string().optional(),
  brand: z.string().optional(),
  minPrice: z.coerce.number().optional(),
  maxPrice: z.coerce.number().optional(),
  inStock: z.coerce.boolean().optional(),
  outOfStock: z.coerce.boolean().optional(),
  condition: z.enum(["new", "refurbished"]).optional(),
  featured: z.coerce.boolean().optional(),
  deal: z.coerce.boolean().optional(),
  sort: z.enum(["price_asc", "price_desc", "newest", "sku", "rating"]).optional(),
  store: z.string().optional(),
  type: z.string().optional(),
});

router.get(
  "/products",
  validateQuery(listQuerySchema),
  async (req, res, next) => {
    try {
      const q = req.query as z.infer<typeof listQuerySchema>;
      const target = q.type || q.store || (req.headers["x-store-type"] as string) || (req.headers["x-store-origin"] as string) || undefined;
      const result = await productService.listProducts(
        {
          page: q.page,
          limit: q.limit,
          q: q.q,
          categorySlug: q.category,
          brandSlug: q.brand,
          minPrice: q.minPrice,
          maxPrice: q.maxPrice,
          inStock: q.inStock,
          outOfStock: q.outOfStock,
          condition: q.condition,
          featured: q.featured,
          deal: q.deal,
          sort: q.sort,
          store: target,
          type: target,
          sePrices: isServerEmbassy(target),
        },
        true,
      );
      res.json(result);
    } catch (e) {
      next(e);
    }
  },
);

// Must stay above "/products/:slug". Used by the storefront's XML sitemaps.
const sitemapQuerySchema = z.object({
  page: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(5000).optional(),
  /** "in": our own stock; "order": everything else; unset: all. */
  stock: z.enum(["in", "order"]).optional(),
});

router.get("/products/sitemap", validateQuery(sitemapQuerySchema), async (req, res, next) => {
  try {
    const q = req.query as z.infer<typeof sitemapQuerySchema>;
    // Only Server Embassy splits its sitemap by stock; its older builds sent no store header.
    const store = q.stock ? "serverembassy" : storeFrom(req);
    res.json(await productService.listSitemapProducts({ store, page: q.page, limit: q.limit, stock: q.stock }));
  } catch (e) {
    next(e);
  }
});

router.get("/products/by-ids", validateQuery(z.object({ ids: z.string().optional() })), async (req, res, next) => {
  try {
    const ids = String(req.query.ids ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    res.json(await productService.getProductsByIds(ids, storeFrom(req)));
  } catch (e) {
    next(e);
  }
});

// ── Product reviews (verified buyers) ───────────────────────────────────────

router.get("/products/:id/reviews", async (req, res, next) => {
  try {
    res.json(await reviewService.getProductReviews(String(req.params.id)));
  } catch (e) {
    next(e);
  }
});

router.get("/reviews/:token", async (req, res, next) => {
  try {
    res.json(await reviewService.getReviewForm(String(req.params.token)));
  } catch (e) {
    next(e);
  }
});

router.post(
  "/reviews/:token",
  validateBody(
    z.object({
      productId: z.string().regex(/^[0-9a-f]{24}$/),
      rating: z.number().int().min(1).max(5),
      title: z.string().trim().max(120).optional(),
      body: z.string().trim().min(10).max(3000),
      name: z.string().trim().min(1).max(60),
    }),
  ),
  async (req, res, next) => {
    try {
      res.status(201).json(await reviewService.submitReview(String(req.params.token), req.body));
    } catch (e) {
      next(e);
    }
  },
);

/** Server Embassy only: where an address of the old site now lives (404 when nowhere). */
router.get("/legacy-redirect", async (req, res, next) => {
  try {
    const path = typeof req.query.path === "string" ? req.query.path : "";
    const to = storeFrom(req) === "serverembassy" && path ? await newAddress(path) : null;
    res.set("Cache-Control", "public, max-age=600");
    if (!to) return void res.status(404).json({ error: "Not found" });
    res.json({ to });
  } catch (e) {
    next(e);
  }
});

router.get("/products/:slug", async (req, res, next) => {
  try {
    const product = await productService.getProductBySlug(req.params.slug, true, storeFrom(req));
    res.json(product);
  } catch (e) {
    next(e);
  }
});

router.get("/categories", async (req, res, next) => {
  try {
    res.json((await catalogService.getCategoryTree(storeFrom(req))).map((c) => publicCategory(c as Record<string, unknown>)));
  } catch (e) {
    next(e);
  }
});

router.get("/categories/homepage", async (req, res, next) => {
  try {
    res.json((await catalogService.listCategories(storeFrom(req), true)).map(publicCategory));
  } catch (e) {
    next(e);
  }
});

router.get("/categories/:slug", async (req, res, next) => {
  try {
    res.json(publicCategory(await catalogService.getCategoryBySlug(req.params.slug, storeFrom(req))));
  } catch (e) {
    next(e);
  }
});

router.get("/brands", async (req, res, next) => {
  try {
    res.json(await catalogService.listBrands(storeFrom(req)));
  } catch (e) {
    next(e);
  }
});

router.get("/banners", async (req, res, next) => {
  try {
    res.json(await catalogService.listBanners(storeFrom(req), true));
  } catch (e) {
    next(e);
  }
});

router.post(
  "/coupons/validate",
  validateBody(z.object({ code: z.string().min(1), subtotal: z.number().nonnegative() })),
  async (req, res, next) => {
    try {
      const { code, subtotal } = req.body;
      const { coupon, discount } = await couponService.validateCoupon(code, subtotal, storeFrom(req));
      res.json({
        valid: true,
        code: coupon.code,
        discount,
        type: coupon.type,
        value: coupon.value,
      });
    } catch (e) {
      if (e instanceof AppError) {
        res.json({ valid: false, error: e.message });
        return;
      }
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
    res.json(await catalogService.getPublicStoreSettings(origin));
  } catch (e) {
    next(e);
  }
});

router.get("/stock-count", async (_req, res, next) => {
  try {
    res.json({ count: await countGoogleFeedProducts() });
  } catch (e) {
    next(e);
  }
});

// Staff-written meta titles and descriptions of fixed pages, by path.
router.get("/page-seo", async (_req, res, next) => {
  try {
    res.json(await seoService.getPageSeo());
  } catch (e) {
    next(e);
  }
});

// ---- Blog (published posts only) ----
const blogListQuery = z.object({
  store: z.string().max(40).optional(),
  page: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

router.get("/blog", validateQuery(blogListQuery), async (req, res, next) => {
  try {
    const q = req.query as z.infer<typeof blogListQuery>;
    res.json(await blogService.listPublished(q.store || "serverembassy", { page: q.page, limit: q.limit }));
  } catch (e) {
    next(e);
  }
});

// Must stay above "/blog/:slug".
router.get("/blog/sitemap", validateQuery(blogListQuery), async (req, res, next) => {
  try {
    res.json(await blogService.listSitemap((req.query.store as string) || "serverembassy"));
  } catch (e) {
    next(e);
  }
});

router.get("/blog/:slug", validateQuery(blogListQuery), async (req, res, next) => {
  try {
    res.json(await blogService.getPublishedBySlug((req.query.store as string) || "serverembassy", req.params.slug as string));
  } catch (e) {
    next(e);
  }
});

router.get("/pages", async (req, res, next) => {
  try {
    res.json(await catalogService.listCmsPages(storeFrom(req), true));
  } catch (e) {
    next(e);
  }
});

router.get("/pages/:slug", async (req, res, next) => {
  try {
    res.json(await catalogService.getCmsPageBySlug(req.params.slug, storeFrom(req)));
  } catch (e) {
    next(e);
  }
});

const customerOrdersQuery = z.object({
  page: z.coerce.number().optional(),
  limit: z.coerce.number().optional(),
});

router.get(
  "/me/orders",
  requireAuth,
  requireCustomer,
  validateQuery(customerOrdersQuery),
  async (req, res, next) => {
    try {
      const q = req.query as z.infer<typeof customerOrdersQuery>;
      res.json(await orderService.listCustomerOrders(req.auth!.sub, { page: q.page, limit: q.limit }));
    } catch (e) {
      next(e);
    }
  },
);

router.get("/invite-leaderboard", async (_req, res, next) => {
  try {
    res.json(await authService.getInviteLeaderboard());
  } catch (e) {
    next(e);
  }
});

// Storefront page-view beacon for the admin analytics page (no personal data).
router.post(
  "/track",
  validateBody(
    z.object({
      url: z.string().url().max(1000),
      referrer: z.string().max(1000).optional(),
      sessionId: z.string().min(8).max(64),
    }),
  ),
  async (req, res) => {
    try {
      await analyticsService.recordPageView({
        ...req.body,
        store: (req.headers["x-store-type"] as string) || (req.headers["x-store-origin"] as string) || "serverembassy",
        userAgent: req.headers["user-agent"] as string,
      });
    } catch (err) {
      console.warn("track failed:", (err as Error).message);
    }
    res.status(204).send();
  },
);

export default router;
