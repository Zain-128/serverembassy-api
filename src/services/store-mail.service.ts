import nodemailer, { type Transporter } from "nodemailer";
import { MailAccount, MailEvent } from "../models/index.js";
import { AppError } from "../lib/errors.js";
import { openSecret, sealSecret } from "../lib/secretBox.js";
import { storeOrigin } from "../lib/product-seo.js";
import {
  escapeHtml,
  findQuotedProduct,
  formatCurrency,
  getMainTransporter,
  getSmtpConfig,
  renderOrderConfirmationEmail,
  renderOrderStatusEmail,
  renderRfqReceivedEmail,
  textToHtml,
  type MailText,
  type OrderStatusEmailInput,
} from "./email.service.js";

/**
 * Server Embassy email, configured from the admin (Settings → Email):
 *  - mailboxes it sends from (address, sender name, SMTP password, stored encrypted);
 *  - for each kind of email: on/off, which mailbox sends it, who receives the
 *    team alert, reply-to, and the subject / heading / text / button, with
 *    {{placeholders}} filled from the order, RFQ, RMA or message.
 * A mailbox without its own password sends through the main SMTP login
 * (SMTP_* in the API env); cPanel accepts any address of the domain there.
 */

const STORE = "serverembassy";

export type MailEventKey =
  | "order_confirmation"
  | "order_status"
  | "order_alert"
  | "review_request"
  | "rfq_ack"
  | "rfq_alert"
  | "rma_ack"
  | "rma_alert"
  | "b2b_ack"
  | "b2b_alert"
  | "contact_ack"
  | "contact_alert";

type EventDef = {
  key: MailEventKey;
  group: "Orders" | "RFQ" | "RMA" | "B2B" | "Contact";
  label: string;
  audience: "customer" | "team";
  description: string;
  placeholders: string[];
  defaults: {
    enabled: boolean;
    fromEmail: string;
    to: string[];
    replyTo: string;
    subject: string;
    heading: string;
    body: string;
    button: string;
  };
};

const QUOTE_VARS = ["name", "firstName", "email", "phone", "company", "partNumber", "quantity", "targetPrice", "message"];

