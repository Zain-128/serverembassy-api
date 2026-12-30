import { Schema, model, type InferSchemaType, Types } from "mongoose";
import { productsChanged } from "../lib/catalog-events.js";

export const STAFF_ROLES = [
  "super_admin",
  "admin",
  "catalog",
  "sales",
  "finance",
  "content",
  // Products only: bulk upload, list, add, edit, delete.
  "uploader",
  // Products like "uploader", plus the blog and the SEO page (meta titles of categories and pages).
  "editor",
  // Opens only what is listed in the account's own `permissions`.
  "staff",
] as const;
export type StaffRole = (typeof STAFF_ROLES)[number];

export const PRODUCT_CONDITIONS = ["new", "certified_refurbished", "used"] as const;
export type ProductCondition = (typeof PRODUCT_CONDITIONS)[number];

export const PUBLISH_STATUSES = ["draft", "published", "archived"] as const;
export type PublishStatus = (typeof PUBLISH_STATUSES)[number];

export const ORDER_STATUSES = [
  // Fulfilment flow, in order.
  "payment_pending",
  "payment_received",
  "processing",
  "dispatched",
  "shipped",
  "completed",
  // Terminal / exception states.
  "cancelled",
  "refunded",
  // Legacy values still used by older orders and other stores.
  "pending",
  "delivered",
] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const QUOTE_STATUSES = ["new", "contacted", "quoted", "won", "lost"] as const;
export type QuoteStatus = (typeof QUOTE_STATUSES)[number];

export const TAX_EXEMPT_STATUSES = ["none", "pending", "approved", "rejected"] as const;
export type TaxExemptStatus = (typeof TAX_EXEMPT_STATUSES)[number];

export const COUPON_TYPES = ["percent", "fixed"] as const;
export type CouponType = (typeof COUPON_TYPES)[number];

const staffUserSchema = new Schema(
  {
    email: { type: String, required: true, unique: true, lowercase: true, index: true },
    passwordHash: { type: String, required: true },
    fullName: { type: String, default: "" },
    role: { type: String, enum: STAFF_ROLES, default: "catalog" },
    active: { type: Boolean, default: true },
    /** The one store whose admin and records this account opens; unset = serverembassy. */
    store: { type: String, enum: ["serverembassy", "powerline", "luckygirl"] },
    /** Keys from lib/permissions; unset = the role's defaults. Admins need none. */
    permissions: { type: [String], default: undefined },
    /** Logins from before this moment stop working. */
    passwordChangedAt: Date,
    /** Set when staff sign everyone on this account out (e.g. its 2FA was reset). */
    sessionsRevokedAt: Date,
    /** Two-factor login (authenticator app). The secrets are encrypted (lib/totp). */
    twoFactor: {
      enabled: { type: Boolean, default: false },
      secret: String,
      /** Made at the first sign-in, kept until the first code proves the app has it. */
      pendingSecret: String,
      /** The last code's time step: a code works once. */
      lastStep: { type: Number, default: -1 },
      /** SHA-256 of the backup codes not used yet. */
      backupCodes: { type: [String], default: undefined },
      enabledAt: Date,
      failures: { type: Number, default: 0 },
      lockedUntil: Date,
    },
  },
  { timestamps: true },
);

const storeSettingsSchema = new Schema(
  {
    key: { type: String, default: "default", unique: true },
    storeName: { type: String, default: "Power Line Devices" },
    tagline: { type: String, default: "Certified Enterprise Server & IT Hardware Solutions" },
    phone: { type: String, default: "(321) 788-5899" },
    supportEmail: { type: String, default: "info@powerlinedevices.com" },
    address: { type: String, default: "1317 Edgewater Dr Suite #6089, Orlando, FL 32804" },
    hours: { type: String, default: "Mon – Fri: 09:00 AM – 06:00 PM EST" },
    freeShippingThreshold: { type: Number, default: 199 },
    freeShippingLabel: { type: String, default: "Free ground shipping on orders over $199" },
    taxRate: { type: Number, default: 0.07 },
    currency: { type: String, default: "USD" },
    /** Server Embassy only: card fee %, and profit % by cost (upTo null = everything above). */
    feePercent: Number,
    profitSlabs: { type: [{ _id: false, upTo: { type: Number, default: null }, percent: Number }], default: undefined },
  },
  { timestamps: true },
);

