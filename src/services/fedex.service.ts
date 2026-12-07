import { env } from "../config/env.js";
import type { StoreId } from "./stripe.service.js";

export interface ShippingAddressInput {
  streetAddress?: string;
  address?: string;
  city?: string;
  state?: string;
  postalCode?: string;
  zip?: string;
  country?: string;
  residential?: boolean;
}

export interface ShippingItemInput {
  sku?: string;
  title?: string;
  qty: number;
  weightLbs?: number;
}

export interface ShippingRateOption {
  code: string;
  carrier: string;
  serviceName: string;
  amount: number;
  originalAmount?: number;
  currency: string;
  estimatedDelivery?: string;
  transitDays?: string;
  isFree?: boolean;
  isFallback?: boolean;
}

export interface ShippingRatesResult {
  store: StoreId;
  configured: boolean;
  liveRates: boolean;
  fallbackUsed: boolean;
  message?: string;
  totalWeightLbs: number;
  freeShippingThreshold: number;
  freeShippingUnlocked: boolean;
  rates: ShippingRateOption[];
}

export interface FedExConfig {
  configured: boolean;
  clientId: string;
  clientSecret: string;
  accountNumber: string;
  environment: "production" | "sandbox";
  baseUrl: string;
  shipper: {
    street: string;
    city: string;
    state: string;
    postalCode: string;
    countryCode: string;
  };
}

const FEDEX_PRODUCTION_URL = "https://apis.fedex.com";
const FEDEX_SANDBOX_URL = "https://apis-sandbox.fedex.com";
const STANDARD_FALLBACK_RATE = 14.99;
const MAX_PARCEL_WEIGHT_LBS = 150;
/** Server Embassy: free ground shipping on US orders up to this cart weight. */
export const FREE_GROUND_MAX_LBS = 10;
const QUOTE_CACHE_TTL_MS = 15 * 60 * 1000;

const tokenCache = new Map<string, { token: string; expiresAt: number }>();
const quoteCache = new Map<string, { expiresAt: number; result: ShippingRatesResult }>();

const SERVICE_PRIORITY: Record<string, number> = {
  FREE_GROUND: 0,
  STANDARD_GROUND: 0,
  FEDEX_GROUND: 1,
  GROUND_HOME_DELIVERY: 2,
  FEDEX_EXPRESS_SAVER: 3,
  FEDEX_2_DAY: 4,
  FEDEX_2_DAY_AM: 5,
  STANDARD_OVERNIGHT: 6,
  PRIORITY_OVERNIGHT: 7,
  FIRST_OVERNIGHT: 8,
  INTERNATIONAL_ECONOMY: 9,
  INTERNATIONAL_PRIORITY: 10,
};

const FRIENDLY_SERVICE_NAMES: Record<string, string> = {
  FEDEX_GROUND: "FedEx Ground",
  GROUND_HOME_DELIVERY: "FedEx Home Delivery",
  FEDEX_EXPRESS_SAVER: "FedEx Express Saver",
  FEDEX_2_DAY: "FedEx 2Day",
  FEDEX_2_DAY_AM: "FedEx 2Day A.M.",
  STANDARD_OVERNIGHT: "FedEx Standard Overnight",
  PRIORITY_OVERNIGHT: "FedEx Priority Overnight",
  FIRST_OVERNIGHT: "FedEx First Overnight",
  INTERNATIONAL_ECONOMY: "FedEx International Economy",
  INTERNATIONAL_PRIORITY: "FedEx International Priority",
};

/**
 * Server Embassy (US) offers exactly these FedEx services, matching its
 * Merchant Center shipping settings. Without working FedEx credentials they
 * are priced as base + per-lb estimates; each can be overridden on the server
 * with SERVEREMBASSY_SHIP_<CODE>_BASE / SERVEREMBASSY_SHIP_<CODE>_PER_LB.
 */