export const MAIL_EVENTS: EventDef[] = [
  {
    key: "order_confirmation",
    group: "Orders",
    label: "Order confirmation (to the customer)",
    audience: "customer",
    description: "Sent to the customer right after they place an order.",
    placeholders: ["firstName", "name", "email", "orderNumber", "total", "paymentMethod", "paymentMessage"],
    defaults: {
      enabled: true,
      fromEmail: "orders@serverembassy.com",
      to: [],
      replyTo: "orders@serverembassy.com",
      subject: "Order Confirmation #{{orderNumber}} · Server Embassy",
      heading: "Thank you for your order",
      body: "{{paymentMessage}}",
      button: "View Order",
    },
  },
  {
    key: "order_status",
    group: "Orders",
    label: "Order status update (to the customer)",
    audience: "customer",
    description: "Sent when an order moves to payment received, processing, dispatched, shipped, completed, cancelled or refunded.",
    placeholders: ["firstName", "name", "orderNumber", "status", "statusSubject", "statusHeading", "statusMessage"],
    defaults: {
      enabled: true,
      fromEmail: "orders@serverembassy.com",
      to: [],
      replyTo: "orders@serverembassy.com",
      subject: "{{statusSubject}} · Order #{{orderNumber}}",
      heading: "{{statusHeading}}",
      body: "{{statusMessage}}",
      button: "View Order",
    },
  },
  {
    key: "order_alert",
    group: "Orders",
    label: "New order alert (to the team)",
    audience: "team",
    description: "Tells the team a new order came in.",
    placeholders: ["orderNumber", "total", "name", "email", "paymentMethod"],
    defaults: {
      enabled: true,
      fromEmail: "orders@serverembassy.com",
      to: ["sales@serverembassy.com"],
      replyTo: "",
      subject: "New order #{{orderNumber}} · {{total}} from {{name}}",
      heading: "",
      body: "",
      button: "",
    },
  },
  {
    key: "review_request",
    group: "Orders",
    label: "Product review request (to the customer)",
    audience: "customer",
    description: "Sent once, when an order is marked completed, with the customer's own link to review what they bought.",
    placeholders: ["firstName", "orderNumber"],
    defaults: {
      enabled: true,
      fromEmail: "orders@serverembassy.com",
      to: [],
      replyTo: "orders@serverembassy.com",
      subject: "How did we do? Review your order #{{orderNumber}}",
      heading: "How is your hardware working out?",
      body: "Your order is complete. Would you take a minute to review what you bought? Good or bad, your honest opinion helps other IT teams choose the right part.",
      button: "Write a Review",
    },
  },
  {
    key: "rfq_ack",
    group: "RFQ",
    label: "RFQ received (to the customer)",
    audience: "customer",
    description: "Sent to the customer after a quote / RFQ form; shows the product they asked about.",
    placeholders: QUOTE_VARS,
    defaults: {
      enabled: true,
      fromEmail: "rfq@serverembassy.com",
      to: [],
      replyTo: "sales@serverembassy.com",
      subject: "We've received your quote request for {{partNumber}} · Server Embassy",
      heading: "We're preparing your quote",
      body: "Thank you for your request for quotation. Our sales desk is checking current stock and volume pricing and will send you an official quote, usually within 1 business day.",
      button: "View Product",
    },
  },
  {
    key: "rfq_alert",
    group: "RFQ",
    label: "New RFQ alert (to the team)",
    audience: "team",
    description: "Tells the team a quote / RFQ was submitted.",
    placeholders: QUOTE_VARS,
    defaults: {
      enabled: true,
      fromEmail: "rfq@serverembassy.com",
      to: ["rfq@serverembassy.com"],
      replyTo: "",
      subject: "New RFQ: {{partNumber}} (qty {{quantity}}) from {{name}}",
      heading: "",
      body: "",
      button: "",
    },
  },
  {
    key: "rma_ack",
    group: "RMA",
    label: "RMA received (to the customer)",
    audience: "customer",
    description: "Sent to the customer after the RMA / return form.",
    placeholders: QUOTE_VARS,
    defaults: {
      enabled: true,
      fromEmail: "rma@serverembassy.com",
      to: [],
      replyTo: "rma@serverembassy.com",
      subject: "We've received your RMA request · Server Embassy",
      heading: "Your return request is in",
      body:
        "Thank you. Our returns team is reviewing your RMA request and will reply within 1 business day with the next steps and your return authorization (RMA) number.\n\nPlease don't ship anything back until you have the RMA number.",
      button: "Read the Return Policy",
    },
  },
  {
    key: "rma_alert",
    group: "RMA",
    label: "New RMA alert (to the team)",
    audience: "team",
    description: "Tells the team an RMA / return was requested.",
    placeholders: QUOTE_VARS,
    defaults: {
      enabled: true,
      fromEmail: "rma@serverembassy.com",
      to: ["rma@serverembassy.com"],
      replyTo: "",
      subject: "New RMA request from {{name}}",
      heading: "",
      body: "",
      button: "",
    },
  },
  {
    key: "b2b_ack",
    group: "B2B",
    label: "B2B inquiry received (to the customer)",
    audience: "customer",
    description: "Sent to the customer after the B2B procurement form.",
    placeholders: QUOTE_VARS,
    defaults: {
      enabled: true,
      fromEmail: "sales@serverembassy.com",
      to: [],
      replyTo: "sales@serverembassy.com",
      subject: "We've received your B2B inquiry · Server Embassy",
      heading: "Thank you for your inquiry",
      body: "An account manager will review your application and reply within 1 business day about pricing, terms and next steps.",
      button: "Browse the Catalog",
    },
  },
  {
    key: "b2b_alert",
    group: "B2B",
    label: "New B2B inquiry alert (to the team)",
    audience: "team",
    description: "Tells the team a B2B / procurement inquiry came in.",
    placeholders: QUOTE_VARS,
    defaults: {
      enabled: true,
      fromEmail: "sales@serverembassy.com",
      to: ["sales@serverembassy.com"],
      replyTo: "",
      subject: "New B2B inquiry from {{company}} ({{name}})",
      heading: "",
      body: "",
      button: "",
    },
  },
  {
    key: "contact_ack",
    group: "Contact",
    label: "Message received (to the customer)",
    audience: "customer",
    description: "Sent to the visitor after the contact form.",
    placeholders: ["name", "firstName", "email", "subject", "message"],
    defaults: {
      enabled: true,
      fromEmail: "sales@serverembassy.com",
      to: [],
      replyTo: "sales@serverembassy.com",
      subject: "We've received your message · Server Embassy",
      heading: "Thanks for getting in touch",
      body: "We've received your message and a member of our team will reply within 1 business day.",
      button: "Browse the Catalog",
    },
  },
  {
    key: "contact_alert",
    group: "Contact",
    label: "New contact message alert (to the team)",
    audience: "team",
    description: "Tells the team a contact form message came in.",
    placeholders: ["name", "email", "subject", "message"],
    defaults: {
      enabled: true,
      fromEmail: "sales@serverembassy.com",
      to: ["sales@serverembassy.com"],
      replyTo: "",
      subject: "New message: {{subject}} from {{name}}",
      heading: "",
      body: "",
      button: "",
    },
  },
];

const EVENT_BY_KEY = new Map(MAIL_EVENTS.map((e) => [e.key, e]));
const EMAIL_RX = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

// ── Mailboxes ───────────────────────────────────────────────────────────────

function mapAccount(a: any) {
  return {
    id: String(a._id),
    email: a.email,
    fromName: a.fromName,
    username: a.username || a.email,
    hasPassword: Boolean(a.passwordEnc),
    host: a.host,
    port: a.port,
    secure: a.secure,
    lastTestAt: a.lastTestAt,
    lastTestOk: a.lastTestOk,
    lastError: a.lastError,
  };
}

export async function listAccounts() {
  const docs = await MailAccount.find({ store: STORE }).sort({ email: 1 }).lean();
  // Every address the email settings use shows up, even before it has its own entry.
  const known = new Set(docs.map((d) => d.email));
  const events = await getEventSettings();
  const implied = [...new Set(events.map((e) => e.fromEmail).filter((e) => e && !known.has(e)))].sort();
  return [
    ...docs.map(mapAccount),
    ...implied.map((email) => ({
      id: "",
      email,
      fromName: "Server Embassy",
      username: email,
      hasPassword: false,
      host: "",
      port: 465,
      secure: true,
      lastTestAt: null,
      lastTestOk: null,
      lastError: "",
    })),
  ];
}