/** Stores, each with products, categories, brands, pages, coupons and banners of its own. */
export const PRODUCT_STORES = ["serverembassy", "powerline", "luckygirl"] as const;
const ownStore = { type: String, enum: PRODUCT_STORES, default: "powerline" } as const;

const brandSchema = new Schema(
  {
    store: ownStore,
    /** Id the record had while the stores shared one list. */
    sharedId: { type: Schema.Types.ObjectId },
    slug: { type: String, required: true },
    name: { type: String, required: true, index: true },
    logoUrl: String,
    featured: { type: Boolean, default: false, index: true },
    sortOrder: { type: Number, default: 0 },
  },
  { timestamps: true, collection: "storebrands" },
);
brandSchema.index({ store: 1, slug: 1 }, { unique: true });

const categorySchema = new Schema(
  {
    store: ownStore,
    /** Id the record had while the stores shared one list. */
    sharedId: { type: Schema.Types.ObjectId },
    parentId: { type: Schema.Types.ObjectId, ref: "Category", default: null, index: true },
    slug: { type: String, required: true },
    name: { type: String, required: true },
    description: { type: String, default: "" },
    /** <title> and meta description of the category page; empty = made from the name. */
    metaTitle: { type: String, default: "" },
    metaDescription: { type: String, default: "" },
    /** Server Embassy markup %; unset = the parent category's, then the store's fee and profit slabs. */
    seFeePercent: { type: Number, default: undefined },
    seProfitPercent: { type: Number, default: undefined },
    bannerTitle: String,
    bannerSubtitle: String,
    bannerImageUrl: String,
    icon: { type: String, default: "network" },
    showOnHomepage: { type: Boolean, default: false, index: true },
    sortOrder: { type: Number, default: 0 },
  },
  { timestamps: true, collection: "storecategories" },
);
categorySchema.index({ store: 1, slug: 1 }, { unique: true });

const productImageSchema = new Schema(
  {
    url: { type: String, required: true },
    /** Where the picture was copied from, when it came from another site. */
    sourceUrl: String,
    /** Last failed attempt to copy it to this server; it is retried a week later. */
    mirrorFailedAt: Date,
    altText: String,
    sortOrder: { type: Number, default: 0 },
    isPrimary: { type: Boolean, default: false },
  },
  { _id: true },
);