const SE_EXPRESS_SERVICES: Array<{ code: string; name: string; transit: string; base: number; perLb: number }> = [
  { code: "FEDEX_EXPRESS_SAVER", name: "FedEx Express Saver", transit: "3 business days", base: 29.99, perLb: 1.5 },
  { code: "FEDEX_2_DAY", name: "FedEx 2Day", transit: "2 business days", base: 39.99, perLb: 2.5 },
  { code: "STANDARD_OVERNIGHT", name: "FedEx Standard Overnight", transit: "Next business day by end of day", base: 69.99, perLb: 4 },
  { code: "PRIORITY_OVERNIGHT", name: "FedEx Priority Overnight", transit: "Next business day by 10:30 AM", base: 84.99, perLb: 5 },
  { code: "FIRST_OVERNIGHT", name: "FedEx First Overnight", transit: "Next business day by 8:00 AM", base: 119.99, perLb: 6 },
];
const SE_LIVE_CODES = new Set([
  "FEDEX_GROUND",
  "GROUND_HOME_DELIVERY",
  ...SE_EXPRESS_SERVICES.map((s) => s.code),
]);

function seFallbackExpressRates(totalWeightLbs: number): ShippingRateOption[] {
  const lbs = Math.max(1, Math.ceil(totalWeightLbs));
  return SE_EXPRESS_SERVICES.map((svc) => {
    const base = Number(process.env[`SERVEREMBASSY_SHIP_${svc.code}_BASE`]) || svc.base;
    const perLb = Number(process.env[`SERVEREMBASSY_SHIP_${svc.code}_PER_LB`]) || svc.perLb;
    return {
      code: svc.code,
      carrier: "FedEx",
      serviceName: svc.name,
      amount: Number((base + perLb * (lbs - 1)).toFixed(2)),
      currency: "USD",
      transitDays: svc.transit,
      isFree: false,
      isFallback: true,
    };
  });
}

const STORE_FEDEX_DEFAULTS: Record<
  "serverembassy" | "powerline",
  {
    prefix: "SERVEREMBASSY_FEDEX" | "POWERLINE_FEDEX";
    shipper: { street: string; city: string; state: string; postalCode: string; countryCode: string };
  }
> = {
  serverembassy: {
    prefix: "SERVEREMBASSY_FEDEX",
    shipper: {
      street: "7901 4th St. N Ste 300",
      city: "St. Petersburg",
      state: "FL",
      postalCode: "33702",
      countryCode: "US",
    },
  },
  powerline: {
    prefix: "POWERLINE_FEDEX",
    shipper: {
      street: "1317 Edgewater Dr Suite #6089",
      city: "Orlando",
      state: "FL",
      postalCode: "32804",
      countryCode: "US",
    },
  },
};

