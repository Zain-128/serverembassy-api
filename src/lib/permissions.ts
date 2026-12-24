import type { StaffRole } from "../models/index.js";

type Route = [method: string, path: RegExp];
type Permission = { key: string; group: string; label: string; hint?: string; implies?: string[]; routes: Route[] };

const VIEW_PRODUCTS: Route[] = [
  ["GET", /^\/products$/],
  ["GET", /^\/products\/[^/]+$/],
  ["GET", /^\/categories\/all$/],
  ["GET", /^\/brands$/],
  // Server Embassy markup, to show the selling price next to the cost.
  ["GET", /^\/pricing$/],
];
const UPLOAD: Route = ["POST", /^\/uploads$/];
const all = (base: string): Route[] =>
  (["GET", "POST", "PATCH", "DELETE"] as const).map((m) => [m, new RegExp(`^/${base}(/[^/]+)?$`)]);

/**
 * What a staff account can be allowed to do, and the admin endpoints each
 * permission opens. An endpoint listed nowhere here (store, email and staff
 * settings...) is for admins only, so a new endpoint is closed until it is added.
 */
export const PERMISSIONS: Permission[] = [
  { key: "products.view", group: "Products", label: "See products", routes: VIEW_PRODUCTS },
  {
    key: "products.edit", group: "Products", label: "Add and edit products", hint: "Includes prices, stock, images and bulk edit", implies: ["products.view"],
    routes: [["POST", /^\/products$/], ["PATCH", /^\/products\/[^/]+$/], ["POST", /^\/products\/bulk-update$/], UPLOAD],
  },
  { key: "products.import", group: "Products", label: "Upload products from CSV", hint: "Can add new products and change existing ones", implies: ["products.view"], routes: [["POST", /^\/products\/import(\/check)?$/]] },
  { key: "products.export", group: "Products", label: "Export products to CSV", hint: "Can download the whole catalog", implies: ["products.view"], routes: [["POST", /^\/products\/export$/]] },
  { key: "products.delete", group: "Products", label: "Delete products", implies: ["products.view"], routes: [["DELETE", /^\/products\/[^/]+$/], ["POST", /^\/products\/bulk-delete$/]] },
  { key: "categories", group: "Products", label: "Manage categories and their price %", hint: "Card fee and profit added to the cost", routes: [...all("categories"), ["GET", /^\/pricing$/], ["PUT", /^\/pricing$/]] },
  { key: "brands", group: "Products", label: "Manage brands", routes: all("brands") },

  { key: "dashboard", group: "Sales", label: "See the dashboard", hint: "Shows revenue and the latest orders and requests", routes: [["GET", /^\/dashboard$/], ["GET", /^\/orders$/], ["GET", /^\/quotes$/]] },
  { key: "analytics", group: "Sales", label: "See analytics", routes: [["GET", /^\/analytics$/]] },
  { key: "orders.view", group: "Sales", label: "See orders", routes: [["GET", /^\/orders(\/[^/]+)?$/]] },
  {
    key: "orders.edit", group: "Sales", label: "Update orders", hint: "Change status, add tracking, send review links", implies: ["orders.view"],
    routes: [["PATCH", /^\/orders\/[^/]+\/status$/], ["POST", /^\/orders\/[^/]+\/(shipments|review-request)$/]],
  },
  {
    key: "orders.payments", group: "Sales", label: "Card payments", hint: "Check, capture, void and refund card payments", implies: ["orders.view"],
    routes: [["POST", /^\/orders\/[^/]+\/payment\/(refresh|capture|void|refund)$/]],
  },
  { key: "quotes", group: "Sales", label: "RFQ, RMA & B2B requests", routes: [["GET", /^\/quotes$/], ["PATCH", /^\/quotes\/[^/]+\/status$/]] },
  {
    key: "documents", group: "Sales", label: "Estimates & invoices", hint: "Create, edit, send and mark as paid",
    routes: [
      ["GET", /^\/documents(\/.*)?$/], ["POST", /^\/documents$/], ["PATCH", /^\/documents\/[^/]+$/],
      ["POST", /^\/documents\/[^/]+\/(convert|send|payment-link|refresh-payment|mark-paid)$/],
      // Catalog items are picked while writing an estimate.
      ...VIEW_PRODUCTS,
    ],
  },
  {
    key: "documents.manage", group: "Sales", label: "Delete invoices and change invoice settings", implies: ["documents"],
    routes: [["DELETE", /^\/documents\/[^/]+$/], ["PUT", /^\/documents\/settings$/], ["POST", /^\/documents\/[^/]+\/mark-unpaid$/]],
  },
  { key: "customers", group: "Sales", label: "B2B clients", routes: [["GET", /^\/customers$/], ["PATCH", /^\/customers\/[^/]+\/tax-exempt$/]] },
  { key: "coupons", group: "Sales", label: "Discounts & promos", routes: all("coupons") },

  { key: "blog", group: "Website", label: "Blog articles", routes: [...all("blog"), UPLOAD] },
  {
    key: "seo", group: "Website", label: "SEO & meta titles", hint: "Products, categories and pages",
    routes: [["GET", /^\/seo\/pages$/], ["PATCH", /^\/seo\/pages$/], ["PATCH", /^\/seo\/(categories|products)\/[^/]+$/], ...VIEW_PRODUCTS],
  },
  { key: "banners", group: "Website", label: "Homepage banners", routes: [...all("banners"), ["GET", /^\/categories\/all$/]] },
  { key: "pages", group: "Website", label: "CMS pages", routes: all("pages") },
  { key: "reviews", group: "Website", label: "Product reviews", routes: all("reviews") },
  { key: "messages", group: "Website", label: "Contact inquiries", routes: [["GET", /^\/messages$/], ["PATCH", /^\/messages\/[^/]+$/]] },
];