const productSchema = new Schema(
  {
    sku: { type: String, required: true },
    /** Short numeric product ID (1, 2, 3 …), the "id" column of exports and the Google feed. */
    productNo: { type: Number, default: null },
    slug: { type: String, required: true },
    title: { type: String, required: true, index: true },
    brandId: { type: Schema.Types.ObjectId, ref: "Brand", required: true, index: true },
    categoryId: { type: Schema.Types.ObjectId, ref: "Category", required: true, index: true },
    description: { type: String, default: "" },
    /** Long product description (the full write-up shown on the product page). */
    detailDescription: { type: String, default: "" },
    /** <title> and meta description; the storefronts add the site name to the title. */
    metaTitle: { type: String, default: "" },
    metaDescription: { type: String, default: "" },
    /** Meta title and description written for Server Embassy alone; empty = generated (lib/product-seo). */
    seMetaTitle: { type: String, default: "" },
    seMetaDescription: { type: String, default: "" },
    /** Title and description sent to Google Merchant Center; empty = the website's own. */
    gmcTitle: { type: String, default: "" },
    gmcDescription: { type: String, default: "" },
    features: { type: [String], default: [] },
    specs: { type: [{ label: String, value: String }], default: [] },
    condition: { type: String, enum: PRODUCT_CONDITIONS, default: "new" },
    warranty: { type: String, default: "30 Days" },
    /** Cost: what we pay, and what Power Line shows. */
    price: { type: Number, required: true, min: 0, index: true },
    compareAtPrice: { type: Number, min: 0 },
    /** Server Embassy prices: cost + the category's card fee and profit (services/se-pricing). */
    sePrice: { type: Number, min: 0, index: true },
    seCompareAtPrice: { type: Number, min: 0, default: null },
    /** Server Embassy sells at `price` itself: no card fee, no slab profit (set by a sheet uploaded with "price as it is"). */
    seNoMarkup: { type: Boolean, default: false },
    stock: { type: Number, default: 0, min: 0 },
    weightLbs: { type: Number, default: 1, min: 0 },
    rating: { type: Number, default: 0, min: 0, max: 5 },
    reviewCount: { type: Number, default: 0, min: 0 },
    featured: { type: Boolean, default: false, index: true },
    isDeal: { type: Boolean, default: false, index: true },
    dealEndsAt: Date,
    status: { type: String, enum: PUBLISH_STATUSES, default: "draft", index: true },
    images: { type: [productImageSchema], default: [] },
    options: {
      type: [
        {
          name: String,
          position: Number,
          values: [String],
        },
      ],
      default: [],
    },
    link: { type: String, default: "" },
    gtin: { type: String, default: "", index: true },
    mpn: { type: String, default: "", index: true },
    googleProductCategory: { type: String, default: "" },
    /** Listed in the daily Google Merchant Center feed (feeds/google-merchant.csv). */
    gmc: { type: Boolean, default: false, index: true },
    customLabel0: { type: String, default: "" },
    shipping: { type: String, default: "" },
    tax: { type: String, default: "" },
    /** The store this product belongs to. Each store has products of its own, so the same part is one record per store. */
    store: { type: String, enum: PRODUCT_STORES, default: "powerline" },
    type: { type: String, default: "powerline" },
    /** Id the product had while the stores shared one catalog; old carts, wishlists and orders still name it. */
    sharedId: { type: Schema.Types.ObjectId },
  },
  { timestamps: true, collection: "storeproducts" },
);

productSchema.index({ store: 1, sku: 1 }, { unique: true });
productSchema.index({ store: 1, slug: 1 }, { unique: true });
productSchema.index({ store: 1, _id: 1 });
productSchema.index({ store: 1, gmc: 1 });
productSchema.index({ store: 1, price: 1, _id: -1 });
productSchema.index({ store: 1, sePrice: 1, _id: -1 });
productSchema.index({ sharedId: 1 }, { sparse: true });
productSchema.index({ title: "text", sku: "text", description: "text" });
productSchema.index({ status: 1, featured: 1, createdAt: -1 });
productSchema.index({ store: 1, productNo: 1 }, { unique: true, partialFilterExpression: { productNo: { $type: "number" } } });
/** Server Embassy's product numbers have four to six digits; new ones get six (100001 and up). */
export const SE_PRODUCT_NO_FLOOR = 100000;
const SE_PRODUCT_NO_MAX = 999999;
/** Every new product gets the next short number: Server Embassy's from its own counter, the others' from "productNo". */
// Any product write: the API rebuilds the Google feed shortly after (services/feed.service).
for (const op of ["save", "insertMany", "updateOne", "updateMany", "findOneAndUpdate", "findOneAndDelete", "deleteOne", "deleteMany", "bulkWrite"] as const) {
  productSchema.post(op as "save", () => productsChanged());
}

productSchema.pre("save", async function () {
  if (!this.isNew || typeof this.productNo === "number") return;
  const Counter = model("Counter");
  const se = this.store === "serverembassy";
  const key = se ? "productNo_serverembassy" : "productNo";
  if (se) await Counter.updateOne({ _id: key }, { $max: { seq: SE_PRODUCT_NO_FLOOR } }, { upsert: true });
  const counter = await Counter.findOneAndUpdate({ _id: key }, { $inc: { seq: 1 } }, { new: true, upsert: true });
  const next = (counter as unknown as { seq: number }).seq;
  if (se && next > SE_PRODUCT_NO_MAX) throw new Error("Server Embassy has used every six-digit product number");
  this.productNo = next;
});
// Case-insensitive MPN lookups (bulk import, duplicate checks).
productSchema.index({ store: 1, mpn: 1 }, { name: "store_mpn_ci", collation: { locale: "en", strength: 2 } });