function readStoreEnvVar(key: string): string {
  const val = process.env[key] ?? (env as Record<string, unknown>)[key];
  return typeof val === "string" ? val.trim().replace(/^["']|["']$/g, "") : "";
}

/**
 * Resolves store-specific FedEx API configuration cleanly without cross-store leakage.
 * Supports Server Embassy (`SERVEREMBASSY_FEDEX_*`) and Power Line (`POWERLINE_FEDEX_*`).
 */
export function getFedExConfig(storeId: StoreId): FedExConfig {
  if (storeId !== "serverembassy" && storeId !== "powerline") {
    return {
      configured: false,
      clientId: "",
      clientSecret: "",
      accountNumber: "",
      environment: "production",
      baseUrl: FEDEX_PRODUCTION_URL,
      shipper: {
        street: "",
        city: "",
        state: "",
        postalCode: "",
        countryCode: "US",
      },
    };
  }

  const storeDef = STORE_FEDEX_DEFAULTS[storeId];
  const p = storeDef.prefix;

  const clientId = readStoreEnvVar(`${p}_CLIENT_ID`);
  const clientSecret = readStoreEnvVar(`${p}_CLIENT_SECRET`);
  const accountNumber = readStoreEnvVar(`${p}_ACCOUNT_NUMBER`).replace(/\D/g, "");
  const rawEnv = (readStoreEnvVar(`${p}_ENVIRONMENT`) || "production").toLowerCase();
  const environment: "production" | "sandbox" = rawEnv === "sandbox" ? "sandbox" : "production";

  return {
    configured: Boolean(clientId && clientSecret),
    clientId,
    clientSecret,
    accountNumber,
    environment,
    baseUrl: environment === "sandbox" ? FEDEX_SANDBOX_URL : FEDEX_PRODUCTION_URL,
    shipper: {
      street: readStoreEnvVar(`${p}_SHIPPER_STREET`) || storeDef.shipper.street,
      city: readStoreEnvVar(`${p}_SHIPPER_CITY`) || storeDef.shipper.city,
      state: (readStoreEnvVar(`${p}_SHIPPER_STATE`) || storeDef.shipper.state).toUpperCase(),
      postalCode: readStoreEnvVar(`${p}_SHIPPER_ZIP`) || storeDef.shipper.postalCode,
      countryCode: (readStoreEnvVar(`${p}_SHIPPER_COUNTRY`) || storeDef.shipper.countryCode).toUpperCase(),
    },
  };
}

/**
 * Returns a non-sensitive diagnostic snapshot for admin status checks.
 */
export function getFedExStatus(storeId: StoreId) {
  const cfg = getFedExConfig(storeId);
  const maskedAccount =
    cfg.accountNumber.length > 4 ? `••••${cfg.accountNumber.slice(-4)}` : cfg.accountNumber ? "••••" : "";
  return {
    store: storeId,
    configured: cfg.configured,
    environment: cfg.environment,
    accountMasked: maskedAccount,
    shipper: cfg.shipper,
  };
}

function normalizeCountryCode(country?: string): string {
  const raw = (country || "US").trim().toUpperCase();
  if (!raw || raw === "USA" || raw === "UNITED STATES" || raw === "UNITED STATES OF AMERICA") return "US";
  if (raw === "CANADA") return "CA";
  if (raw === "UK" || raw === "UNITED KINGDOM" || raw === "GREAT BRITAIN") return "GB";
  if (raw.length === 2) return raw;
  return raw.slice(0, 2);
}

function extractPostalCode(addr?: ShippingAddressInput): string {
  const direct = (addr?.postalCode || addr?.zip || "").trim();
  if (direct) return direct;
  const fallbackStr = (addr?.address || addr?.streetAddress || "").trim();
  const usZipMatch = fallbackStr.match(/\b(\d{5})(?:-\d{4})?\b/);
  return usZipMatch ? usZipMatch[1] : "";
}

export function computeTotalWeightLbs(items: ShippingItemInput[]): number {
  const total = items.reduce((sum, item) => {
    const qty = Math.max(1, Number(item.qty) || 1);
    const unitWeight = Math.max(1, Number(item.weightLbs) || 1);
    return sum + unitWeight * qty;
  }, 0);
  return Math.max(1, Number(total.toFixed(2)));
}

function buildPackages(totalWeightLbs: number) {
  const packages: Array<{ weight: { units: "LB"; value: number } }> = [];
  let remaining = Math.max(1, totalWeightLbs);

  // Split shipments exceeding FedEx parcel limit (150 lbs/box) into multiple packages (cap 50)
  while (remaining > 0 && packages.length < 50) {
    const chunk = Math.min(MAX_PARCEL_WEIGHT_LBS, remaining);
    packages.push({
      weight: {
        units: "LB",
        value: Number(Math.max(1, chunk).toFixed(2)),
      },
    });
    remaining = Number((remaining - chunk).toFixed(2));
  }

  return packages;
}

async function getOAuthToken(cfg: FedExConfig): Promise<string> {
  const cacheKey = `${cfg.environment}:${cfg.clientId}`;
  const cached = tokenCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.token;
  }

  const body = new URLSearchParams({
    grant_type: "client_credentials",
    client_id: cfg.clientId,
    client_secret: cfg.clientSecret,
  });

  const response = await fetch(`${cfg.baseUrl}/oauth/token`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: body.toString(),
    signal: AbortSignal.timeout(6_000),
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => "");
    throw new Error(`FedEx OAuth failed (${response.status}): ${errText.slice(0, 200)}`);
  }

  const data = (await response.json()) as { access_token?: string; expires_in?: number };
  if (!data.access_token) {
    throw new Error("FedEx OAuth response missing access_token");
  }

  const ttlMs = Math.max(60, (data.expires_in ?? 3600) - 60) * 1000;
  tokenCache.set(cacheKey, {
    token: data.access_token,
    expiresAt: Date.now() + ttlMs,
  });

  return data.access_token;
}

