import { randomBytes } from "node:crypto";
import { Counter, DocumentSettings, SalesDocument, type DocumentStatus, type DocumentType } from "../models/index.js";
import { AppError } from "../lib/errors.js";
import { storeOrigin } from "../lib/product-seo.js";
import * as squareService from "./square.service.js";
import { escapeHtml, sendEmail } from "./email.service.js";

/**
 * Estimates, invoices and purchase orders for Server Embassy, built in the admin.
 *
 * Each document has a secret public link (serverembassy.com/documents/<token>)
 * that shows it in the store's letterhead, prints to PDF, and, on an unpaid
 * invoice, offers "Pay Now" through a Square payment link plus the bank
 * details for wire / ACH. Paying through Square marks the invoice paid.
 */

const STORE = "serverembassy" as const;

const COMPANY = {
  name: "Server Embassy LLC",
  address: ["7901 4th St. N Ste 300", "St. Petersburg, FL 33702"],
  email: "support@serverembassy.com",
  phone: "+1 (727) 214-2001",
  duns: "144858955",
  logo: "https://serverembassy.com/brand/serverembassy-logo.png",
};

const NUMBERING: Record<DocumentType, { key: string; prefix: string; start: number }> = {
  // Continue from the last numbers used on the paper templates (EST SE-38266, PO SE-1711).
  estimate: { key: "doc_estimate_se", prefix: "SE-", start: 38266 },
  invoice: { key: "doc_invoice_se", prefix: "SE-INV-", start: 1000 },
  purchase_order: { key: "doc_po_se", prefix: "SE-", start: 1711 },
};

export const TYPE_LABEL: Record<DocumentType, string> = {
  estimate: "Estimate",
  invoice: "Invoice",
  purchase_order: "Purchase Order",
};

const DEFAULT_ITEM_DETAILS = [
  "Condition: Factory Sealed / New",
  "Lead Time: 1–2 Business Days from receipt of PO and payment",
  "Ground Shipping: 3–7 Business Days after shipment from our facility (Within USA)",
  "Payment Terms: Payment in full prior to shipment.",
  "1-Year Manufacturer Warranty",
  "30-Day Return or Replacement Policy",
].join("\n");