const bannerSchema = new Schema(
  {
    store: { type: String, enum: PRODUCT_STORES, default: "powerline", index: true },
    title: { type: String, required: true },
    subtitle: { type: String, default: "" },
    ctaLabel: { type: String, default: "Shop Now" },
    href: { type: String, required: true },
    imageUrl: String,
    size: { type: String, enum: ["hero", "half", "third"], default: "half" },
    sortOrder: { type: Number, default: 0 },
    active: { type: Boolean, default: true, index: true },
    startsAt: Date,
    endsAt: Date,
  },
  { timestamps: true, collection: "storebanners" },
);

const blogFaqSchema = new Schema(
  { question: { type: String, required: true }, answer: { type: String, required: true } },
  { _id: false },
);

/** Blog article, written in the admin panel. `body` is Markdown. */
const blogPostSchema = new Schema(
  {
    slug: { type: String, required: true },
    store: { type: String, default: "serverembassy", index: true },
    title: { type: String, required: true },
    /** <title> tag; the storefront appends the site name. */
    metaTitle: { type: String, default: "" },
    /** Meta description. */
    description: { type: String, default: "" },
    excerpt: { type: String, default: "" },
    topic: { type: String, default: "" },
    coverImage: { type: String, default: "" },
    author: { type: String, default: "Server Embassy Team" },
    body: { type: String, default: "" },
    faqs: { type: [blogFaqSchema], default: [] },
    published: { type: Boolean, default: false, index: true },
    publishedAt: { type: Date },
  },
  { timestamps: true },
);
blogPostSchema.index({ store: 1, slug: 1 }, { unique: true });

const cmsPageSchema = new Schema(
  {
    store: ownStore,
    slug: { type: String, required: true },
    title: { type: String, required: true },
    body: { type: String, default: "" },
    published: { type: Boolean, default: true },
  },
  { timestamps: true, collection: "storepages" },
);
cmsPageSchema.index({ store: 1, slug: 1 }, { unique: true });

const orderItemSchema = new Schema(
  {
    productId: { type: Schema.Types.ObjectId, ref: "Product" },
    sku: { type: String, default: "" },
    title: { type: String, required: true },
    qty: { type: Number, required: true, min: 1 },
    unitPrice: { type: Number, required: true },
    lineTotal: { type: Number, required: true },
    weightLbs: { type: Number, default: 0 },
    image: { type: String, default: "" },
    selectedOption: { type: String, default: "" },
  },
  { _id: true },
);

const shipmentSchema = new Schema(
  {
    carrier: { type: String, required: true },
    /** Carrier service level, e.g. "Priority Overnight". */
    service: { type: String, default: "" },
    trackingNumber: { type: String, required: true },
    trackingUrl: { type: String, default: "" },
    shippedAt: { type: Date, default: Date.now },
  },
  { _id: true },
);