export type AccountInput = {
  email: string;
  fromName?: string;
  username?: string;
  /** Plain text; "" keeps the stored one, null removes it. */
  password?: string | null;
  host?: string;
  port?: number;
  secure?: boolean;
};

export async function saveAccount(input: AccountInput) {
  const email = input.email.trim().toLowerCase();
  if (!EMAIL_RX.test(email)) throw new AppError(400, "Enter a valid email address");
  const set: Record<string, unknown> = { store: STORE, email };
  if (input.fromName != null) set.fromName = input.fromName.trim() || "Server Embassy";
  if (input.username != null) set.username = input.username.trim();
  if (input.host != null) set.host = input.host.trim();
  if (input.port != null) set.port = input.port;
  if (input.secure != null) set.secure = input.secure;
  if (input.password === null) set.passwordEnc = "";
  else if (input.password) set.passwordEnc = sealSecret(input.password);
  const doc = await MailAccount.findOneAndUpdate({ store: STORE, email }, { $set: set }, { upsert: true, new: true });
  transportCache.delete(email);
  return mapAccount(doc);
}

export async function deleteAccount(email: string) {
  const inUse = (await getEventSettings()).filter((e) => e.fromEmail === email.toLowerCase());
  if (inUse.length) {
    throw new AppError(400, `This mailbox still sends: ${inUse.map((e) => e.label).join(", ")}. Choose another mailbox for those first.`);
  }
  await MailAccount.deleteOne({ store: STORE, email: email.toLowerCase() });
  transportCache.delete(email.toLowerCase());
  return { ok: true };
}

const transportCache = new Map<string, { at: number; transport: Transporter }>();

