import type { Request } from "express";
import { isValidObjectId, type Model } from "mongoose";
import { ContactMessage, Customer, Order, Product, Quote } from "../models/index.js";
import { AppError } from "./errors.js";

/**
 * Every staff account belongs to one store and only reaches that store's
 * admin and records, whatever store the request asks for.
 */
export const STAFF_STORES = ["serverembassy", "powerline", "luckygirl"] as const;
export type StaffStore = (typeof STAFF_STORES)[number];

/** Accounts from before stores were recorded are Server Embassy's. */
export const storeOf = (user: { store?: string | null }) => (user.store ?? "serverembassy") as StaffStore;

/** Store named by a header or parameter ("server-embassy", "Powerline"...), or null. */
export function storeNamed(value: unknown): StaffStore | null {
  const s = String(value ?? "").toLowerCase().replace(/[^a-z]/g, "");
  if (s === "se" || s.includes("serverembassy")) return "serverembassy";
  if (s === "pl" || s.includes("powerline")) return "powerline";
  if (s === "lgs" || s.includes("lucky") || s.includes("glossyscoop")) return "luckygirl";
  return null;
}

/** True when the admin panel a request comes from is another store's. */
export const barredFrom = (user: { store?: string | null }, admin?: unknown) => Boolean(admin) && storeNamed(admin) !== storeOf(user);

/** Sections only Server Embassy has. */
const SERVER_EMBASSY_ONLY = /^\/(mail|seo|pricing|documents|reviews|analytics|blog)(\/|$)/i;
const RECORDS: Record<string, Model<any>> = { orders: Order, quotes: Quote, customers: Customer, messages: ContactMessage };
const LUCKY = { $or: [{ store: "luckygirl" }, { type: "luckygirl" }] };

/** Pins an authenticated admin request to the account's own store. */
export async function keepToStore(req: Request, store: StaffStore) {
  req.headers["x-store-origin"] = store;
  req.headers["x-store-type"] = store;
  const query: Record<string, unknown> = { ...req.query };
  if ("store" in query) query.store = store;
  // "type" also means a document type; only a store's name is replaced.
  if (storeNamed(query.type)) query.type = store;
  Object.defineProperty(req, "query", { value: query, writable: true, configurable: true, enumerable: true });
  const body = req.body as Record<string, unknown> | undefined;
  if (body && typeof body === "object" && !Buffer.isBuffer(body) && !Array.isArray(body)) {
    if ("store" in body) body.store = store;
    if (storeNamed(body.type)) body.type = store;
  }

  if (store !== "serverembassy" && SERVER_EMBASSY_ONLY.test(req.path)) throw new AppError(403, "This section belongs to Server Embassy");

  const [, section, id] = req.path.split("/");
  const name = (section ?? "").toLowerCase();
  if (RECORDS[name] && id && isValidObjectId(id) && !(await RECORDS[name].exists({ _id: id, store }))) throw new AppError(404, "Not found");
  if (name === "products") {
    // Server Embassy and Power Line sell one hardware catalog; Glossy Scoop's is its own.
    const ids = [id, ...(Array.isArray(body?.ids) ? (body.ids as unknown[]) : [])].filter((x): x is string => typeof x === "string" && isValidObjectId(x));
    const foreign = store === "luckygirl" ? { store: { $ne: "luckygirl" }, type: { $ne: "luckygirl" } } : LUCKY;
    if (ids.length && (await Product.exists({ _id: { $in: ids }, ...foreign }))) throw new AppError(404, "Product not found");
  }
}