const orderSchema = new Schema(
  {
    orderNumber: { type: String, required: true, unique: true, index: true },
    customerId: { type: Schema.Types.ObjectId, ref: "Customer" },
    email: { type: String, required: true, index: true },
    status: { type: String, enum: ORDER_STATUSES, default: "pending", index: true },
    paymentStatus: {
      type: String,
      // authorized: held on the card, not captured; voided: the hold was released.
      enum: ["pending", "authorized", "paid", "failed", "refunded", "voided"],
      default: "pending",
    },
    paymentMethod: {
      type: String,
      enum: ["stripe", "cod", "card", "paypal", "wire", "ach", "purchase_order", "net_terms"],
    },
    paymentIntentId: { type: String, default: "" },
    /** "stripe" | "square" | "" — which processor paymentIntentId belongs to. */
    paymentProvider: { type: String, default: "" },
    subtotal: { type: Number, default: 0 },
    discount: { type: Number, default: 0 },
    shippingCost: { type: Number, default: 0 },
    tax: { type: Number, default: 0 },
    total: { type: Number, default: 0 },
    couponCode: String,
    shippingMethodCode: String,
    shippingMethodName: String,
    billingAddress: { type: Schema.Types.Mixed, default: {} },
    shippingAddress: { type: Schema.Types.Mixed, default: {} },
    notes: String,
    store: { type: String, default: "powerline", index: true },
    type: { type: String, default: "powerline", index: true },
    tiktokUsername: { type: String, default: "" },
    channel: { type: String, default: "web" },
    items: { type: [orderItemSchema], default: [] },
    shipments: { type: [shipmentSchema], default: [] },
    /** Card checks and actions from Square (Server Embassy holds card payments until staff capture them). */
    payment: {
      squareStatus: String,
      amountCents: Number,
      refundedCents: Number,
      cardBrand: String,
      last4: String,
      cardType: String,
      prepaidType: String,
      bin: String,
      avsStatus: String,
      cvvStatus: String,
      riskLevel: String,
      receiptUrl: String,
      holdUntil: Date,
      checkedAt: Date,
      capturedAt: Date,
      capturedBy: String,
      voidedAt: Date,
      voidedBy: String,
      refunds: {
        type: [new Schema({ refundId: String, amountCents: Number, status: String, reason: String, by: String, at: { type: Date, default: Date.now } }, { _id: false })],
        default: undefined,
      },
    },
    statusHistory: {
      type: [
        new Schema(
          {
            status: { type: String, required: true },
            at: { type: Date, default: Date.now },
            /** Staff email, "system" or "square-webhook". */
            by: { type: String, default: "" },
            note: { type: String, default: "" },
            customerNotified: { type: Boolean, default: false },
          },
          { _id: false },
        ),
      ],
      default: [],
    },
    placedAt: { type: Date, default: Date.now, index: true },
    /** When the buyer was emailed their product review link (once per order). */
    reviewRequestedAt: { type: Date, default: null },
  },
  { timestamps: true },
);

// One payment pays for one order, also when two requests arrive together.
orderSchema.index({ paymentIntentId: 1 }, { unique: true, partialFilterExpression: { paymentIntentId: { $gt: "" } } });

const customerSchema = new Schema(
  {
    email: { type: String, required: true, unique: true, lowercase: true },
    passwordHash: String,
    fullName: { type: String, default: "" },
    company: String,
    phone: String,
    taxExempt: { type: String, enum: TAX_EXEMPT_STATUSES, default: "none" },
    taxExemptDocumentUrl: String,
    netTermsEnabled: { type: Boolean, default: false },
    store: { type: String, default: "powerline", index: true },
    type: { type: String, default: "powerline", index: true },
  },
  { timestamps: true },
);

const quoteSchema = new Schema(
  {
    name: { type: String, required: true },
    email: { type: String, required: true, index: true },
    phone: String,
    company: String,
    partNumber: String,
    quantity: Number,
    targetPrice: Number,
    message: String,
    status: { type: String, enum: QUOTE_STATUSES, default: "new", index: true },
    /** What the form was: a request for quotation, a return (RMA) or a B2B / procurement inquiry. */
    kind: { type: String, enum: ["rfq", "rma", "b2b"], default: "rfq", index: true },
    assignedTo: { type: Schema.Types.ObjectId, ref: "StaffUser" },
    /** When the team was alerted by email and which mailboxes accepted it (empty: the alert failed). */
    alertAt: Date,
    alertSentTo: { type: [String], default: undefined },
    store: { type: String, default: "powerline", index: true },
    type: { type: String, default: "powerline", index: true },
  },
  { timestamps: true },
);

const newsletterSchema = new Schema(
  {
    email: { type: String, required: true, unique: true, lowercase: true },
    store: { type: String, default: "powerline", index: true },
    type: { type: String, default: "powerline", index: true },
    subscribedAt: { type: Date, default: Date.now },
    unsubscribedAt: Date,
  },
  { timestamps: false },
);

const contactMessageSchema = new Schema(
  {
    name: { type: String, required: true },
    email: { type: String, required: true },
    subject: { type: String, default: "" },
    message: { type: String, required: true },
    read: { type: Boolean, default: false, index: true },
    store: { type: String, default: "powerline", index: true },
    type: { type: String, default: "powerline", index: true },
  },
  { timestamps: true },
);