const round2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;
const money = (n: number) => `$${round2(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export function publicUrl(token: string) {
  return `${storeOrigin(STORE)}/documents/${token}`;
}

async function nextNumber(type: DocumentType): Promise<string> {
  const { key, prefix, start } = NUMBERING[type];
  for (let attempt = 0; attempt < 5; attempt++) {
    let counter = await Counter.findOneAndUpdate({ _id: key }, { $inc: { seq: 1 } }, { new: true });
    if (!counter) {
      try {
        counter = await Counter.create({ _id: key, seq: start + 1 });
      } catch {
        continue; // created by a parallel request: increment again
      }
    }
    const number = `${prefix}${counter.seq}`;
    if (!(await SalesDocument.exists({ number }))) return number;
  }
  throw new AppError(500, "Could not allocate a document number");
}

// ── Settings ────────────────────────────────────────────────────────────────

export async function getSettings() {
  const s = await DocumentSettings.findOne({ store: STORE }).lean();
  return {
    bankDetails: s?.bankDetails ?? "",
    ccFeePercent: s?.ccFeePercent ?? 3.92,
    footer: s?.footer ?? "Powering IT Infrastructure With Precision and Trust",
    itemDetails: s?.itemDetails || DEFAULT_ITEM_DETAILS,
    estimateValidDays: s?.estimateValidDays ?? 2,
    invoiceDueDays: s?.invoiceDueDays ?? 7,
  };
}

export type DocumentSettingsInput = Partial<Awaited<ReturnType<typeof getSettings>>>;

export async function updateSettings(input: DocumentSettingsInput) {
  await DocumentSettings.findOneAndUpdate({ store: STORE }, { $set: { ...input, store: STORE } }, { upsert: true });
  return getSettings();
}

// ── Documents ───────────────────────────────────────────────────────────────

type Party = { name?: string; company?: string; address?: string; phone?: string; email?: string };
type Item = { sku?: string; description?: string; details?: string; qty?: number; rate?: number; tax?: number };

export type DocumentInput = {
  type?: DocumentType;
  number?: string;
  date?: string | Date;
  dueDate?: string | Date | null;
  status?: DocumentStatus;
  party?: Party;
  shipTo?: Party;
  items?: Item[];
  shipping?: number;
  ccFeePercent?: number;
  notes?: string;
};

function computeTotals(d: { items: Item[]; shipping: number; ccFeePercent: number }) {
  const subtotal = round2(d.items.reduce((sum, i) => sum + (Number(i.qty) || 0) * (Number(i.rate) || 0), 0));
  const taxTotal = round2(d.items.reduce((sum, i) => sum + (Number(i.tax) || 0), 0));
  const shipping = round2(d.shipping);
  const ccFee = round2(((subtotal + shipping + taxTotal) * (Number(d.ccFeePercent) || 0)) / 100);
  return { subtotal, taxTotal, ccFee, total: round2(subtotal + shipping + taxTotal + ccFee) };
}

function cleanItems(items: Item[] = []) {
  return items
    .map((i) => ({
      sku: String(i.sku ?? "").trim(),
      description: String(i.description ?? "").trim(),
      details: String(i.details ?? "").trim(),
      qty: Math.max(0, Number(i.qty) || 0),
      rate: round2(Number(i.rate) || 0),
      tax: round2(Number(i.tax) || 0),
    }))
    .filter((i) => i.sku || i.description || i.rate);
}

export function mapDocument(doc: any) {
  const d = typeof doc.toObject === "function" ? doc.toObject() : doc;
  return {
    id: String(d._id),
    type: d.type as DocumentType,
    number: d.number,
    date: d.date,
    dueDate: d.dueDate,
    status: d.status as DocumentStatus,
    party: d.party ?? {},
    shipTo: d.shipTo ?? {},
    items: d.items ?? [],
    shipping: d.shipping ?? 0,
    ccFeePercent: d.ccFeePercent ?? 0,
    notes: d.notes ?? "",
    subtotal: d.subtotal ?? 0,
    taxTotal: d.taxTotal ?? 0,
    ccFee: d.ccFee ?? 0,
    total: d.total ?? 0,
    payment: d.payment ?? {},
    publicUrl: publicUrl(d.publicToken),
    sourceId: d.sourceId ? String(d.sourceId) : null,
    convertedToId: d.convertedToId ? String(d.convertedToId) : null,
    sentAt: d.sentAt,
    viewedAt: d.viewedAt,
    createdAt: d.createdAt,
    updatedAt: d.updatedAt,
  };
}

export async function listDocuments(opts: { type?: DocumentType; q?: string; status?: string; page?: number; limit?: number }) {
  const page = Math.max(1, opts.page || 1);
  const limit = Math.min(100, Math.max(1, opts.limit || 25));
  const filter: Record<string, unknown> = { store: STORE };
  if (opts.type) filter.type = opts.type;
  if (opts.status) filter.status = opts.status;
  if (opts.q?.trim()) {
    const rx = new RegExp(opts.q.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
    filter.$or = [{ number: rx }, { "party.name": rx }, { "party.company": rx }, { "party.email": rx }, { "items.sku": rx }];
  }
  const [items, total] = await Promise.all([
    SalesDocument.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    SalesDocument.countDocuments(filter),
  ]);
  return { items: items.map(mapDocument), total, page, limit, totalPages: Math.max(1, Math.ceil(total / limit)) };
}

async function findOr404(id: string) {
  const doc = await SalesDocument.findOne({ _id: id, store: STORE }).catch(() => null);
  if (!doc) throw new AppError(404, "Document not found");
  return doc;
}

export async function getDocument(id: string) {
  return mapDocument(await findOr404(id));
}

/** A blank document of a type, filled with today's date, the next number and the default item lines. */
export async function newDocumentDefaults(type: DocumentType) {
  const s = await getSettings();
  const days = type === "estimate" ? s.estimateValidDays : type === "invoice" ? s.invoiceDueDays : 0;
  return {
    type,
    date: new Date(),
    dueDate: days ? new Date(Date.now() + days * 86_400_000) : null,
    ccFeePercent: type === "purchase_order" ? 0 : s.ccFeePercent,
    itemDetails: type === "purchase_order" ? "" : s.itemDetails,
    shipTo:
      type === "purchase_order"
        ? { name: "", company: "Server Embassy, LLC", address: COMPANY.address.join("\n"), phone: "727-214-2001", email: "sales@serverembassy.com" }
        : {},
  };
}

function uniqueNumberError(err: unknown): never {
  if ((err as { code?: number })?.code === 11000) throw new AppError(409, "That document number is already used");
  throw err;
}

export async function createDocument(input: DocumentInput & { type: DocumentType }, by = "") {
  const items = cleanItems(input.items);
  const shipping = round2(input.shipping ?? 0);
  const ccFeePercent = Math.max(0, Number(input.ccFeePercent) || 0);
  try {
    const doc = await SalesDocument.create({
      store: STORE,
      type: input.type,
      number: input.number?.trim() || (await nextNumber(input.type)),
      date: input.date ? new Date(input.date) : new Date(),
      dueDate: input.dueDate ? new Date(input.dueDate) : null,
      status: input.status ?? "draft",
      party: input.party ?? {},
      shipTo: input.shipTo ?? {},
      items,
      shipping,
      ccFeePercent,
      notes: input.notes ?? "",
      ...computeTotals({ items, shipping, ccFeePercent }),
      publicToken: randomBytes(18).toString("base64url"),
      createdBy: by,
    });
    return mapDocument(doc);
  } catch (err) {
    uniqueNumberError(err);
  }
}

export async function updateDocument(id: string, input: DocumentInput) {
  const doc = await findOr404(id);
  if (doc.status === "paid" && (input.items || input.shipping != null || input.ccFeePercent != null)) {
    throw new AppError(400, "This invoice is paid. Its amounts can no longer change.");
  }
  if (input.number != null && input.number.trim()) doc.number = input.number.trim();
  if (input.date) doc.date = new Date(input.date);
  if (input.dueDate !== undefined) doc.set("dueDate", input.dueDate ? new Date(input.dueDate) : null);
  if (input.status) doc.status = input.status;
  if (input.party) doc.set("party", input.party);
  if (input.shipTo) doc.set("shipTo", input.shipTo);
  if (input.items) doc.set("items", cleanItems(input.items));
  if (input.shipping != null) doc.shipping = round2(input.shipping);
  if (input.ccFeePercent != null) doc.ccFeePercent = Math.max(0, Number(input.ccFeePercent) || 0);
  if (input.notes != null) doc.notes = input.notes;
  const totals = computeTotals({ items: doc.items as Item[], shipping: doc.shipping, ccFeePercent: doc.ccFeePercent });
  Object.assign(doc, totals);
  // A payment link is for a fixed amount: drop it when the total changes so a new one is made.
  if (doc.payment?.url && Math.abs((doc.payment.amount ?? 0) - totals.total) > 0.004) {
    doc.set("payment.url", "");
    doc.set("payment.squarePaymentLinkId", "");
    doc.set("payment.squareOrderId", "");
    doc.set("payment.amount", 0);
  }
  try {
    await doc.save();
  } catch (err) {
    uniqueNumberError(err);
  }
  return mapDocument(doc);
}

export async function deleteDocument(id: string) {
  const doc = await findOr404(id);
  if (doc.status === "paid") throw new AppError(400, "A paid invoice cannot be deleted. Mark it void instead.");
  await SalesDocument.updateMany({ convertedToId: doc._id }, { $set: { convertedToId: null } });
  await doc.deleteOne();
  return { ok: true };
}

/** Estimate → invoice: same customer, items, shipping and fee; a new invoice number and due date. */
export async function convertToInvoice(id: string, by = "") {
  const est = await findOr404(id);
  if (est.type !== "estimate") throw new AppError(400, "Only an estimate can be converted to an invoice");
  if (est.convertedToId) {
    const existing = await SalesDocument.findById(est.convertedToId).lean();
    if (existing) return mapDocument(existing);
  }
  const s = await getSettings();
  const inv = await createDocument(
    {
      type: "invoice",
      party: est.party as Party,
      shipTo: est.shipTo as Party,
      items: est.items as Item[],
      shipping: est.shipping,
      ccFeePercent: est.ccFeePercent,
      notes: est.notes,
      dueDate: new Date(Date.now() + s.invoiceDueDays * 86_400_000),
    },
    by,
  );
  await SalesDocument.updateOne({ _id: inv!.id }, { $set: { sourceId: est._id } });
  est.convertedToId = inv!.id as any;
  if (est.status === "draft" || est.status === "sent") est.status = "accepted";
  await est.save();
  return getDocument(inv!.id);
}

// ── Payment ─────────────────────────────────────────────────────────────────

export async function markPaid(id: string, input: { method: string; reference?: string; amount?: number; paidAt?: string | Date }) {
  const doc = await findOr404(id);
  if (doc.type !== "invoice") throw new AppError(400, "Only an invoice can be marked paid");
  doc.status = "paid";
  doc.set("payment.method", input.method);
  doc.set("payment.reference", input.reference ?? "");
  doc.set("payment.paidAmount", round2(input.amount ?? doc.total));
  doc.set("payment.paidAt", input.paidAt ? new Date(input.paidAt) : new Date());
  await doc.save();
  return mapDocument(doc);
}

export async function markUnpaid(id: string) {
  const doc = await findOr404(id);
  if (doc.type !== "invoice") throw new AppError(400, "Only an invoice has a payment");
  doc.status = doc.sentAt ? "sent" : "draft";
  doc.set("payment.paidAt", null);
  doc.set("payment.paidAmount", 0);
  doc.set("payment.method", "");
  doc.set("payment.reference", "");
  await doc.save();
  return mapDocument(doc);
}

function squareReady() {
  return squareService.getSquareConfig(STORE).enabled;
}

/** The invoice's Square payment link, made on first use (or again when the total changed). */
export async function ensurePaymentLink(doc: InstanceType<typeof SalesDocument>) {
  if (doc.type !== "invoice") throw new AppError(400, "Only an invoice can be paid online");
  if (doc.status === "paid" || doc.status === "void") throw new AppError(400, `This invoice is ${doc.status}`);
  if (!(doc.total > 0)) throw new AppError(400, "The invoice total must be above zero");
  if (doc.payment?.url && Math.abs((doc.payment.amount ?? 0) - doc.total) < 0.005) return doc.payment.url;
  const link = await squareService.createPaymentLink({
    store: STORE,
    name: `Server Embassy invoice ${doc.number}`,
    amountCents: Math.round(doc.total * 100),
    reference: `Invoice ${doc.number}`,
    email: doc.party?.email || undefined,
    redirectUrl: `${publicUrl(doc.publicToken)}?paid=1`,
  });
  doc.set("payment.squarePaymentLinkId", link.id);
  doc.set("payment.squareOrderId", link.orderId);
  doc.set("payment.url", link.url);
  doc.set("payment.amount", doc.total);
  await doc.save();
  return link.url;
}

export async function createPaymentLinkFor(id: string) {
  const doc = await findOr404(id);
  await ensurePaymentLink(doc);
  return mapDocument(doc);
}

/** Asks Square whether the invoice's payment link has been paid, and records it. */
export async function refreshPayment(doc: InstanceType<typeof SalesDocument>) {
  if (doc.type !== "invoice" || doc.status === "paid" || !doc.payment?.squareOrderId || !squareReady()) return doc;
  const result = await squareService.getOrderPayment(STORE, doc.payment.squareOrderId);
  if (result.paid) {
    doc.status = "paid";
    doc.set("payment.method", "square");
    doc.set("payment.reference", result.paymentId);
    doc.set("payment.paidAmount", result.amount || doc.total);
    doc.set("payment.paidAt", new Date());
    await doc.save();
    console.log(`Invoice ${doc.number} paid through Square (${money(result.amount || doc.total)})`);
  }
  return doc;
}

export async function refreshPaymentById(id: string) {
  return mapDocument(await refreshPayment(await findOr404(id)));
}

/** Square webhook: a payment on a payment-link order. Returns true when it belonged to an invoice. */
export async function handleSquarePayment(payment: { order_id?: string; status?: string }) {
  if (!payment.order_id) return false;
  const doc = await SalesDocument.findOne({ "payment.squareOrderId": payment.order_id });
  if (!doc) return false;
  if (payment.status === "COMPLETED") await refreshPayment(doc);
  return true;
}

// ── Public page ─────────────────────────────────────────────────────────────

export async function getByToken(token: string) {
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(token)) return null;
  return SalesDocument.findOne({ publicToken: token, store: STORE });
}

export async function markViewed(doc: InstanceType<typeof SalesDocument>) {
  if (!doc.viewedAt) {
    doc.viewedAt = new Date();
    await doc.save();
  }
}

// ── Email ───────────────────────────────────────────────────────────────────

export async function sendDocument(id: string, input: { to?: string; message?: string }) {
  const doc = await findOr404(id);
  const to = (input.to || doc.party?.email || "").trim();
  if (!to) throw new AppError(400, "Add an email address for the customer (or vendor) first");
  const label = TYPE_LABEL[doc.type as DocumentType];
  const url = publicUrl(doc.publicToken);
  const isInvoice = doc.type === "invoice";
  const unpaid = isInvoice && doc.status !== "paid";
  const name = escapeHtml(doc.party?.name?.split(" ")[0] || "there");
  const intro =
    doc.type === "estimate"
      ? `Thank you for your interest. Please find our estimate <strong>${escapeHtml(doc.number)}</strong> below.`
      : doc.type === "invoice"
        ? `Please find invoice <strong>${escapeHtml(doc.number)}</strong> below. You can pay online by card, or by wire / ACH using the bank details on the invoice.`
        : `Please find our purchase order <strong>${escapeHtml(doc.number)}</strong> below. Kindly confirm receipt and the expected ship date.`;
  const button = unpaid ? "View &amp; Pay Invoice" : `View ${label}`;
  const msg = input.message?.trim()
    ? `<p style="font-size:14px;color:#334155;line-height:1.6;margin:0 0 20px;padding:12px 14px;border-left:3px solid #6b2fa0;background:#faf7fd">${escapeHtml(input.message.trim()).replace(/\n/g, "<br>")}</p>`
    : "";
  const html = `<!doctype html><html><body style="margin:0;background:#f1f5f9;font-family:Arial,Helvetica,sans-serif;color:#172033">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f1f5f9"><tr><td align="center" style="padding:24px 10px">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:600px;background:#fff;border:1px solid #e2e8f0;border-radius:12px;overflow:hidden">
