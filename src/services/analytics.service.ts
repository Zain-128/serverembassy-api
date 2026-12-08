import { Order, PageView } from "../models/index.js";
import { normalizeStoreType } from "./order.service.js";

/** Business time zone: days in the charts are Florida calendar days. */
const TZ = "America/New_York";

const BOT_UA =
  /bot|crawl|spider|slurp|preview|headless|lighthouse|pagespeed|gtmetrix|pingdom|uptime|monitor|facebookexternalhit|curl|wget|python|axios|node-fetch/i;

function pageKind(path: string): string {
  if (path === "/" || path === "") return "home";
  if (path.startsWith("/product/")) return "product";
  if (path === "/shop" || path.startsWith("/shop/")) return "category";
  if (path.startsWith("/cart")) return "cart";
  if (path.startsWith("/checkout/order-placed")) return "order_placed";
  if (path.startsWith("/checkout")) return "checkout";
  return "other";
}

const SEARCH = /(^|\.)(google|bing|yahoo|duckduckgo|baidu|yandex|ecosia|brave)\./i;
const SOCIAL = /(^|\.)(facebook|fb|instagram|linkedin|lnkd|twitter|x|t|tiktok|youtube|reddit|pinterest)\.(com|co|in)$/i;

function classifySource(input: { referrerHost: string; ownHost: string; utmSource: string; gclid: boolean }) {
  if (input.gclid) return "Google Ads";
  if (input.utmSource) return `Campaign: ${input.utmSource.toLowerCase().slice(0, 40)}`;
  const host = input.referrerHost.replace(/^www\./, "");
  if (!host || host === input.ownHost.replace(/^www\./, "")) return "Direct";
  if (SEARCH.test(host)) return `Search: ${host.split(".").slice(-2, -1)[0] || host}`;
  if (SOCIAL.test(host)) return `Social: ${host}`;
  return `Referral: ${host}`;
}

function deviceOf(ua: string) {
  if (/ipad|tablet|(android(?!.*mobile))/i.test(ua)) return "tablet";
  if (/mobi|iphone|android/i.test(ua)) return "mobile";
  return "desktop";
}

function hostOf(url: string) {
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return "";
  }
}

/** Records one storefront page view. Silently ignores bots and malformed input. */
export async function recordPageView(input: {
  store?: string;
  url: string;
  referrer?: string;
  sessionId: string;
  userAgent?: string;
}) {
  const ua = input.userAgent || "";
  if (!ua || BOT_UA.test(ua)) return;
  let u: URL;
  try {
    u = new URL(input.url);
  } catch {
    return;
  }
  const path = u.pathname.slice(0, 300) || "/";
  const referrerHost = hostOf(input.referrer || "");
  const utmSource = (u.searchParams.get("utm_source") || "").slice(0, 60);
  await PageView.create({
    store: normalizeStoreType(input.store || "serverembassy"),
    path,
    kind: pageKind(path),
    sessionId: input.sessionId.slice(0, 64),
    referrerHost,
    source: classifySource({ referrerHost, ownHost: u.host, utmSource, gclid: u.searchParams.has("gclid") }),
    utmSource,
    utmCampaign: (u.searchParams.get("utm_campaign") || "").slice(0, 80),
    device: deviceOf(ua),
  });
}

/** Orders that count as sales: not cancelled/refunded and payment not failed. */
const SALE = { status: { $nin: ["cancelled", "refunded"] }, paymentStatus: { $ne: "failed" } };

function storeMatch(store: string) {
  const norm = normalizeStoreType(store);
  return { $or: [{ store: norm }, { type: norm }] };
}