/** How to send from an address: its own SMTP login when it has a password, else the main login. */
async function senderFor(fromEmail: string): Promise<{ transport: Transporter; from: string; own: boolean } | null> {
  const email = (fromEmail || getSmtpConfig().user).toLowerCase();
  const acc = await MailAccount.findOne({ store: STORE, email }).lean();
  const fromName = (acc?.fromName || "Server Embassy").replace(/"/g, "");
  const from = `"${fromName}" <${email}>`;
  if (acc?.passwordEnc) {
    const updated = new Date(acc.updatedAt as unknown as string).getTime();
    const cached = transportCache.get(email);
    if (cached && cached.at === updated) return { transport: cached.transport, from, own: true };
    const main = getSmtpConfig();
    const port = acc.port || 465;
    const transport = nodemailer.createTransport({
      host: acc.host || main.host,
      port,
      secure: acc.secure ?? port === 465,
      auth: { user: acc.username || email, pass: openSecret(acc.passwordEnc) },
    });
    transportCache.set(email, { at: updated, transport });
    return { transport, from, own: true };
  }
  const transport = getMainTransporter();
  return transport ? { transport, from, own: false } : null;
}

/** Checks the mailbox's login with the mail server and, if `to` is given, sends a short test email. */
export async function testAccount(email: string, to?: string) {
  const sender = await senderFor(email);
  if (!sender) throw new AppError(400, "No SMTP login: add this mailbox's password or set up the main SMTP login");
  let ok = true;
  let error = "";
  try {
    await sender.transport.verify();
    if (to) {
      await sender.transport.sendMail({
        from: sender.from,
        to,
        subject: "Test email from Server Embassy",
        text: `This is a test from ${email}, sent from the admin email settings. ${sender.own ? "It used this mailbox's own login." : "It used the main SMTP login."}`,
      });
    }
  } catch (err) {
    ok = false;
    error = String((err as Error).message || err).slice(0, 300);
  }
  await MailAccount.updateOne(
    { store: STORE, email: email.toLowerCase() },
    { $set: { lastTestAt: new Date(), lastTestOk: ok, lastError: error } },
  );
  if (!ok) throw new AppError(400, `The mail server refused it: ${error}`);
  return { ok: true, ownLogin: sender.own };
}

// ── Email settings ──────────────────────────────────────────────────────────

export type EventSettings = EventDef["defaults"] & {
  key: MailEventKey;
  group: EventDef["group"];
  label: string;
  audience: EventDef["audience"];
  description: string;
  placeholders: string[];
  cc: string[];
  bcc: string[];
};

export async function getEventSettings(): Promise<EventSettings[]> {
  const saved = new Map((await MailEvent.find({ store: STORE }).lean()).map((d) => [d.key, d]));
  return MAIL_EVENTS.map((def) => {
    const s = saved.get(def.key);
    return {
      key: def.key,
      group: def.group,
      label: def.label,
      audience: def.audience,
      description: def.description,
      placeholders: def.placeholders,
      enabled: s?.enabled ?? def.defaults.enabled,
      fromEmail: s?.fromEmail || def.defaults.fromEmail,
      to: s?.to?.length ? s.to : def.defaults.to,
      cc: s?.cc ?? [],
      bcc: s?.bcc ?? [],
      replyTo: s?.replyTo ?? def.defaults.replyTo,
      subject: s?.subject || def.defaults.subject,
      heading: s?.heading ?? def.defaults.heading,
      body: s?.body ?? def.defaults.body,
      button: s?.button ?? def.defaults.button,
    };
  });
}

async function settingsFor(key: MailEventKey) {
  return (await getEventSettings()).find((e) => e.key === key)!;
}

export type EventInput = Partial<Pick<EventSettings, "enabled" | "fromEmail" | "to" | "cc" | "bcc" | "replyTo" | "subject" | "heading" | "body" | "button">>;

const cleanList = (list?: string[]) =>
  [...new Set((list ?? []).map((e) => e.trim().toLowerCase()).filter(Boolean))].filter((e) => {
    if (!EMAIL_RX.test(e)) throw new AppError(400, `"${e}" is not a valid email address`);
    return true;
  });

export async function saveEventSettings(key: string, input: EventInput) {
  const def = EVENT_BY_KEY.get(key as MailEventKey);
  if (!def) throw new AppError(404, "Unknown email");
  const set: Record<string, unknown> = { store: STORE, key };
  if (input.enabled != null) set.enabled = input.enabled;
  if (input.fromEmail != null) {
    const f = input.fromEmail.trim().toLowerCase();
    if (!EMAIL_RX.test(f)) throw new AppError(400, "Choose the mailbox it is sent from");
    set.fromEmail = f;
  }
  if (input.to != null) {
    const to = cleanList(input.to);
    if (def.audience === "team" && !to.length) throw new AppError(400, "Add at least one email to send the alert to");
    set.to = to;
  }
  if (input.cc != null) set.cc = cleanList(input.cc);
  if (input.bcc != null) set.bcc = cleanList(input.bcc);
  if (input.replyTo != null) {
    const r = input.replyTo.trim().toLowerCase();
    if (r && !EMAIL_RX.test(r)) throw new AppError(400, "Reply-to must be an email address");
    set.replyTo = r;
  }
  for (const f of ["subject", "heading", "body", "button"] as const) if (input[f] != null) set[f] = input[f]!.trim();
  await MailEvent.findOneAndUpdate({ store: STORE, key }, { $set: set }, { upsert: true });
  return settingsFor(def.key);
}

/** Puts the built-in wording back for one email (keeps sender and recipients). */
export async function resetEventText(key: string) {
  const def = EVENT_BY_KEY.get(key as MailEventKey);
  if (!def) throw new AppError(404, "Unknown email");
  await MailEvent.updateOne(
    { store: STORE, key },
    { $set: { subject: def.defaults.subject, heading: def.defaults.heading, body: def.defaults.body, button: def.defaults.button } },
  );
  return settingsFor(def.key);
}

// ── Sending ─────────────────────────────────────────────────────────────────

type Vars = Record<string, string | number | undefined | null>;

/** Replaces {{name}}-style placeholders; unknown ones become empty. Plain text (escaped later). */
export function fillTemplate(template: string, vars: Vars): string {
  return template
    .replace(/\{\{\s*(\w+)\s*\}\}/g, (_, k: string) => (vars[k] == null ? "" : String(vars[k])))
    .replace(/[ \t]{2,}/g, " ")
    .replace(/ for ·/g, " ·")
    .replace(/[ \t]+([,.])/g, "$1")
    .trim();
}

function textFrom(s: EventSettings, vars: Vars): MailText {
  return {
    subject: fillTemplate(s.subject, vars) || undefined,
    heading: fillTemplate(s.heading, vars) || undefined,
    body: fillTemplate(s.body, vars) || undefined,
    button: fillTemplate(s.button, vars) || undefined,
  };
}

async function deliver(s: EventSettings, msg: { to: string | string[]; subject: string; html: string; replyTo?: string }) {
  const sender = await senderFor(s.fromEmail);
  if (!sender) {
    console.warn(`⚠️ [Email] No SMTP login. Skipping ${s.key}.`);
    return false;
  }
  try {
    await sender.transport.sendMail({
      from: sender.from,
      to: msg.to,
      ...(s.cc.length ? { cc: s.cc } : {}),
      ...(s.bcc.length ? { bcc: s.bcc } : {}),
      replyTo: msg.replyTo || s.replyTo || undefined,
      subject: msg.subject,
      html: msg.html,
    });
    console.log(`✅ [Email] ${s.key} sent from ${s.fromEmail}`);
    return true;
  } catch (err) {
    console.error(`❌ [Email] ${s.key} from ${s.fromEmail} failed:`, err);
    return false;
  }
}

const firstName = (name?: string) => String(name || "").trim().split(/\s+/)[0] || "there";

// Shared letterhead for the acknowledgements and team alerts that have no design of their own.
function letter(opts: { label: string; kicker: string; accent?: string; heading: string; subline?: string; greeting?: string; bodyHtml: string; detailsHtml?: string; button?: { label: string; href: string } }) {
  const site = storeOrigin(STORE);
  const accent = opts.accent ?? "#2563eb";
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0;padding:0;background:#f1f5f9">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f1f5f9;font-family:Arial,Helvetica,sans-serif;color:#172033"><tr><td align="center" style="padding:24px 10px">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:600px;background:#ffffff;border:1px solid #e2e8f0;border-radius:12px;overflow:hidden">
<tr><td align="center" style="background:#142238;color:#ffffff;padding:26px"><strong style="font-size:23px;letter-spacing:2px">SERVER EMBASSY</strong><div style="font-size:11px;color:#cbd5e1;margin-top:8px;letter-spacing:2px">${escapeHtml(opts.label.toUpperCase())}</div></td></tr>
<tr><td style="height:5px;line-height:5px;font-size:0;background:${accent}">&nbsp;</td></tr>
<tr><td style="padding:30px">
<div style="font-size:12px;font-weight:bold;color:${accent};letter-spacing:1.5px">${escapeHtml(opts.kicker.toUpperCase())}</div>
<h1 style="font-size:26px;line-height:1.25;margin:10px 0 8px;color:#172033">${escapeHtml(opts.heading)}</h1>
${opts.subline ? `<div style="color:#64748b;font-size:14px">${opts.subline}</div>` : ""}
${opts.greeting ? `<p style="margin:26px 0 0;font-size:15px">Dear ${escapeHtml(opts.greeting)},</p>` : ""}
${opts.bodyHtml}
${opts.detailsHtml ?? ""}
${opts.button ? `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin-top:24px"><tr><td align="center" bgcolor="#142238" style="border-radius:6px"><a href="${escapeHtml(opts.button.href)}" style="display:block;padding:15px;color:#ffffff;text-decoration:none;font-weight:bold">${escapeHtml(opts.button.label)}</a></td></tr></table>` : ""}
</td></tr>
<tr><td align="center" style="background:#f8fafc;border-top:1px solid #e2e8f0;padding:22px;color:#64748b;font-size:12px;line-height:1.7">Server Embassy LLC · 7901 4th St. N Ste 300, St. Petersburg, FL 33702 · +1 (727) 214-2001 · <a href="${site}" style="color:#475569">Visit website</a></td></tr>
</table></td></tr></table></body></html>`;
}

function detailsTable(title: string, rows: Array<[string, string | number | undefined | null]>) {
  const body = rows
    .filter(([, v]) => v != null && String(v).trim() !== "")
    .map(
      ([k, v]) =>
        `<tr><td style="padding:7px 12px 7px 0;color:#64748b;font-size:14px;vertical-align:top;width:34%">${escapeHtml(k)}</td><td style="padding:7px 0;font-size:14px;color:#172033;line-height:1.5">${escapeHtml(String(v)).replace(/\n/g, "<br>")}</td></tr>`,
    )
    .join("");
  return `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;margin:22px 0 0"><tr><td style="padding:12px 18px">
<div style="font-size:12px;font-weight:bold;color:#64748b;letter-spacing:1px;padding:4px 0 6px">${escapeHtml(title.toUpperCase())}</div>
<table role="presentation" width="100%" cellspacing="0" cellpadding="0">${body}</table></td></tr></table>`;
}

// ── Orders ──────────────────────────────────────────────────────────────────

type OrderForMail = Parameters<typeof renderOrderConfirmationEmail>[0];

function paymentMessage(order: OrderForMail) {
  const method = String(order.paymentMethod || "").toLowerCase();
  if (order.paymentStatus === "authorized")
    return "Thank you for your order. Your card has been authorized for the order total but not charged yet: we charge it once our team has verified and confirmed your order, and we'll email you as soon as it's confirmed.";
  if (order.paymentStatus === "paid")
    return "Thank you for your order. We've received your payment, and our warehouse team is now inspecting and packing your hardware. We'll email you the tracking details as soon as it ships.";
  if (method === "ach")
    return "Thank you for your order. Your ACH payment is processing, which usually takes 1 to 3 business days. We're preparing your order in the meantime and will email you the tracking details as soon as it ships.";
  if (method === "wire" || method === "bank")
    return "Thank you for your order. It's reserved for you: please complete your wire transfer using the instructions from checkout, quoting your order number. We'll start preparing it as soon as the payment clears.";
  return "Thank you for your order. We've received it and our team will be in touch shortly with the next steps.";
}

export async function sendOrderEmails(order: OrderForMail, teamAlertHtml: string) {
  const ship = order.shippingAddress || {};
  const name = `${ship.firstName || ""} ${ship.lastName || ""}`.trim() || order.email;
  const vars: Vars = {
    name,
    firstName: firstName(ship.firstName),
    email: order.email,
    orderNumber: order.orderNumber,
    total: formatCurrency(order.total),
    paymentMethod: order.paymentMethod,
    paymentMessage: paymentMessage(order),
  };
  const results: boolean[] = [];
  // Glossy Scoop's checkout has no email field: it sends a placeholder that cannot receive mail.
  const noEmail = order.email.endsWith(".invalid");
  const alert = await settingsFor("order_alert");
  if (alert.enabled && alert.to.length) {
    results.push(await deliver(alert, { to: alert.to, subject: fillTemplate(alert.subject, vars), html: teamAlertHtml, ...(noEmail ? {} : { replyTo: `"${name.replace(/"/g, "")}" <${order.email}>` }) }));
  }
  const conf = await settingsFor("order_confirmation");
  if (conf.enabled && !noEmail) {
    const { subject, html } = renderOrderConfirmationEmail(order, textFrom(conf, vars));
    results.push(await deliver(conf, { to: order.email, subject, html }));
  }
  return results.every(Boolean);
}