<tr><td align="center" style="background:#2d1846;color:#fff;padding:24px"><strong style="font-size:22px;letter-spacing:2px">SERVER EMBASSY</strong><div style="font-size:11px;color:#d8c8ec;margin-top:6px;letter-spacing:2px">${label.toUpperCase()}</div></td></tr>
<tr><td style="height:5px;line-height:5px;font-size:0;background:#7c3aed">&nbsp;</td></tr>
<tr><td style="padding:30px">
<p style="margin:0 0 14px;font-size:15px">Dear ${name},</p>
<p style="font-size:15px;line-height:1.7;color:#475569;margin:0 0 20px">${intro}</p>
${msg}
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;margin:0 0 24px"><tr><td style="padding:16px 18px;font-size:14px">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="font-size:14px">
<tr><td style="padding:6px 0;color:#64748b">${label} #</td><td align="right" style="padding:6px 0;font-weight:bold">${escapeHtml(doc.number)}</td></tr>
<tr><td style="padding:6px 0;color:#64748b">Total</td><td align="right" style="padding:6px 0;font-weight:bold">${money(doc.total)}</td></tr>
${doc.dueDate ? `<tr><td style="padding:6px 0;color:#64748b">${doc.type === "estimate" ? "Valid until" : "Due date"}</td><td align="right" style="padding:6px 0">${fmtDate(doc.dueDate)}</td></tr>` : ""}
</table></td></tr></table>
<table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr><td align="center" bgcolor="#6b2fa0" style="border-radius:6px"><a href="${url}" style="display:block;padding:15px;color:#fff;text-decoration:none;font-weight:bold">${button}</a></td></tr></table>
<p style="font-size:13px;color:#64748b;line-height:1.6;margin-top:24px">Questions? Reply to this email or call ${COMPANY.phone}.</p>
</td></tr>
<tr><td align="center" style="background:#f8fafc;border-top:1px solid #e2e8f0;padding:20px;color:#64748b;font-size:12px;line-height:1.7">${COMPANY.name} · ${COMPANY.address.join(", ")}<br>D-U-N-S® ${COMPANY.duns}</td></tr>
</table></td></tr></table></body></html>`;

  const ok = await sendEmail({
    to,
    subject: `${label} ${doc.number} from Server Embassy`,
    html,
    fromName: "Server Embassy",
    replyTo: "sales@serverembassy.com",
  });
  if (!ok) throw new AppError(502, "The email could not be sent. Check the mail settings and try again.");
  doc.sentAt = new Date();
  if (doc.status === "draft") doc.status = "sent";
  await doc.save();
  return mapDocument(doc);
}

// ── HTML (letterhead, print to PDF) ─────────────────────────────────────────

function fmtDate(d?: Date | string | null) {
  if (!d) return "";
  const x = new Date(d);
  return `${String(x.getUTCMonth() + 1).padStart(2, "0")}/${String(x.getUTCDate()).padStart(2, "0")}/${x.getUTCFullYear()}`;
}

const esc = (s?: string | null) => escapeHtml(String(s ?? ""));
const lines = (s?: string | null) => esc(s).split(/\r?\n/).filter((l) => l.trim()).join("<br>");

function partyHtml(p: Party | undefined) {
  if (!p) return "";
  const rows = [p.name, p.company, ...(p.address || "").split(/\r?\n/), p.phone].filter((l) => l && l.trim());
  return (
    rows.map(esc).join("<br>") +
    (p.email ? `<br><a href="mailto:${esc(p.email)}">${esc(p.email)}</a>` : "")
  );
}

/** "Label: value" detail lines go into the SKU and description columns, like the paper templates. */
function detailRows(details: string) {
  return details
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const m = l.match(/^([^:]{2,28}):\s*(.+)$/);
      return m
        ? `<tr class="detail"><td class="k">${esc(m[1])}:</td><td>${esc(m[2])}</td><td></td><td></td><td></td><td></td></tr>`
        : `<tr class="detail"><td></td><td>${esc(l)}</td><td></td><td></td><td></td><td></td></tr>`;
    })
    .join("");
}

export async function renderDocumentHtml(
  doc: InstanceType<typeof SalesDocument>,
  opts: { paidNotice?: boolean } = {},
) {
  const s = await getSettings();
  const type = doc.type as DocumentType;
  const label = TYPE_LABEL[type];
  const isInvoice = type === "invoice";
  const isPo = type === "purchase_order";
  const unpaid = isInvoice && doc.status !== "paid" && doc.status !== "void";
  const canPayOnline = unpaid && doc.total > 0 && squareReady();
  const items = (doc.items as Item[]) ?? [];

  const itemRows = items
    .map(
      (i) => `<tr class="item"><td class="sku">${esc(i.sku)}</td><td>${esc(i.description)}</td><td class="num c">${i.qty ?? 0}</td><td class="num">${money(i.rate ?? 0)}</td><td class="num">${money(i.tax ?? 0)}</td><td class="num">${money((i.qty ?? 0) * (i.rate ?? 0))}</td></tr>${detailRows(i.details ?? "")}`,
    )
    .join("");

  const totalRows = [
    ["SUBTOTAL", doc.subtotal],
    ["SHIPPING", doc.shipping],
    ["TAX", doc.taxTotal],
    ...(doc.ccFee > 0 ? [[`CC FEE (${doc.ccFeePercent}%)`, doc.ccFee] as [string, number]] : []),
  ]
    .map(([k, v]) => `<tr><th>${k}</th><td class="cur">USD</td><td class="num">${money(v as number)}</td></tr>`)
    .join("");

  const numberLabel = type === "estimate" ? "EST No." : isPo ? "PO #" : "INVOICE #";
  const dueLabel = type === "estimate" ? "VALID UNTIL" : isInvoice ? "DUE DATE" : "";
  const status =
    doc.status === "paid"
      ? `<div class="stamp paid">PAID${doc.payment?.paidAt ? ` · ${fmtDate(doc.payment.paidAt)}` : ""}</div>`
      : doc.status === "void"
        ? `<div class="stamp void">VOID</div>`
        : "";

  const wireAmount = round2(doc.total - (doc.ccFee || 0));
  const payBox = unpaid
    ? `<section class="pay no-break">
  <h3>How to pay</h3>
  <div class="pay-grid">
    ${canPayOnline ? `<div class="pay-card"><strong>Pay online by card</strong><p>Secure checkout by Square. Amount due: <b>${money(doc.total)}</b>${doc.ccFee > 0 ? ` (includes the ${doc.ccFeePercent}% card fee)` : ""}.</p><a class="btn" href="${publicUrl(doc.publicToken)}/pay">Pay Now ${money(doc.total)}</a></div>` : ""}
    ${s.bankDetails.trim() ? `<div class="pay-card"><strong>Pay by wire / ACH</strong><p>${lines(s.bankDetails)}</p><p>Amount due: <b>${money(wireAmount)}</b>${doc.ccFee > 0 ? " (no card fee)" : ""}. Please put <b>${esc(doc.number)}</b> in the payment reference.</p></div>` : ""}
  </div>