function buildPolicyFallback(params: {
  store: StoreId;
  configured: boolean;
  totalWeightLbs: number;
  threshold: number;
  freeShippingUnlocked: boolean;
  fallbackUsed: boolean;
  message?: string;
  domesticUS?: boolean;
}): ShippingRatesResult {
  const rate: ShippingRateOption = params.freeShippingUnlocked
    ? {
        code: "FREE_GROUND",
        carrier: "Standard Ground",
        serviceName: "Free Ground Shipping",
        amount: 0,
        currency: "USD",
        transitDays: "1–5 business days",
        isFree: true,
        isFallback: params.fallbackUsed,
      }
    : {
        code: "STANDARD_GROUND",
        carrier: "Standard Ground",
        serviceName: "Standard Ground Shipping",
        amount: STANDARD_FALLBACK_RATE,
        currency: "USD",
        transitDays: "1–5 business days",
        isFree: false,
        isFallback: params.fallbackUsed,
      };
  const rates = [rate];
  if (params.store === "serverembassy" && params.domesticUS) {
    rates.push(...seFallbackExpressRates(params.totalWeightLbs));
  }

  return {
    store: params.store,
    configured: params.configured,
    liveRates: false,
    fallbackUsed: params.fallbackUsed,
    message: params.message,
    totalWeightLbs: params.totalWeightLbs,
    freeShippingThreshold: params.threshold,
    freeShippingUnlocked: params.freeShippingUnlocked,
    rates,
  };
}

function parseFedExReplyDetails(
  rateReplyDetails: any[],
  freeShippingUnlocked: boolean,
  threshold: number,
): ShippingRateOption[] {
  const parsed: ShippingRateOption[] = [];

  for (const detail of rateReplyDetails) {
    const serviceType = String(detail?.serviceType || "").trim();
    if (!serviceType) continue;

    const ratedList: any[] = Array.isArray(detail?.ratedShipmentDetails) ? detail.ratedShipmentDetails : [];
    const preferred =
      ratedList.find((r) => r?.rateType === "ACCOUNT") ||
      ratedList.find((r) => r?.rateType === "LIST") ||
      ratedList[0];

    const rawCharge =
      preferred?.totalNetCharge ??
      preferred?.totalNetFedExCharge ??
      preferred?.shipmentRateDetail?.totalNetCharge;
    const numericCharge = Number(rawCharge);
    if (!Number.isFinite(numericCharge) || numericCharge < 0) continue;

    const currency = String(preferred?.currency || "USD").toUpperCase();
    const rawName = String(detail?.serviceName || FRIENDLY_SERVICE_NAMES[serviceType] || serviceType)
      .replace(/[®™]/g, "")
      .trim();

    const estimatedDelivery = detail?.commit?.dateDetail?.dayCxsFormat
      ? String(detail.commit.dateDetail.dayCxsFormat)
      : undefined;
    const transitDays = detail?.commit?.transitDays?.description
      ? String(detail.commit.transitDays.description)
      : detail?.commit?.label
        ? String(detail.commit.label)
        : undefined;

    parsed.push({
      code: serviceType,
      carrier: "FedEx",
      serviceName: rawName,
      amount: Number(numericCharge.toFixed(2)),
      currency,
      estimatedDelivery,
      transitDays,
      isFree: false,
      isFallback: false,
    });
  }

  // Deduplicate by service code keeping lowest valid rate
  const byCode = new Map<string, ShippingRateOption>();
  for (const opt of parsed) {
    const existing = byCode.get(opt.code);
    if (!existing || opt.amount < existing.amount) {
      byCode.set(opt.code, opt);
    }
  }

  const rates = Array.from(byCode.values());

  // Apply the free ground policy (Server Embassy: by cart weight; others: over the $ threshold)
  const freeNote = threshold > 0 ? `Free over $${threshold}` : `Free up to ${FREE_GROUND_MAX_LBS} lbs`;
  if (freeShippingUnlocked) {
    const groundIdx = rates.findIndex(
      (r) => r.code === "FEDEX_GROUND" || r.code === "GROUND_HOME_DELIVERY",
    );
    if (groundIdx >= 0) {
      const ground = rates[groundIdx];
      rates[groundIdx] = {
        ...ground,
        originalAmount: ground.amount,
        amount: 0,
        isFree: true,
        serviceName: `${ground.serviceName} (${freeNote})`,
      };
    } else {
      rates.unshift({
        code: "FREE_GROUND",
        carrier: "FedEx",
        serviceName: `Free FedEx Ground Shipping (${freeNote})`,
        amount: 0,
        currency: "USD",
        isFree: true,
        isFallback: false,
      });
    }
  }

  rates.sort((a, b) => {
    const pa = SERVICE_PRIORITY[a.code] ?? 99;
    const pb = SERVICE_PRIORITY[b.code] ?? 99;
    if (pa !== pb) return pa - pb;
    return a.amount - b.amount;
  });

  return rates;
}