const STATUS_TEXT: Record<string, { subject: string; heading: string }> = {
  payment_pending: { subject: "We're waiting for your payment", heading: "Awaiting payment" },
  payment_received: { subject: "Payment received", heading: "Payment received" },
  processing: { subject: "Your order is being prepared", heading: "Your order is being prepared" },
  dispatched: { subject: "Your order has been dispatched", heading: "Your order has been dispatched" },
  shipped: { subject: "Your order is on its way", heading: "Your order is on its way" },
  completed: { subject: "Your order is complete", heading: "Order completed" },
  cancelled: { subject: "Your order has been cancelled", heading: "Order cancelled" },
  refunded: { subject: "Your refund has been issued", heading: "Refund issued" },
};

export async function sendOrderStatus(input: OrderStatusEmailInput) {
  const s = await settingsFor("order_status");
  if (!s.enabled) return false;
  const st = STATUS_TEXT[input.status];
  if (!st) return false;
  // The built-in per-status message is what {{statusMessage}} stands for.
  const builtIn = await import("./email.service.js");
  const vars: Vars = {
    name: input.customerName,
    firstName: firstName(input.customerName),
    orderNumber: input.orderNumber,
    status: input.statusLabel,
    statusSubject: st.subject,
    statusHeading: st.heading,
    statusMessage: builtIn.statusMessageFor(input.status),
  };
  const text = textFrom(s, vars);
  const rendered = renderOrderStatusEmail(input, text)!;
  return deliver(s, { to: input.email, subject: rendered.subject, html: rendered.html });
}

