import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { AppError } from "../lib/errors.js";
import type { StoreId } from "./stripe.service.js";

/**
 * Square card payments, per store, over Square's REST API.
 *
 * The browser turns the card into a one-time token with the Web Payments SDK;
 * the server charges that token for the total it computed itself, so the
 * amount can never come from the browser.
 *
 * Env per store (prefix SERVEREMBASSY_, POWERLINE_ or LUCKYGIRL_):
 *   <PREFIX>SQUARE_ACCESS_TOKEN    secret, server only
 *   <PREFIX>SQUARE_APPLICATION_ID  public, used by the browser SDK
 *   <PREFIX>SQUARE_LOCATION_ID     public
 *   <PREFIX>SQUARE_ENVIRONMENT     "production" or "sandbox" (default sandbox)
 *   <PREFIX>SQUARE_WEBHOOK_SIGNATURE_KEY  secret, from the webhook subscription
 *   <PREFIX>SQUARE_WEBHOOK_URL     the exact notification URL registered with Square
 */

const SQUARE_VERSION = "2025-01-23";

const PREFIX: Record<StoreId, string> = {
  serverembassy: "SERVEREMBASSY_",
  powerline: "POWERLINE_",
  luckygirl: "LUCKYGIRL_",
};

export function getSquareConfig(store: StoreId) {
  const p = PREFIX[store] ?? "";
  const read = (key: string) => (process.env[`${p}SQUARE_${key}`] || "").trim();
  const environment = read("ENVIRONMENT").toLowerCase() === "production" ? "production" : "sandbox";
  const accessToken = read("ACCESS_TOKEN");
  const applicationId = read("APPLICATION_ID");
  const locationId = read("LOCATION_ID");
  return {
    enabled: Boolean(accessToken && applicationId && locationId),
    environment,
    accessToken,
    applicationId,
    locationId,
    baseUrl: environment === "production" ? "https://connect.squareup.com" : "https://connect.squareupsandbox.com",
  };
}

/** What the checkout page needs to render the card form. Never includes the access token. */
export function getPublicSquareConfig(store: StoreId) {
  const { enabled, environment, applicationId, locationId } = getSquareConfig(store);
  return enabled ? { enabled, environment, applicationId, locationId } : { enabled: false as const };
}

type SquareError = { code?: string; detail?: string; category?: string };

async function call<T>(store: StoreId, path: string, body: unknown, method: "POST" | "GET" = "POST"): Promise<T> {
  const cfg = getSquareConfig(store);
  if (!cfg.enabled) {
    throw new AppError(503, "Card payments are not configured for this store. Please choose wire or ACH transfer.");
  }
  const res = await fetch(`${cfg.baseUrl}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${cfg.accessToken}`,
      "Square-Version": SQUARE_VERSION,
      "Content-Type": "application/json",
    },
    ...(method === "POST" ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(30_000),
  });
  const data = (await res.json().catch(() => ({}))) as T & { errors?: SquareError[] };
  if (!res.ok || data.errors?.length) {
    const err = data.errors?.[0];
    console.error(`Square ${path} failed`, res.status, data.errors);
    throw new AppError(402, friendlyError(err));
  }
  return data;
}

/** Square's decline codes, worded for a shopper. */
function friendlyError(err?: SquareError) {
  switch (err?.code) {
    case "CARD_DECLINED":
    case "GENERIC_DECLINE":
      return "Your card was declined. Please try another card or contact your bank.";
    case "CVV_FAILURE":
      return "The security code (CVV) is incorrect.";
    case "ADDRESS_VERIFICATION_FAILURE":
      return "The billing ZIP / postal code does not match your card.";
    case "INVALID_EXPIRATION":
      return "The card's expiration date is invalid.";
    case "INSUFFICIENT_FUNDS":
      return "The card has insufficient funds.";
    case "CARD_EXPIRED":
      return "This card has expired.";
    case "VERIFY_CVV_FAILURE":
    case "VERIFY_AVS_FAILURE":
      return "Your bank could not verify the card details. Please check them and try again.";
    default:
      return err?.detail ? `Payment failed: ${err.detail}` : "Payment failed. Please try again.";
  }
}

export type SquarePayment = { id: string; status: string; amount_money?: { amount: number; currency: string } };