</section>`
    : "";

  const notice = opts.paidNotice
    ? doc.status === "paid"
      ? `<div class="notice ok no-print">Thank you, your payment was received.</div>`
      : `<div class="notice no-print">Thank you. Your payment is processing; this page will show it as paid once Square confirms it.</div>`
    : "";

  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>${esc(label)} ${esc(doc.number)} · Server Embassy</title>
<style>
  *{box-sizing:border-box} body{margin:0;background:#eef0f4;font-family:Calibri,Carlito,"Segoe UI",Arial,sans-serif;color:#111;font-size:13px}
  .bar{max-width:850px;margin:18px auto 0;display:flex;gap:10px;justify-content:flex-end;padding:0 12px;flex-wrap:wrap}
  .bar a,.bar button{font:600 13px Arial,sans-serif;border-radius:8px;padding:10px 16px;border:1px solid #d6d9e0;background:#fff;color:#2d1846;cursor:pointer;text-decoration:none}
  .bar .primary{background:#6b2fa0;border-color:#6b2fa0;color:#fff}
  .notice{max-width:850px;margin:12px auto 0;padding:12px 16px;border-radius:8px;background:#fff7e6;border:1px solid #f3d19c;font:14px Arial,sans-serif}
  .notice.ok{background:#ecfdf3;border-color:#a7e3bf}
  .page{position:relative;max-width:850px;margin:12px auto 32px;background:#fff;padding:46px 46px 40px;box-shadow:0 2px 14px rgba(0,0,0,.08)}
  .head{display:flex;justify-content:space-between;gap:20px}
  .co b{color:#6b2fa0;font-size:16px} .co{line-height:1.45;font-size:12px}
  .logo{width:210px;height:auto}
  h1{font-family:"Times New Roman",Times,serif;font-weight:400;color:#6b2fa0;font-size:27px;margin:18px 0 14px}
  .meta{display:grid;grid-template-columns:1.3fr 1fr 1fr;gap:16px;border-bottom:1px solid #7b4fb0;padding-bottom:14px;line-height:1.5;font-size:12px}
  .meta h4{font:700 12.5px "Times New Roman",serif;margin:0 0 6px} .meta a{color:#1155cc}
  .meta .ship{text-align:center} .kv{display:grid;grid-template-columns:auto 1fr;gap:4px 14px;align-content:start}
  .kv b{font:700 12.5px "Times New Roman",serif}
  table.items{width:100%;border-collapse:collapse;margin-top:46px}
  table.items th{background:#6f2f9f;color:#fff;font:700 12.5px "Times New Roman",serif;text-align:left;padding:5px 6px}
  table.items th.num,table.items td.num{text-align:right;white-space:nowrap} table.items td.c,table.items th.c{text-align:center}
  table.items td{padding:2px 6px;vertical-align:top;font-size:12px} table.items tr.item td{padding-top:8px}
  table.items td.num{font-family:"Times New Roman",serif;font-size:12.5px}
  table.items tr.detail td.k{font-family:"Times New Roman",serif}
  table.totals{margin:42px 0 0 auto;border-collapse:collapse;min-width:300px}
  table.totals th{font:700 12.5px "Times New Roman",serif;text-align:left;padding:8px 40px 8px 0}
  table.totals td{font:12.5px "Times New Roman",serif;padding:8px 0 8px 24px;text-align:right}
  table.totals tr.total th,table.totals tr.total td{font-weight:700}
  .foot{text-align:center;font-weight:700;margin-top:36px;font-size:13px}
  .notes{margin-top:26px;font-size:12px;line-height:1.5;color:#333}
  .rule{border-top:1px dashed #333;margin-top:22px}.rule+.rule{margin-top:8px}
  .stamp{position:absolute;right:46px;top:190px;transform:rotate(-8deg);border:3px solid;border-radius:8px;padding:6px 14px;font:800 20px Arial,sans-serif;letter-spacing:2px}
  .stamp.paid{color:#15803d;border-color:#15803d}.stamp.void{color:#b91c1c;border-color:#b91c1c}
  .pay{margin-top:30px;border:1px solid #e3d7f1;border-radius:10px;padding:16px 18px;background:#fbf8fe;font-family:Arial,sans-serif}
  .pay h3{margin:0 0 10px;color:#6b2fa0;font-size:15px} .pay-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:14px}
  .pay-card{background:#fff;border:1px solid #eadff6;border-radius:8px;padding:12px 14px;font-size:13px;line-height:1.55}
  .pay-card p{margin:6px 0} .btn{display:inline-block;margin-top:6px;background:#6b2fa0;color:#fff;text-decoration:none;font-weight:700;padding:10px 16px;border-radius:7px}
  @media (max-width:640px){.page{padding:24px 16px}.head{flex-direction:column-reverse}.meta{grid-template-columns:1fr}.meta .ship{text-align:left}.logo{width:170px}table.items{font-size:11px}}
  @media print{body{background:#fff}.no-print,.bar{display:none!important}.page{box-shadow:none;margin:0;max-width:none;padding:0}.pay .btn{display:none}@page{size:letter;margin:14mm}.no-break{break-inside:avoid}}
</style></head><body>
<div class="bar no-print">
  ${canPayOnline ? `<a class="primary" href="${publicUrl(doc.publicToken)}/pay">Pay Now ${money(doc.total)}</a>` : ""}
  <button type="button" onclick="window.print()">Download PDF / Print</button>
</div>
${notice}
<main class="page">
  ${status}
  <div class="head">
    <div class="co"><b>${COMPANY.name}</b><br>${COMPANY.address.join("<br>")}<br>Email: ${COMPANY.email}<br>Phone: ${COMPANY.phone}<br>D-U-N-S®: ${COMPANY.duns}</div>
    <img class="logo" src="${COMPANY.logo}" alt="Server Embassy">
  </div>
  <h1>${type === "estimate" ? "ESTIMATE" : isInvoice ? "INVOICE" : "Purchase Order"}</h1>
  <div class="meta">
    <div><h4>${isPo ? "Vendor" : isInvoice ? "Bill to" : "Customer"}</h4>${partyHtml(doc.party as Party)}</div>
    <div class="ship">${isPo || (doc.shipTo && (doc.shipTo.name || doc.shipTo.address)) ? `<h4>Ship to</h4>${partyHtml(doc.shipTo as Party)}` : ""}</div>
    <div class="kv"><b>${numberLabel}</b><span>${esc(doc.number)}</span><b>DATE</b><span>${fmtDate(doc.date)}</span>${dueLabel && doc.dueDate ? `<b>${dueLabel}</b><span>${fmtDate(doc.dueDate)}</span>` : ""}</div>
  </div>
  <table class="items">
    <thead><tr><th style="width:21%">SKU</th><th>DESCRIPTION</th><th class="c" style="width:7%">QTY</th><th class="num" style="width:11%">RATE</th><th class="num" style="width:8%">Tax</th><th class="num" style="width:12%">AMOUNT</th></tr></thead>
    <tbody>${itemRows || `<tr><td colspan="6" style="padding:16px 6px;color:#888">No items.</td></tr>`}</tbody>
  </table>
  <table class="totals no-break">${totalRows}<tr class="total"><th>TOTAL</th><td class="cur">USD</td><td class="num">${money(doc.total)}</td></tr></table>
  ${doc.notes?.trim() ? `<div class="notes">${lines(doc.notes)}</div>` : ""}
  ${payBox}
  ${s.footer ? `<div class="foot">${esc(s.footer)}</div>` : ""}
  <div class="rule"></div><div class="rule"></div>
</main>
</body></html>`;
}