// ── Product reviews ─────────────────────────────────────────────────────────

export type ReviewRequest = { email: string; orderNumber: string; name: string; products: string[]; url: string };

function reviewRequestEmail(s: EventSettings, r: ReviewRequest) {
  const text = textFrom(s, { firstName: firstName(r.name), orderNumber: r.orderNumber });
  return {
    subject: text.subject || `Review your order #${r.orderNumber}`,
    html: letter({
      label: "Your review",
      kicker: "Verified purchase",
      heading: text.heading || "How did we do?",
      subline: `Order #${escapeHtml(r.orderNumber)}`,
      greeting: firstName(r.name),
      bodyHtml: textToHtml(text.body || ""),
      detailsHtml: detailsTable("You bought", r.products.map((title, i) => [`Item ${i + 1}`, title])),
      button: { label: text.button || "Write a Review", href: r.url },
    }),
  };
}

export async function sendReviewRequest(r: ReviewRequest) {
  const s = await settingsFor("review_request");
  if (!s.enabled) return false;
  return deliver(s, { to: r.email, ...reviewRequestEmail(s, r) });
}

// ── RFQ / RMA / B2B ─────────────────────────────────────────────────────────

export type QuoteForMail = {
  name: string;
  email: string;
  phone?: string;
  company?: string;
  partNumber?: string;
  quantity?: number;
  targetPrice?: number;
  message?: string;
  kind?: string;
  createdAt?: Date;
};