async function periodTotals(store: string, from: Date, to: Date) {
  const [o] = await Order.aggregate([
    { $match: { ...storeMatch(store), placedAt: { $gte: from, $lt: to }, ...SALE } },
    {
      $group: {
        _id: null,
        orders: { $sum: 1 },
        revenue: { $sum: { $cond: [{ $in: ["$paymentStatus", ["paid", "authorized"]] }, "$total", 0] } },
        pendingRevenue: { $sum: { $cond: [{ $in: ["$paymentStatus", ["paid", "authorized"]] }, 0, "$total"] } },
        customers: { $addToSet: { $toLower: "$email" } },
      },
    },
  ]);
  const sessions = (
    await PageView.distinct("sessionId", { store: normalizeStoreType(store), at: { $gte: from, $lt: to } })
  ).length;
  const orders = o?.orders ?? 0;
  const revenue = o?.revenue ?? 0;
  return {
    revenue,
    pendingRevenue: o?.pendingRevenue ?? 0,
    orders,
    customers: o?.customers?.length ?? 0,
    aov: orders ? (revenue + (o?.pendingRevenue ?? 0)) / orders : 0,
    sessions,
    conversionRate: sessions ? orders / sessions : 0,
  };
}

export async function getAnalytics(store = "serverembassy", days = 30) {
  const to = new Date();
  const from = new Date(to.getTime() - days * 24 * 3600 * 1000);
  const prevFrom = new Date(from.getTime() - days * 24 * 3600 * 1000);
  const norm = normalizeStoreType(store);
  const orderRange = { ...storeMatch(store), placedAt: { $gte: from, $lt: to } };
  const viewRange = { store: norm, at: { $gte: from, $lt: to } };
  const day = (field: string) => ({ $dateToString: { format: "%Y-%m-%d", date: field, timezone: TZ } });

  const [
    current,
    previous,
    dailyOrders,
    dailyViews,
    statuses,
    payments,
    shipping,
    topProducts,
    states,
    pages,
    sources,
    devices,
    funnelKinds,
    pageViews,
  ] = await Promise.all([
    periodTotals(store, from, to),
    periodTotals(store, prevFrom, from),
    Order.aggregate([
      { $match: { ...orderRange, ...SALE } },
      {
        $group: {
          _id: day("$placedAt"),
          orders: { $sum: 1 },
          revenue: { $sum: { $cond: [{ $in: ["$paymentStatus", ["paid", "authorized"]] }, "$total", 0] } },
        },
      },
    ]),
    PageView.aggregate([
      { $match: viewRange },
      { $group: { _id: { d: day("$at"), s: "$sessionId" }, views: { $sum: 1 } } },
      { $group: { _id: "$_id.d", sessions: { $sum: 1 }, pageViews: { $sum: "$views" } } },
    ]),
    Order.aggregate([{ $match: orderRange }, { $group: { _id: "$status", count: { $sum: 1 } } }, { $sort: { count: -1 } }]),
    Order.aggregate([
      { $match: { ...orderRange, ...SALE } },
      { $group: { _id: "$paymentMethod", count: { $sum: 1 }, revenue: { $sum: "$total" } } },
      { $sort: { count: -1 } },
    ]),
    Order.aggregate([
      { $match: { ...orderRange, ...SALE } },
      { $group: { _id: { $ifNull: ["$shippingMethodName", "Unknown"] }, count: { $sum: 1 } } },
      { $sort: { count: -1 } },
      { $limit: 8 },
    ]),
    Order.aggregate([
      { $match: { ...orderRange, ...SALE } },
      { $unwind: "$items" },
      {
        $group: {
          _id: { $ifNull: ["$items.sku", "$items.title"] },
          title: { $first: "$items.title" },
          sku: { $first: "$items.sku" },
          productId: { $first: "$items.productId" },
          qty: { $sum: "$items.qty" },
          revenue: { $sum: "$items.lineTotal" },
          orders: { $sum: 1 },
        },
      },
      { $sort: { revenue: -1 } },
      { $limit: 10 },
    ]),
    Order.aggregate([
      { $match: { ...orderRange, ...SALE } },
      {
        $group: {
          _id: { $toUpper: { $ifNull: ["$shippingAddress.state", "—"] } },
          count: { $sum: 1 },
          revenue: { $sum: "$total" },
        },
      },
      { $sort: { revenue: -1 } },
      { $limit: 10 },
    ]),
    PageView.aggregate([
      { $match: viewRange },
      { $group: { _id: "$path", views: { $sum: 1 }, sessions: { $addToSet: "$sessionId" } } },
      { $project: { views: 1, sessions: { $size: "$sessions" } } },
      { $sort: { views: -1 } },
      { $limit: 12 },
    ]),
    PageView.aggregate([
      { $match: viewRange },
      { $sort: { at: 1 } },
      { $group: { _id: "$sessionId", source: { $first: "$source" } } },
      { $group: { _id: "$source", sessions: { $sum: 1 } } },
      { $sort: { sessions: -1 } },
      { $limit: 10 },
    ]),
    PageView.aggregate([
      { $match: viewRange },
      { $group: { _id: "$sessionId", device: { $first: "$device" } } },
      { $group: { _id: "$device", sessions: { $sum: 1 } } },
      { $sort: { sessions: -1 } },
    ]),
    PageView.aggregate([
      { $match: viewRange },
      { $group: { _id: "$kind", sessions: { $addToSet: "$sessionId" } } },
      { $project: { sessions: { $size: "$sessions" } } },
    ]),
    PageView.countDocuments(viewRange),
  ]);

  // One row per calendar day, including days with nothing.
  const byDay = new Map<string, { date: string; revenue: number; orders: number; sessions: number; pageViews: number }>();
  const fmt = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" });
  for (let t = from.getTime() + 24 * 3600 * 1000; t <= to.getTime() + 1000; t += 24 * 3600 * 1000) {
    const d = fmt.format(new Date(t));
    byDay.set(d, { date: d, revenue: 0, orders: 0, sessions: 0, pageViews: 0 });
  }
  for (const r of dailyOrders) {
    const row = byDay.get(r._id);
    if (row) Object.assign(row, { revenue: r.revenue, orders: r.orders });
  }
  for (const r of dailyViews) {
    const row = byDay.get(r._id);
    if (row) Object.assign(row, { sessions: r.sessions, pageViews: r.pageViews });
  }

  const kindSessions = Object.fromEntries(funnelKinds.map((k: { _id: string; sessions: number }) => [k._id, k.sessions]));

  return {
    range: { from, to, days },
    trackingSince: (await PageView.findOne({ store: norm }).sort({ at: 1 }).select({ at: 1 }).lean())?.at ?? null,
    kpis: { current: { ...current, pageViews }, previous },
    daily: [...byDay.values()],
    funnel: {
      sessions: current.sessions,
      productViews: kindSessions.product ?? 0,
      cart: kindSessions.cart ?? 0,
      checkout: kindSessions.checkout ?? 0,
      orders: current.orders,
    },
    statuses: statuses.map((s: { _id: string; count: number }) => ({ status: s._id, count: s.count })),
    paymentMethods: payments.map((p: { _id: string; count: number; revenue: number }) => ({
      method: p._id || "unknown",
      count: p.count,
      revenue: p.revenue,
    })),
    shippingMethods: shipping.map((s: { _id: string; count: number }) => ({ name: s._id, count: s.count })),
    topProducts: topProducts.map((p: { title: string; sku: string; productId: unknown; qty: number; revenue: number; orders: number }) => ({
      title: p.title,
      sku: p.sku,
      productId: p.productId ? String(p.productId) : null,
      qty: p.qty,
      revenue: p.revenue,
      orders: p.orders,
    })),
    states: states.map((s: { _id: string; count: number; revenue: number }) => ({ state: s._id, count: s.count, revenue: s.revenue })),
    topPages: pages.map((p: { _id: string; views: number; sessions: number }) => ({ path: p._id, views: p.views, sessions: p.sessions })),
    sources: sources.map((s: { _id: string; sessions: number }) => ({ source: s._id, sessions: s.sessions })),
    devices: devices.map((d: { _id: string; sessions: number }) => ({ device: d._id, sessions: d.sessions })),
  };
}