export async function chargeCard(opts: {
  store: StoreId;
  sourceId: string;
  verificationToken?: string;
  amountCents: number;
  orderNumber: string;
  email: string;
}): Promise<SquarePayment> {
  const cfg = getSquareConfig(opts.store);
  const { payment } = await call<{ payment: SquarePayment }>(opts.store, "/v2/payments", {
    idempotency_key: randomUUID(),
    source_id: opts.sourceId,
    ...(opts.verificationToken ? { verification_token: opts.verificationToken } : {}),
    amount_money: { amount: opts.amountCents, currency: "USD" },
    location_id: cfg.locationId,
    autocomplete: true,
    reference_id: opts.orderNumber.slice(0, 40),
    buyer_email_address: opts.email,
    note: `Order ${opts.orderNumber}`,
  });
  return payment;
}

export async function refundPayment(store: StoreId, paymentId: string, amountCents: number, reason: string) {
  return call(store, "/v2/refunds", {
    idempotency_key: randomUUID(),
    payment_id: paymentId,
    amount_money: { amount: amountCents, currency: "USD" },
    reason: reason.slice(0, 192),
  });
}

/**
 * Square signs each webhook with HMAC-SHA256(signature key, notification URL + raw body),
 * base64-encoded in the x-square-hmacsha256-signature header. The URL must be byte-for-byte
 * the one registered on the subscription.
 */
export function verifyWebhook(store: StoreId, signature: string | undefined, fallbackUrl: string, rawBody: Buffer | string) {
  const p = PREFIX[store] ?? "";
  const key = (process.env[`${p}SQUARE_WEBHOOK_SIGNATURE_KEY`] || "").trim();
  if (!key || !signature) return false;
  const url = (process.env[`${p}SQUARE_WEBHOOK_URL`] || "").trim() || fallbackUrl;
  const expected = createHmac("sha256", key).update(url + rawBody.toString()).digest("base64");
  const a = Buffer.from(expected);
  const b = Buffer.from(signature);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Maps a Square payment to our order paymentStatus, or null when nothing should change. */
export function paymentStatusFromSquare(payment: {
  status?: string;
  total_money?: { amount?: number };
  amount_money?: { amount?: number };
  refunded_money?: { amount?: number };
}): "paid" | "authorized" | "failed" | "refunded" | null {
  const total = payment.total_money?.amount ?? payment.amount_money?.amount ?? 0;
  const refunded = payment.refunded_money?.amount ?? 0;
  if (total > 0 && refunded >= total) return "refunded";
  switch (payment.status) {
    case "COMPLETED":
      return "paid";
    case "APPROVED":
      return "authorized";
    case "FAILED":
    case "CANCELED":
      return "failed";
    default:
      return null; // PENDING: still clearing
  }
}

/**
 * A Square-hosted checkout page for a fixed amount (an invoice's "Pay Now").
 * The customer pays by card (or other methods the Square account allows) and
 * Square creates an order we can look up to see whether it was paid.
 */
export async function createPaymentLink(opts: {
  store: StoreId;
  name: string;
  amountCents: number;
  reference: string;
  email?: string;
  redirectUrl?: string;
}): Promise<{ id: string; url: string; orderId: string }> {
  const cfg = getSquareConfig(opts.store);
  const { payment_link } = await call<{ payment_link: { id: string; url: string; order_id: string } }>(
    opts.store,
    "/v2/online-checkout/payment-links",
    {
      idempotency_key: randomUUID(),
      quick_pay: {
        name: opts.name.slice(0, 255),
        price_money: { amount: opts.amountCents, currency: "USD" },
        location_id: cfg.locationId,
      },
      payment_note: opts.reference.slice(0, 500),
      ...(opts.redirectUrl ? { checkout_options: { redirect_url: opts.redirectUrl } } : {}),
      ...(opts.email ? { pre_populated_data: { buyer_email: opts.email } } : {}),
    },
  );
  return { id: payment_link.id, url: payment_link.url, orderId: payment_link.order_id };
}

/** Whether a payment-link order has been paid in full, and how much was paid (dollars). */
export async function getOrderPayment(store: StoreId, orderId: string): Promise<{ paid: boolean; amount: number; paymentId: string }> {
  const { order } = await call<{
    order: { state?: string; tenders?: Array<{ id?: string; payment_id?: string; amount_money?: { amount?: number } }>; net_amount_due_money?: { amount?: number } };
  }>(store, `/v2/orders/${encodeURIComponent(orderId)}`, undefined, "GET");
  const tenders = order.tenders ?? [];
  const amount = tenders.reduce((sum, t) => sum + (t.amount_money?.amount ?? 0), 0) / 100;
  const paid = order.state === "COMPLETED" || (tenders.length > 0 && (order.net_amount_due_money?.amount ?? 0) === 0);
  return { paid, amount, paymentId: tenders[0]?.payment_id || tenders[0]?.id || "" };
}