export function quoteKindOf(q: { kind?: string; partNumber?: string; message?: string }): "rfq" | "rma" | "b2b" {
  if (q.kind === "rma" || q.kind === "b2b" || q.kind === "rfq") return q.kind;
  const pn = String(q.partNumber || "");
  const msg = String(q.message || "");
  if (/^RMA Request/i.test(pn) || /^RMA REQUEST/.test(msg)) return "rma";
  if (/^(PO# |B2B Procurement)/i.test(pn) || /Application Type:/i.test(msg)) return "b2b";
  return "rfq";
}

export async function sendQuoteEmails(q: QuoteForMail) {
  const kind = quoteKindOf(q);
  const site = storeOrigin(STORE);
  const vars: Vars = {
    name: q.name,
    firstName: firstName(q.name),
    email: q.email,
    phone: q.phone,
    company: q.company,
    partNumber: q.partNumber,
    quantity: q.quantity ?? 1,
    targetPrice: q.targetPrice ? formatCurrency(q.targetPrice) : "",
    message: q.message,
  };
  const product = kind === "rfq" ? await findQuotedProduct(q.partNumber) : null;
  const results: boolean[] = [];

  // Team alert
  const alert = await settingsFor(`${kind}_alert` as MailEventKey);
  if (alert.enabled && alert.to.length) {
    const label = kind === "rfq" ? "New RFQ" : kind === "rma" ? "New RMA request" : "New B2B inquiry";
    const html = letter({
      label: kind === "rfq" ? "Quote request" : kind === "rma" ? "RMA request" : "B2B inquiry",
      kicker: label,
      accent: kind === "rma" ? "#b45309" : "#2563eb",
      heading: `${label} from ${q.name}${q.company ? ` (${q.company})` : ""}`,
      bodyHtml: `<p style="font-size:14px;color:#475569;margin:14px 0 0">Reply to this email to answer ${escapeHtml(q.name)} directly.</p>`,
      detailsHtml:
        detailsTable("Details", [
          ["Name", q.name],
          ["Email", q.email],
          ["Phone", q.phone],
          ["Company", q.company],
          [kind === "rma" ? "Order / part" : "Part number", q.partNumber],
          ["Quantity", q.quantity],
          ["Target price", q.targetPrice ? formatCurrency(q.targetPrice) : ""],
          ["Message", (q.message || "").replace(/ \| /g, "\n")],
        ]) +
        (product
          ? detailsTable("Product", [
              ["Title", product.title],
              ["SKU", product.sku],
              ["List price", product.price > 0 ? formatCurrency(product.price) : "Call for price"],
              ["Stock", product.stock > 0 ? `${product.stock} in stock` : "Out of stock"],
              ["Link", product.url],
            ])
          : ""),
      button: { label: "Open in admin", href: "https://admin.serverembassy.com/quotes" },
    });
    results.push(await deliver(alert, { to: alert.to, subject: fillTemplate(alert.subject, vars), html, replyTo: `"${q.name.replace(/"/g, "")}" <${q.email}>` }));
  }

  // Customer acknowledgement
  const ack = await settingsFor(`${kind}_ack` as MailEventKey);
  if (ack.enabled) {
    const text = textFrom(ack, vars);
    if (kind === "rfq") {
      const { subject, html } = renderRfqReceivedEmail(q, product, text);
      results.push(await deliver(ack, { to: q.email, subject, html }));
    } else {
      const html = letter({
        label: kind === "rma" ? "Return request" : "B2B inquiry",
        kicker: kind === "rma" ? "RMA received" : "Inquiry received",
        accent: kind === "rma" ? "#b45309" : "#2563eb",
        heading: text.heading || (kind === "rma" ? "Your return request is in" : "Thank you for your inquiry"),
        greeting: firstName(q.name),
        bodyHtml: textToHtml(text.body || ""),
        detailsHtml: detailsTable(
          "Your request",
          kind === "rma"
            ? [["Order / part", q.partNumber], ["Quantity", q.quantity]]
            : [["Company", q.company], ["Reference", q.partNumber]],
        ),
        button: text.button ? { label: text.button, href: kind === "rma" ? `${site}/policies/return-policy` : `${site}/shop` } : undefined,
      });
      results.push(await deliver(ack, { to: q.email, subject: text.subject || "We've received your request · Server Embassy", html }));
    }
  }
  return results.every(Boolean);
}

// ── Contact form ────────────────────────────────────────────────────────────

export async function sendContactEmails(c: { name: string; email: string; subject?: string; message: string }) {
  const site = storeOrigin(STORE);
  const vars: Vars = { name: c.name, firstName: firstName(c.name), email: c.email, subject: c.subject || "Website inquiry", message: c.message };
  const results: boolean[] = [];
  const alert = await settingsFor("contact_alert");
  if (alert.enabled && alert.to.length) {
    const html = letter({
      label: "Contact form",
      kicker: "New message",
      heading: `${c.subject || "New message"} from ${c.name}`,
      bodyHtml: `<p style="font-size:14px;color:#475569;margin:14px 0 0">Reply to this email to answer ${escapeHtml(c.name)} directly.</p>`,
      detailsHtml: detailsTable("Message", [
        ["Name", c.name],
        ["Email", c.email],
        ["Subject", c.subject],
        ["Message", c.message],
      ]),
    });
    results.push(await deliver(alert, { to: alert.to, subject: fillTemplate(alert.subject, vars), html, replyTo: `"${c.name.replace(/"/g, "")}" <${c.email}>` }));
  }
  const ack = await settingsFor("contact_ack");
  if (ack.enabled) {
    const text = textFrom(ack, vars);
    const html = letter({
      label: "Message received",
      kicker: "We got your message",
      heading: text.heading || "Thanks for getting in touch",
      greeting: firstName(c.name),
      bodyHtml: textToHtml(text.body || ""),
      detailsHtml: detailsTable("Your message", [["Subject", c.subject], ["Message", c.message]]),
      button: text.button ? { label: text.button, href: `${site}/shop` } : undefined,
    });
    results.push(await deliver(ack, { to: c.email, subject: text.subject || "We've received your message · Server Embassy", html }));
  }
  return results.every(Boolean);
}

/** Sends one email type with sample data to `to`, for the admin's "Send test". */
export async function sendTest(key: string, to: string) {
  if (!EMAIL_RX.test(to)) throw new AppError(400, "Enter the email to send the test to");
  const def = EVENT_BY_KEY.get(key as MailEventKey);
  if (!def) throw new AppError(404, "Unknown email");
  const s = await settingsFor(def.key);
  // A test goes only to `to`, never to the cc / bcc list.
  const forced = { ...s, enabled: true, to: [to], cc: [], bcc: [] } as EventSettings;
  const sample = {
    name: "Alex Carter",
    email: to,
    phone: "+1 555 010 0000",
    company: "Example Corp",
    partNumber: "MA-SFP-1GB-TX",
    quantity: 12,
    targetPrice: 70,
    message: "This is a test sent from the admin email settings.",
  };
  // Send only the one email, to `to`, using the saved settings.
  const vars: Vars = { ...sample, firstName: "Alex", orderNumber: "SE-TEST", total: "$92.49", paymentMethod: "card", subject: "Test message" };
  if (def.key === "order_confirmation") {
    const order = {
      orderNumber: "SE-TEST",
      email: to,
      store: STORE,
      subtotal: 86.44,
      shippingCost: 0,
      shippingMethodName: "Free Ground Shipping",
      tax: 6.05,
      total: 92.49,
      paymentMethod: "card",
      paymentStatus: "paid",
      shippingAddress: { firstName: "Alex", lastName: "Carter", streetAddress: "7901 4th St N", city: "St. Petersburg", state: "FL", postalCode: "33702", country: "US" },
      items: [{ title: "MA-SFP-1GB-TX Cisco Meraki SFP Transceiver (test)", sku: "MA-SFP-1GB-TX", qty: 1, unitPrice: 86.44, lineTotal: 86.44 }],
    } as unknown as OrderForMail;
    const { subject, html } = renderOrderConfirmationEmail(order, textFrom(s, { ...vars, paymentMessage: paymentMessage(order) }));
    return { ok: await deliver(forced, { to, subject: `[TEST] ${subject}`, html }) };
  }
  if (def.key === "order_status") {
    const input = { orderNumber: "SE-TEST", email: to, store: STORE, status: "shipped", statusLabel: "Shipped", customerName: "Alex Carter", total: 92.49, shipment: { carrier: "FedEx", service: "Ground", trackingNumber: "794612345678", trackingUrl: "https://www.fedex.com/fedextrack/?trknbr=794612345678" } } as OrderStatusEmailInput;
    const builtIn = await import("./email.service.js");
    const r = renderOrderStatusEmail(input, textFrom(s, { ...vars, status: "Shipped", statusSubject: STATUS_TEXT.shipped.subject, statusHeading: STATUS_TEXT.shipped.heading, statusMessage: builtIn.statusMessageFor("shipped") }))!;
    return { ok: await deliver(forced, { to, subject: `[TEST] ${r.subject}`, html: r.html }) };
  }
  if (def.key === "review_request") {
    const mail = reviewRequestEmail(s, {
      email: to,
      orderNumber: "SE-TEST",
      name: "Alex",
      products: ["MA-SFP-1GB-TX Cisco Meraki SFP Transceiver (test)"],
      url: `${storeOrigin(STORE)}/review`,
    });
    return { ok: await deliver(forced, { to, subject: `[TEST] ${mail.subject}`, html: mail.html }) };
  }
  if (def.key === "order_alert") {
    const html = letter({ label: "New order", kicker: "New order", heading: "New order #SE-TEST · $92.49 from Alex Carter", bodyHtml: textToHtml("This is a test of the new-order alert. Real alerts list the items, totals and address.") });
    return { ok: await deliver(forced, { to, subject: `[TEST] ${fillTemplate(s.subject, vars)}`, html }) };
  }
  const saveTo = { ...forced };
  const kind = def.group === "RFQ" ? "rfq" : def.group === "RMA" ? "rma" : def.group === "B2B" ? "b2b" : "contact";
  if (kind === "contact") {
    const text = textFrom(s, vars);
    const html =
      def.audience === "team"
        ? letter({ label: "Contact form", kicker: "New message", heading: `Test message from Alex Carter`, bodyHtml: textToHtml("Test of the contact alert."), detailsHtml: detailsTable("Message", [["Name", "Alex Carter"], ["Email", to], ["Message", sample.message]]) })
        : letter({ label: "Message received", kicker: "We got your message", heading: text.heading || "Thanks for getting in touch", greeting: "Alex", bodyHtml: textToHtml(text.body || ""), detailsHtml: detailsTable("Your message", [["Subject", "Test message"], ["Message", sample.message]]), button: text.button ? { label: text.button, href: `${storeOrigin(STORE)}/shop` } : undefined });
    const subject = def.audience === "team" ? fillTemplate(s.subject, vars) : text.subject || "We've received your message";
    return { ok: await deliver(saveTo, { to, subject: `[TEST] ${subject}`, html }) };
  }
  if (def.audience === "customer") {
    const text = textFrom(s, vars);
    if (kind === "rfq") {
      const product = await findQuotedProduct(sample.partNumber);
      const r = renderRfqReceivedEmail(sample, product, text);
      return { ok: await deliver(saveTo, { to, subject: `[TEST] ${r.subject}`, html: r.html }) };
    }
    const site = storeOrigin(STORE);
    const html = letter({
      label: kind === "rma" ? "Return request" : "B2B inquiry",
      kicker: kind === "rma" ? "RMA received" : "Inquiry received",
      accent: kind === "rma" ? "#b45309" : "#2563eb",
      heading: text.heading || "",
      greeting: "Alex",
      bodyHtml: textToHtml(text.body || ""),
      detailsHtml: detailsTable("Your request", kind === "rma" ? [["Order / part", "SE-1234 · MA-SFP-1GB-TX"], ["Quantity", 1]] : [["Company", "Example Corp"]]),
      button: text.button ? { label: text.button, href: kind === "rma" ? `${site}/policies/return-policy` : `${site}/shop` } : undefined,
    });
    return { ok: await deliver(saveTo, { to, subject: `[TEST] ${text.subject || "Test"}`, html }) };
  }
  const html = letter({
    label: kind.toUpperCase(),
    kicker: `New ${kind.toUpperCase()}`,
    heading: `Test ${kind.toUpperCase()} alert from Alex Carter`,
    bodyHtml: textToHtml("This is a test of the team alert."),
    detailsHtml: detailsTable("Details", [["Name", "Alex Carter"], ["Email", to], ["Part number", sample.partNumber], ["Quantity", 12]]),
  });
  return { ok: await deliver(saveTo, { to, subject: `[TEST] ${fillTemplate(s.subject, vars)}`, html }) };
}
