import { randomUUID } from "node:crypto";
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

async function call<T>(store: StoreId, path: string, body: unknown): Promise<T> {
  const cfg = getSquareConfig(store);
  if (!cfg.enabled) {
    throw new AppError(503, "Card payments are not configured for this store. Please choose wire or ACH transfer.");
  }
  const res = await fetch(`${cfg.baseUrl}${path}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${cfg.accessToken}`,
      "Square-Version": SQUARE_VERSION,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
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
      return err?.detail ? `Card payment failed: ${err.detail}` : "Card payment failed. Please try again.";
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