const couponSchema = new Schema(
  {
    store: { type: String, enum: PRODUCT_STORES, default: "powerline" },
    code: { type: String, required: true, uppercase: true, trim: true },
    type: { type: String, enum: COUPON_TYPES, default: "percent", required: true },
    value: { type: Number, required: true, min: 0 },
    minSubtotal: { type: Number, default: 0, min: 0 },
    maxDiscount: { type: Number, min: 0 },
    expiresAt: Date,
    usageLimit: { type: Number, min: 0 },
    usedCount: { type: Number, default: 0, min: 0 },
    active: { type: Boolean, default: true, index: true },
  },
  { timestamps: true, collection: "storecoupons" },
);
couponSchema.index({ store: 1, code: 1 }, { unique: true });

const counterSchema = new Schema({
  _id: { type: String, required: true },
  seq: { type: Number, default: 0 },
});

/** One staff sign-in (a browser): listed in Users & Permissions, where admins can sign it out. */
const staffSessionSchema = new Schema(
  {
    staffId: { type: Schema.Types.ObjectId, ref: "StaffUser", required: true, index: true },
    store: { type: String },
    ip: { type: String, default: "" },
    userAgent: { type: String, default: "" },
    lastSeenAt: { type: Date, default: Date.now },
    expiresAt: { type: Date, required: true },
    revokedAt: Date,
    /** Who signed it out: the account itself (sign out), or another admin's email. */
    revokedBy: String,
  },
  { timestamps: true },
);
// Kept a month after the login runs out, then removed.
staffSessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 30 * 24 * 3600 });

const inviteSchema = new Schema(
  {
    inviterId: { type: Schema.Types.ObjectId, ref: "Customer", required: true, index: true },
    email: { type: String, required: true, lowercase: true },
    status: { type: String, enum: ["pending", "accepted", "expired"], default: "pending", index: true },
  },
  { timestamps: true },
);

export type StaffUserDoc = InferSchemaType<typeof staffUserSchema>;
export type ProductDoc = InferSchemaType<typeof productSchema> & { _id: Types.ObjectId };

/** One storefront page view, for the admin analytics page. No personal data; kept 400 days. */
const pageViewSchema = new Schema(
  {
    store: { type: String, required: true, index: true },
    path: { type: String, required: true },
    /** "home" | "category" | "product" | "cart" | "checkout" | "order_placed" | "other" */
    kind: { type: String, default: "other" },
    /** Random per-tab id from the browser (sessionStorage), not tied to a person. */
    sessionId: { type: String, required: true },
    referrerHost: { type: String, default: "" },
    source: { type: String, default: "direct" },
    utmSource: { type: String, default: "" },
    utmCampaign: { type: String, default: "" },
    device: { type: String, default: "desktop" },
    at: { type: Date, default: Date.now },
  },
  { versionKey: false },
);
pageViewSchema.index({ store: 1, at: -1 });
pageViewSchema.index({ at: 1 }, { expireAfterSeconds: 400 * 24 * 3600 });

export const PageView = model("PageView", pageViewSchema);
export const StaffUser = model("StaffUser", staffUserSchema);
export const StaffSession = model("StaffSession", staffSessionSchema);
export const StoreSettings = model("StoreSettings", storeSettingsSchema);
export const Brand = model("Brand", brandSchema);
export const Category = model("Category", categorySchema);
// Catalog pages: newest first, deep pages included.
productSchema.index({ store: 1, createdAt: -1, _id: -1 });
productSchema.index({ store: 1, categoryId: 1, createdAt: -1, _id: -1 });
export const Product = model("Product", productSchema);
export const Banner = model("Banner", bannerSchema);
export const CmsPage = model("CmsPage", cmsPageSchema);
export const BlogPost = model("BlogPost", blogPostSchema);
export const Order = model("Order", orderSchema);
export const Customer = model("Customer", customerSchema);
export const Quote = model("Quote", quoteSchema);
export const NewsletterSubscriber = model("NewsletterSubscriber", newsletterSchema);
export const ContactMessage = model("ContactMessage", contactMessageSchema);
export const Coupon = model("Coupon", couponSchema);
export const Invite = model("Invite", inviteSchema);
export const Counter = model("Counter", counterSchema);