const BY_KEY = new Map(PERMISSIONS.map((p) => [p.key, p]));
export const PERMISSION_KEYS = PERMISSIONS.map((p) => p.key);

/** Admins can open everything and manage staff accounts. */
export const isFullAdmin = (role: string | null | undefined) => role === "super_admin" || role === "admin";

const PRODUCTS = ["products.view", "products.edit", "products.import", "products.export", "products.delete"];
const SALES = ["quotes", "messages", "customers", "documents"];
/** Permissions of accounts from before they were chosen one by one. */
const ROLE_DEFAULTS: Partial<Record<StaffRole, string[]>> = {
  uploader: PRODUCTS,
  editor: [...PRODUCTS.filter((p) => p !== "products.export"), "blog", "seo"],
  sales: SALES,
  catalog: [...PRODUCTS, "categories", "brands", "coupons", "seo"],
  finance: ["analytics", "orders.view", "orders.edit", "orders.payments", "documents", "documents.manage"],
  content: ["banners", "pages", "blog", "seo", "reviews"],
};

/** Known keys only, with everything they need ("edit" needs "see"). */
export function normalizePermissions(keys: readonly string[]): string[] {
  const wanted = new Set(keys.flatMap((k) => (BY_KEY.has(k) ? [k, ...(BY_KEY.get(k)!.implies ?? [])] : [])));
  return PERMISSION_KEYS.filter((k) => wanted.has(k));
}

export function permissionsOf(user: { role?: string | null; permissions?: string[] | null }): string[] {
  if (isFullAdmin(user.role)) return PERMISSION_KEYS;
  return normalizePermissions(user.permissions ?? ROLE_DEFAULTS[user.role as StaffRole] ?? []);
}

export function allowsRoute(permissions: readonly string[], method: string, path: string): boolean {
  const clean = path.length > 1 ? path.replace(/\/$/, "") : path;
  return permissions.some((k) => BY_KEY.get(k)?.routes.some(([m, re]) => m === method && re.test(clean)));
}