function pruneQuoteCache() {
  const now = Date.now();
  if (quoteCache.size <= 200) return;
  for (const [k, v] of quoteCache.entries()) {
    if (v.expiresAt <= now) quoteCache.delete(k);
  }
}

/**
 * Fetches live FedEx shipping rates for Server Embassy orders,
 * or returns store policy rates when non-SE or unconfigured.
 */
export async function getShippingRates(params: {
  store: StoreId;
  subtotal: number;
  freeShippingThreshold: number;
  items: ShippingItemInput[];
  shippingAddress?: ShippingAddressInput;
}): Promise<ShippingRatesResult> {
  const totalWeightLbs = computeTotalWeightLbs(params.items);
  const countryCode = normalizeCountryCode(params.shippingAddress?.country);
  const isDomesticUS = countryCode === "US";
  // Server Embassy offers free ground on US carts up to 10 lbs, at any order value.
  // A threshold of 0 tells the rate parser and the storefront the offer is by weight.
  const byWeight = params.store === "serverembassy";
  const threshold = byWeight ? 0 : params.freeShippingThreshold;
  const freeShippingUnlocked =
    isDomesticUS &&
    params.subtotal > 0 &&
    (byWeight ? totalWeightLbs <= FREE_GROUND_MAX_LBS : params.subtotal >= threshold);

  const cfg = getFedExConfig(params.store);
  if ((params.store !== "serverembassy" && params.store !== "powerline") || !cfg.configured) {
    return buildPolicyFallback({
      store: params.store,
      configured: cfg.configured,
      totalWeightLbs,
      threshold,
      freeShippingUnlocked,
      fallbackUsed: false,
      domesticUS: isDomesticUS,
      message:
        params.store === "serverembassy" || params.store === "powerline"
          ? "Live FedEx credentials not configured on server yet — store ground policy rate applied."
          : undefined,
    });
  }

  const postalCode = extractPostalCode(params.shippingAddress);
  if (!postalCode) {
    return buildPolicyFallback({
      store: params.store,
      configured: true,
      totalWeightLbs,
      threshold,
      freeShippingUnlocked,
      fallbackUsed: false,
      domesticUS: isDomesticUS,
      message: "Enter your delivery ZIP / postal code to calculate live FedEx shipping rates.",
    });
  }

  const state = (params.shippingAddress?.state || "").trim().toUpperCase();
  const city = (params.shippingAddress?.city || "").trim();
  const street = (params.shippingAddress?.streetAddress || params.shippingAddress?.address || "").trim();
  const residential = Boolean(params.shippingAddress?.residential);

  const cacheKey = [
    params.store,
    cfg.environment,
    postalCode.toUpperCase(),
    state,
    countryCode,
    residential ? "res" : "com",
    Math.round(totalWeightLbs * 10),
    freeShippingUnlocked ? "free" : "paid",
  ].join(":");

  const cached = quoteCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.result;
  }

  try {
    const token = await getOAuthToken(cfg);
    const packages = buildPackages(totalWeightLbs);

    const recipientAddress: Record<string, unknown> = {
      postalCode,
      countryCode,
      residential,
    };
    if (street) recipientAddress.streetLines = [street.slice(0, 35)];
    if (city) recipientAddress.city = city.slice(0, 35);
    if (state) recipientAddress.stateOrProvinceCode = state.slice(0, 10);

    const payload: Record<string, unknown> = {
      ...(cfg.accountNumber ? { accountNumber: { value: cfg.accountNumber } } : {}),
      rateRequestControlParameters: {
        returnTransitTimes: true,
        servicesNeededOnRateFailure: true,
        rateSortOrder: "COMMITASCENDING",
      },
      requestedShipment: {
        shipper: {
          address: {
            streetLines: [cfg.shipper.street],
            city: cfg.shipper.city,
            stateOrProvinceCode: cfg.shipper.state,
            postalCode: cfg.shipper.postalCode,
            countryCode: cfg.shipper.countryCode,
          },
        },
        recipient: {
          address: recipientAddress,
        },
        pickupType: "DROPOFF_AT_FEDEX_LOCATION",
        rateRequestType: cfg.accountNumber ? ["ACCOUNT", "LIST"] : ["LIST"],
        requestedPackageLineItems: packages,
      },
    };

    const response = await fetch(`${cfg.baseUrl}/rate/v1/rates/quotes`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "X-locale": "en_US",
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(8_000),
    });

    if (!response.ok) {
      const errBody = await response.text().catch(() => "");
      throw new Error(`FedEx Rate API HTTP ${response.status}: ${errBody.slice(0, 300)}`);
    }

    const data = (await response.json()) as {
      output?: { rateReplyDetails?: any[] };
    };
    const replyDetails = data?.output?.rateReplyDetails;
    if (!Array.isArray(replyDetails) || replyDetails.length === 0) {
      throw new Error("FedEx Rate API returned no rateReplyDetails for destination");
    }

    let rates = parseFedExReplyDetails(replyDetails, freeShippingUnlocked, threshold);
    if (params.store === "serverembassy" && isDomesticUS) {
      rates = rates.filter((r) => r.code === "FREE_GROUND" || SE_LIVE_CODES.has(r.code));
    }
    if (rates.length === 0) {
      throw new Error("FedEx Rate API returned no usable USD rate quotes");
    }

    const result: ShippingRatesResult = {
      store: params.store,
      configured: true,
      liveRates: true,
      fallbackUsed: false,
      totalWeightLbs,
      freeShippingThreshold: threshold,
      freeShippingUnlocked,
      rates,
    };

    pruneQuoteCache();
    quoteCache.set(cacheKey, { expiresAt: Date.now() + QUOTE_CACHE_TTL_MS, result });

    return result;
  } catch (err) {
    console.warn(`⚠️ [FedEx] Falling back to store policy rate for ${params.store}:`, err instanceof Error ? err.message : err);
    return buildPolicyFallback({
      store: params.store,
      configured: true,
      totalWeightLbs,
      threshold,
      freeShippingUnlocked,
      fallbackUsed: true,
      domesticUS: isDomesticUS,
      message:
        params.store === "serverembassy" && isDomesticUS
          ? "Delivery times are business-day estimates from the day your order ships."
          : "Live FedEx quotes temporarily unavailable for this address — standard ground rate applied.",
    });
  }
}