/** Estimates, invoices and purchase orders made in the admin (Server Embassy). */
export const DOCUMENT_TYPES = ["estimate", "invoice", "purchase_order"] as const;
export type DocumentType = (typeof DOCUMENT_TYPES)[number];
export const DOCUMENT_STATUSES = ["draft", "sent", "accepted", "declined", "paid", "void"] as const;
export type DocumentStatus = (typeof DOCUMENT_STATUSES)[number];
export const DOCUMENT_PAYMENT_METHODS = ["square", "wire", "ach", "check", "cash", "other"] as const;

const documentPartySchema = new Schema(
  {
    name: { type: String, default: "" },
    company: { type: String, default: "" },
    /** Street, city, state, ZIP, country: one per line. */
    address: { type: String, default: "" },
    phone: { type: String, default: "" },
    email: { type: String, default: "" },
  },
  { _id: false },
);

const documentItemSchema = new Schema(
  {
    sku: { type: String, default: "" },
    description: { type: String, default: "" },
    /** Extra lines under the item, e.g. "Condition: Factory Sealed / New". */
    details: { type: String, default: "" },
    qty: { type: Number, default: 1 },
    rate: { type: Number, default: 0 },
    /** Tax amount for the line, in dollars. */
    tax: { type: Number, default: 0 },
  },
  { _id: false },
);

const salesDocumentSchema = new Schema(
  {
    store: { type: String, default: "serverembassy", index: true },
    type: { type: String, enum: DOCUMENT_TYPES, required: true, index: true },
    number: { type: String, required: true, unique: true },
    date: { type: Date, default: Date.now },
    /** Estimates: valid until. Invoices: due date. */
    dueDate: { type: Date, default: null },
    status: { type: String, enum: DOCUMENT_STATUSES, default: "draft", index: true },
    /** Customer (estimate, invoice) or vendor (purchase order). */
    party: { type: documentPartySchema, default: () => ({}) },
    shipTo: { type: documentPartySchema, default: () => ({}) },
    items: { type: [documentItemSchema], default: [] },
    shipping: { type: Number, default: 0 },
    /** Card processing fee in percent, added as its own line (0 = none). */
    ccFeePercent: { type: Number, default: 0 },
    notes: { type: String, default: "" },
    subtotal: { type: Number, default: 0 },
    taxTotal: { type: Number, default: 0 },
    ccFee: { type: Number, default: 0 },
    total: { type: Number, default: 0 },
    /** Secret part of the customer's link (serverembassy.com/documents/<token>). */
    publicToken: { type: String, required: true, unique: true },
    payment: {
      squarePaymentLinkId: { type: String, default: "" },
      squareOrderId: { type: String, default: "", index: true },
      url: { type: String, default: "" },
      amount: { type: Number, default: 0 },
      paidAt: { type: Date, default: null },
      paidAmount: { type: Number, default: 0 },
      method: { type: String, default: "" },
      reference: { type: String, default: "" },
    },
    sourceId: { type: Schema.Types.ObjectId, ref: "SalesDocument", default: null },
    convertedToId: { type: Schema.Types.ObjectId, ref: "SalesDocument", default: null },
    sentAt: { type: Date, default: null },
    viewedAt: { type: Date, default: null },
    createdBy: { type: String, default: "" },
  },
  { timestamps: true },
);
salesDocumentSchema.index({ store: 1, type: 1, createdAt: -1 });

/** Defaults the document builder uses, per store. */
const documentSettingsSchema = new Schema(
  {
    store: { type: String, required: true, unique: true },
    /** Shown on invoices for wire / ACH payment. */
    bankDetails: { type: String, default: "" },
    ccFeePercent: { type: Number, default: 3.92 },
    footer: { type: String, default: "Powering IT Infrastructure With Precision and Trust" },
    /** Default extra lines for a new estimate or invoice item. */
    itemDetails: { type: String, default: "" },
    /** Days an estimate stays valid / an invoice is due. */
    estimateValidDays: { type: Number, default: 2 },
    invoiceDueDays: { type: Number, default: 7 },
  },
  { timestamps: true },
);