/**
 * Resolves and verifies the shipping cost and method name server-side during order creation.
 */
export async function resolveOrderShipping(params: {
  store: StoreId;
  subtotal: number;
  freeShippingThreshold: number;
  items: ShippingItemInput[];
  shippingAddress?: ShippingAddressInput;
  shippingMethodCode?: string;
}): Promise<{
  shippingCost: number;
  shippingMethodCode: string;
  shippingMethodName: string;
}> {
  const quote = await getShippingRates({
    store: params.store,
    subtotal: params.subtotal,
    freeShippingThreshold: params.freeShippingThreshold,
    items: params.items,
    shippingAddress: params.shippingAddress,
  });

  const requestedCode = (params.shippingMethodCode || "").trim().toUpperCase();
  const matched =
    (requestedCode ? quote.rates.find((r) => r.code.toUpperCase() === requestedCode) : undefined) ||
    quote.rates[0];

  if (!matched) {
    const fallbackCost = quote.freeShippingUnlocked ? 0 : STANDARD_FALLBACK_RATE;
    return {
      shippingCost: fallbackCost,
      shippingMethodCode: quote.freeShippingUnlocked ? "FREE_GROUND" : "STANDARD_GROUND",
      shippingMethodName: quote.freeShippingUnlocked ? "Free Ground Shipping" : "Standard Ground Shipping",
    };
  }

  return {
    shippingCost: matched.amount,
    shippingMethodCode: matched.code,
    shippingMethodName: matched.serviceName,
  };
}