export const SalesDocument = model("SalesDocument", salesDocumentSchema);
export const DocumentSettings = model("DocumentSettings", documentSettingsSchema);
export type SalesDocumentDoc = InferSchemaType<typeof salesDocumentSchema> & { _id: Types.ObjectId };

/** A mailbox the store sends from (e.g. rfq@serverembassy.com). The password is stored encrypted. */
const mailAccountSchema = new Schema(
  {
    store: { type: String, default: "serverembassy", index: true },
    email: { type: String, required: true, lowercase: true, trim: true },
    fromName: { type: String, default: "Server Embassy" },
    /** SMTP login; usually the same as the email. */
    username: { type: String, default: "" },
    /** AES-256-GCM, see lib/secretBox. Empty = send through the main SMTP login. */
    passwordEnc: { type: String, default: "" },
    host: { type: String, default: "" },
    port: { type: Number, default: 465 },
    secure: { type: Boolean, default: true },
    lastTestAt: { type: Date, default: null },
    lastTestOk: { type: Boolean, default: null },
    lastError: { type: String, default: "" },
  },
  { timestamps: true },
);
mailAccountSchema.index({ store: 1, email: 1 }, { unique: true });

/** Admin-editable settings for one kind of email (order confirmation, RFQ received, ...). */
const mailEventSchema = new Schema(
  {
    store: { type: String, default: "serverembassy", index: true },
    key: { type: String, required: true },
    enabled: { type: Boolean, default: true },
    /** The mailbox (MailAccount email) it is sent from. */
    fromEmail: { type: String, default: "" },
    /** Team alerts: who receives them. */
    to: { type: [String], default: [] },
    cc: { type: [String], default: [] },
    /** Hidden copies: the customer doesn't see these addresses. */
    bcc: { type: [String], default: [] },
    replyTo: { type: String, default: "" },
    subject: { type: String, default: "" },
    heading: { type: String, default: "" },
    body: { type: String, default: "" },
    button: { type: String, default: "" },
  },
  { timestamps: true },
);
mailEventSchema.index({ store: 1, key: 1 }, { unique: true });

export const MailAccount = model("MailAccount", mailAccountSchema);
export const MailEvent = model("MailEvent", mailEventSchema);

export const REVIEW_STATUSES = ["pending", "approved", "rejected"] as const;
export type ReviewStatus = (typeof REVIEW_STATUSES)[number];

/** A buyer's review of one product on one completed order (services/review.service). */
const reviewSchema = new Schema(
  {
    store: { type: String, default: "serverembassy" },
    productId: { type: Schema.Types.ObjectId, ref: "Product", required: true },
    orderId: { type: Schema.Types.ObjectId, ref: "Order", required: true },
    orderNumber: { type: String, required: true },
    email: { type: String, required: true },
    /** Shown publicly, as the buyer typed it. */
    name: { type: String, required: true },
    rating: { type: Number, required: true, min: 1, max: 5 },
    title: { type: String, default: "" },
    body: { type: String, required: true },
    status: { type: String, enum: REVIEW_STATUSES, default: "pending" },
  },
  { timestamps: true },
);
reviewSchema.index({ orderId: 1, productId: 1 }, { unique: true });
reviewSchema.index({ store: 1, productId: 1, status: 1, createdAt: -1 });
reviewSchema.index({ store: 1, status: 1, createdAt: -1 });

export const Review = model("Review", reviewSchema);

/** Staff-written meta title and description of a fixed storefront page (home, about, policies...). */
const pageSeoSchema = new Schema(
  {
    store: { type: String, required: true },
    path: { type: String, required: true },
    metaTitle: { type: String, default: "" },
    metaDescription: { type: String, default: "" },
  },
  { timestamps: true },
);
pageSeoSchema.index({ store: 1, path: 1 }, { unique: true });

export const PageSeo = model("PageSeo", pageSeoSchema);