/**
 * Admin diagnostic check: verifies FedEx OAuth + sample rate call with timings and sanitized error details.
 */
export async function testFedExConnection(storeId: StoreId) {
  const cfg = getFedExConfig(storeId);
  const status = getFedExStatus(storeId);
  if (!cfg.configured) {
    return { ...status, ok: false, stage: "config", error: "Client ID or Secret missing" };
  }

  const oauthStart = Date.now();
  let token = "";
  try {
    token = await getOAuthToken(cfg);
  } catch (err) {
    return {
      ...status,
      ok: false,
      stage: "oauth",
      oauthMs: Date.now() - oauthStart,
      error: err instanceof Error ? err.message : String(err),
    };
  }
  const oauthMs = Date.now() - oauthStart;

  const rateStart = Date.now();
  try {
    const payload: Record<string, unknown> = {
      ...(cfg.accountNumber ? { accountNumber: { value: cfg.accountNumber } } : {}),
      rateRequestControlParameters: {
        returnTransitTimes: true,
        servicesNeededOnRateFailure: true,
        rateSortOrder: "COMMITASCENDING",
      },
      requestedShipment: {
        shipper: {
          address: {
            streetLines: [cfg.shipper.street],
            city: cfg.shipper.city,
            stateOrProvinceCode: cfg.shipper.state,
            postalCode: cfg.shipper.postalCode,
            countryCode: cfg.shipper.countryCode,
          },
        },
        recipient: {
          address: {
            postalCode: "10001",
            stateOrProvinceCode: "NY",
            countryCode: "US",
            residential: false,
          },
        },
        pickupType: "DROPOFF_AT_FEDEX_LOCATION",
        rateRequestType: cfg.accountNumber ? ["ACCOUNT", "LIST"] : ["LIST"],
        requestedPackageLineItems: [{ weight: { units: "LB", value: 5 } }],
      },
    };

    const response = await fetch(`${cfg.baseUrl}/rate/v1/rates/quotes`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "X-locale": "en_US",
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(8_000),
    });

    const rateMs = Date.now() - rateStart;
    const rawText = await response.text().catch(() => "");
    if (!response.ok) {
      return {
        ...status,
        ok: false,
        stage: "rate",
        oauthMs,
        rateMs,
        httpStatus: response.status,
        error: rawText.slice(0, 600),
      };
    }

    const parsed = JSON.parse(rawText);
    const details = parsed?.output?.rateReplyDetails;
    return {
      ...status,
      ok: true,
      stage: "complete",
      oauthMs,
      rateMs,
      rateCount: Array.isArray(details) ? details.length : 0,
    };
  } catch (err) {
    return {
      ...status,
      ok: false,
      stage: "rate",
      oauthMs,
      rateMs: Date.now() - rateStart,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
