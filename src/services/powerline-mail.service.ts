import nodemailer, { type Transporter } from "nodemailer";
import { MailAccount, MailEvent } from "../models/index.js";
import { AppError } from "../lib/errors.js";
import { openSecret, sealSecret } from "../lib/secretBox.js";
import {
  getMainTransporter,
  getSmtpConfig,
  sendContactAlert,
  sendOrderAlert,
  sendOrderStatusEmail,
  sendQuoteAlert,
  type PowerlineSample,
} from "./email.service.js";
import { fillTemplate } from "./store-mail.service.js";

/**
 * Power Line email, configured from its admin (Email settings): the mailboxes it
 * sends from, with their passwords (stored encrypted), and for each kind of email
 * which mailbox sends it, who on the team gets the alert, and the wording.
 *
 * An email goes out through the chosen mailbox. If that one has no password or its
 * login fails, through another Power Line mailbox, and last through the main SMTP
 * login (SMTP_* in the API env), so an alert is not lost over a wrong password.
 */

const STORE = "powerline";
const NAME = "Power Line Devices";
const EMAIL_RX = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

export const POWERLINE_MAIL_KINDS = ["quotes", "returns", "orders", "contact"] as const;
export type PowerlineMailKind = (typeof POWERLINE_MAIL_KINDS)[number];

const LABELS: Record<PowerlineMailKind, { label: string; description: string }> = {
  quotes: { label: "Quote requests (RFQ and B2B)", description: "The alert to your team and the confirmation to the customer." },
  returns: { label: "Return requests (RMA)", description: "The alert to your team and the confirmation to the customer." },
  orders: { label: "Orders", description: "The new order alert, the customer's order confirmation and status updates." },
  contact: { label: "Contact messages", description: "The alert to your team when someone uses the contact form." },
};

const unique = (list: string[]) => [...new Set(list.map((e) => e.trim().toLowerCase()).filter(Boolean))];

function defaultsFor(kind: PowerlineMailKind) {
  const rfq = process.env.POWERLINE_RFQ_EMAIL || "rfq@powerlinedevices.com";
  const rma = process.env.POWERLINE_RMA_EMAIL || "rma@powerlinedevices.com";
  const info = process.env.POWERLINE_ORDERS_EMAIL || "info@powerlinedevices.com";
  const desk = { quotes: rfq, returns: rma, orders: info, contact: info }[kind];
  const to = kind === "contact" ? [info, rfq] : [desk, info];
  return { fromEmail: desk.toLowerCase(), to: unique(to) };
}

// ── Which mailbox sends what ────────────────────────────────────────────────

export async function getRoutes() {
  const saved = new Map((await MailEvent.find({ store: STORE }).lean()).map((d) => [d.key, d]));
  return POWERLINE_MAIL_KINDS.map((key) => {
    const s = saved.get(key);
    const d = defaultsFor(key);
    return { key, ...LABELS[key], fromEmail: s?.fromEmail || d.fromEmail, to: s?.to?.length ? s.to : d.to };
  });
}

export async function routeFor(kind: PowerlineMailKind) {
  return (await getRoutes()).find((r) => r.key === kind)!;
}

export async function saveRoute(key: string, input: { fromEmail: string; to: string[] }) {
  const kind = POWERLINE_MAIL_KINDS.find((k) => k === key);
  if (!kind) throw new AppError(404, "Unknown email");
  const fromEmail = input.fromEmail.trim().toLowerCase();
  if (!EMAIL_RX.test(fromEmail)) throw new AppError(400, "Choose the mailbox it is sent from");
  const to = unique(input.to);
  if (!to.length) throw new AppError(400, "Add at least one email to send the alert to");
  const bad = to.find((e) => !EMAIL_RX.test(e));
  if (bad) throw new AppError(400, `"${bad}" is not a valid email address`);
  await MailEvent.findOneAndUpdate({ store: STORE, key: kind }, { $set: { store: STORE, key: kind, fromEmail, to } }, { upsert: true });
  return routeFor(kind);
}

// ── Mailboxes ───────────────────────────────────────────────────────────────

/** The password is never part of it, only whether there is one. */
function mapAccount(a: any) {
  return {
    id: String(a._id),
    email: a.email as string,
    fromName: a.fromName as string,
    username: (a.username || a.email) as string,
    hasPassword: Boolean(a.passwordEnc),
    host: a.host as string,
    port: a.port as number,
    lastTestAt: a.lastTestAt as Date | null,
    lastTestOk: a.lastTestOk as boolean | null,
    lastError: a.lastError as string,
  };
}

export async function listAccounts() {
  const docs = await MailAccount.find({ store: STORE }).sort({ email: 1 }).lean();
  // Every address the emails use shows up, even before it has its own entry.
  const known = new Set(docs.map((d) => d.email));
  const implied = unique((await getRoutes()).map((r) => r.fromEmail)).filter((e) => !known.has(e));
  return [
    ...docs.map(mapAccount),
    ...implied
      .sort()
      .map((email) => mapAccount({ _id: "", email, fromName: NAME, host: "", port: 465, lastTestAt: null, lastTestOk: null, lastError: "" })),
  ];
}

export type PowerlineAccountInput = {
  email: string;
  fromName?: string;
  username?: string;
  /** Plain text; "" or missing keeps the stored one, null removes it. */
  password?: string | null;
  host?: string;
  port?: number;
};

const hostFor = (a: { email: string; host?: string | null }) =>
  a.host || (/@(gmail|googlemail)\.com$/i.test(a.email) ? "smtp.gmail.com" : "smtp.hostinger.com");

export async function saveAccount(input: PowerlineAccountInput) {
  const email = input.email.trim().toLowerCase();
  if (!EMAIL_RX.test(email)) throw new AppError(400, "Enter a valid email address");
  const host = input.host?.trim() ?? "";
  const set: Record<string, unknown> = {
    store: STORE,
    email,
    fromName: input.fromName?.trim() || NAME,
    username: input.username?.trim() ?? "",
    host,
    port: input.port || 465,
    secure: (input.port || 465) === 465,
  };
  if (input.password === null) set.passwordEnc = "";
  else if (input.password) {
    // Google shows app passwords in groups of four; the spaces are not part of it.
    const isGoogle = hostFor({ email, host }) === "smtp.gmail.com";
    set.passwordEnc = sealSecret(isGoogle ? input.password.replace(/\s+/g, "") : input.password);
  }
  if (input.password !== undefined && input.password !== "") Object.assign(set, { lastTestAt: null, lastTestOk: null, lastError: "" });
  const doc = await MailAccount.findOneAndUpdate({ store: STORE, email }, { $set: set }, { upsert: true, new: true });
  return mapAccount(doc);
}

export async function deleteAccount(address: string) {
  const email = address.trim().toLowerCase();
  const inUse = (await getRoutes()).filter((r) => r.fromEmail === email);
  if (inUse.length) throw new AppError(400, `This mailbox still sends: ${inUse.map((r) => r.label).join(", ")}. Choose another mailbox for those first.`);
  await MailAccount.deleteOne({ store: STORE, email });
  return { ok: true };
}

function transportOf(a: any): Transporter {
  const port = a.port || 465;
  return nodemailer.createTransport({
    host: hostFor(a),
    port,
    secure: port === 465,
    requireTLS: port !== 465,
    auth: { user: a.username || a.email, pass: openSecret(a.passwordEnc) },
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 30_000,
  });
}

async function recordResult(id: unknown, error: string) {
  await MailAccount.updateOne({ _id: id }, { $set: { lastTestAt: new Date(), lastTestOk: !error, lastError: error } }).catch(() => {});
}

const reason = (err: unknown) => String((err as Error)?.message || err).slice(0, 300);

/** Logs in to the mailbox and, if `to` is given, sends a short test email from it. */
export async function testAccount(address: string, to?: string) {
  const a = await MailAccount.findOne({ store: STORE, email: address.trim().toLowerCase() }).lean();
  if (!a?.passwordEnc) throw new AppError(400, "Add this mailbox's password and save it first");
  let error = "";
  try {
    const transport = transportOf(a);
    await transport.verify();
    if (to) {
      await transport.sendMail({
        from: { name: a.fromName, address: a.email },
        to,
        subject: `Test email from ${NAME}`,
        text: `This is a test from ${a.email}, sent from the admin email settings. The mailbox login works.`,
      });
    }
  } catch (err) {
    error = reason(err);
  }
  await recordResult(a._id, error);
  if (error) throw new AppError(400, `The mail server refused it: ${error}`);
  return { ok: true };
}

// ── Sending ─────────────────────────────────────────────────────────────────

type Message = { to: string; replyTo?: string; subject: string; html: string };

/** Form input must not break a subject into several lines. */
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

export async function sendPowerlineMail(kind: PowerlineMailKind, msg: Message) {
  const mail = { ...msg, subject: oneLine(msg.subject) };
  const { fromEmail } = await routeFor(kind);
  const accounts = await MailAccount.find({ store: STORE, passwordEnc: { $ne: "" } }).sort({ email: 1 }).lean();
  accounts.sort((a, b) => Number(b.email === fromEmail) - Number(a.email === fromEmail));
  for (const a of accounts) {
    try {
      return await transportOf(a).sendMail({ ...mail, from: { name: a.fromName, address: a.email } });
    } catch (err) {
      // The recipient was refused, not our login: another mailbox would not change that.
      if ((err as { code?: string }).code === "EENVELOPE") throw err;
      console.error(`❌ [Email] Power Line mailbox ${a.email} could not send:`, reason(err));
      await recordResult(a._id, reason(err));
    }
  }
  const main = getMainTransporter();
  if (!main) throw new Error("No SMTP login is set up");
  return main.sendMail({ ...mail, from: { name: NAME, address: getSmtpConfig().user } });
}

/**
 * Sends the team alert, one email per recipient so a problem with one address does
 * not stop the others. Returns the addresses whose mail server accepted it.
 */
export async function alertTeam(kind: PowerlineMailKind, msg: Omit<Message, "to">): Promise<string[]> {
  const { to } = await routeFor(kind);
  const results = await Promise.allSettled(to.map((address) => sendPowerlineMail(kind, { ...msg, to: address })));
  results.forEach((r, i) => {
    if (r.status === "rejected") console.error(`❌ [Email] Power Line ${kind} alert to ${to[i]} failed:`, reason(r.reason));
  });
  const sent = to.filter((_, i) => results[i].status === "fulfilled");
  if (sent.length) console.log(`✅ [Email] Power Line ${kind} alert sent to ${sent.join(", ")}`);
  return sent;
}

// ── Wording ─────────────────────────────────────────────────────────────────

type TextFields = { subject: string; heading: string; body: string };
type TextDef = {
  key: string;
  kind: PowerlineMailKind;
  label: string;
  description: string;
  placeholders: string[];
  /** Team alerts have only a subject: the form's details are the rest of the email. */
  defaults: TextFields;
};

const CONFIRMATION_BODY = `Dear {{name}},\n\nThank you for contacting ${NAME}. Our team has your request and will reply by email.`;
const REQUEST_VARS = ["name", "firstName", "email", "company", "partNumber", "quantity", "requestType"];
const requestTexts = (kind: "quotes" | "returns"): TextDef[] => [
  {
    key: `${kind}_confirmation`,
    kind,
    label: "Customer confirmation",
    description: "The part number, quantity and your reply address are added below your text.",
    placeholders: REQUEST_VARS,
    defaults: { subject: `We received your {{requestType}} - ${NAME}`, heading: "We received your {{requestType}}", body: CONFIRMATION_BODY },
  },
  {
    key: `${kind}_alert`,
    kind,
    label: "Team alert",
    description: "Only the subject can be changed. The email lists everything the customer filled in.",
    placeholders: [...REQUEST_VARS, "summary"],
    defaults: { subject: "New {{requestType}}: {{summary}} - {{name}}", heading: "", body: "" },
  },
];

const TEXTS: TextDef[] = [
  ...requestTexts("quotes"),
  ...requestTexts("returns"),
  {
    key: "orders_confirmation",
    kind: "orders",
    label: "Order confirmation",
    description: "The items, totals and shipping address are added below your text.",
    placeholders: ["name", "firstName", "email", "orderNumber", "total"],
    defaults: {
      subject: `Order Confirmation #{{orderNumber}} - ${NAME}`,
      heading: "Order Confirmation",
      body: `Hello {{name}},\n\nWe have received your order on ${NAME} and our warehouse team is preparing your hardware for inspection and dispatch.`,
    },
  },
  {
    key: "orders_status",
    kind: "orders",
    label: "Order status update",
    description:
      "One wording for every status. Keep {{statusMessage}}: it becomes the right sentence for paid, dispatched, cancelled and so on. The greeting, order summary and tracking are added for you.",
    placeholders: ["name", "firstName", "orderNumber", "status", "statusSubject", "statusHeading", "statusMessage"],
    defaults: { subject: "{{statusSubject}} · Order #{{orderNumber}}", heading: "{{statusHeading}}", body: "{{statusMessage}}" },
  },
  {
    key: "orders_alert",
    kind: "orders",
    label: "Team alert",
    description: "Only the subject can be changed. The email lists the items, totals and address.",
    placeholders: ["name", "email", "orderNumber", "total"],
    defaults: { subject: "New order #{{orderNumber}}: {{total}} from {{name}}", heading: "", body: "" },
  },
  {
    key: "contact_alert",
    kind: "contact",
    label: "Team alert",
    description: "Only the subject can be changed. The email shows the customer's message.",
    placeholders: ["name", "email", "subject"],
    defaults: { subject: `New contact message: {{subject}} - ${NAME}`, heading: "", body: "" },
  },
];

function textDef(key: string) {
  const def = TEXTS.find((t) => t.key === key);
  if (!def) throw new AppError(404, "Unknown email");
  return def;
}

/** An empty field means the built-in wording. */
const withDefaults = (def: TextDef, t?: Partial<Record<keyof TextFields, string | null>> | null): TextFields => ({
  subject: t?.subject?.trim() || def.defaults.subject,
  heading: t?.heading?.trim() || def.defaults.heading,
  body: t?.body?.trim() || def.defaults.body,
});

export async function getTexts() {
  const saved = new Map((await MailEvent.find({ store: STORE }).lean()).map((d) => [d.key, d]));
  return TEXTS.map((def) => {
    const { defaults, ...rest } = def;
    return { ...rest, subjectOnly: !defaults.body, ...withDefaults(def, saved.get(def.key)), defaults };
  });
}

/** The wording of one email with its placeholders filled in, as plain text. */
export async function textFor(key: string, vars: Record<string, string | number | null | undefined>, sample?: PowerlineSample): Promise<TextFields> {
  const def = textDef(key);
  const source = sample?.key === key ? sample.draft : await MailEvent.findOne({ store: STORE, key }).lean();
  const t = withDefaults(def, source);
  return { subject: oneLine(fillTemplate(t.subject, vars)), heading: fillTemplate(t.heading, vars), body: fillTemplate(t.body, vars) };
}

function checkPlaceholders(def: TextDef, t: Partial<TextFields>) {
  for (const value of [t.subject, t.heading, t.body])
    for (const [whole, name] of (value ?? "").matchAll(/\{\{\s*([^{}]*?)\s*\}\}/g))
      if (!def.placeholders.includes(name)) throw new AppError(400, `${whole} is not available here. Use: ${def.placeholders.map((p) => `{{${p}}}`).join(" ")}`);
}

export async function saveText(key: string, input: Partial<TextFields>) {
  const def = textDef(key);
  checkPlaceholders(def, input);
  const set: Record<string, string> = { store: STORE, key };
  for (const f of ["subject", "heading", "body"] as const) {
    const value = (input[f] ?? "").trim();
    // The built-in wording is not stored, so a later improvement of it still applies.
    set[f] = !def.defaults[f] || value === def.defaults[f] ? "" : value;
  }
  await MailEvent.findOneAndUpdate({ store: STORE, key }, { $set: set }, { upsert: true });
  return { ok: true };
}

/** The finished email for made-up customer data, with the wording in the form. Nothing is sent. */
export async function previewText(key: string, draft: Partial<TextFields>) {
  const def = textDef(key);
  checkPlaceholders(def, draft);
  const sample: PowerlineSample = { key, draft };
  const person = { name: "Alex Carter", email: "alex@example.com", store: STORE, type: STORE };
  if (def.kind === "quotes" || def.kind === "returns") {
    await sendQuoteAlert(
      {
        ...person,
        kind: def.kind === "returns" ? "rma" : "rfq",
        phone: "+1 555 010 0000",
        company: "Example Corp",
        partNumber: "SAMPLE-PART",
        quantity: 12,
        message: "This is sample text, not a real request.",
      },
      sample,
    );
  } else if (def.kind === "contact") {
    await sendContactAlert({ ...person, subject: "Sample question", message: "This is sample text, not a real message." }, sample);
  } else if (key === "orders_status") {
    await sendOrderStatusEmail(
      {
        ...person,
        orderNumber: "SAMPLE",
        status: "shipped",
        statusLabel: "Shipped",
        customerName: person.name,
        total: 92.49,
        shipment: { carrier: "FedEx", service: "Ground", trackingNumber: "000000000000" },
      },
      sample,
    );
  } else {
    await sendOrderAlert(
      {
        ...person,
        orderNumber: "SAMPLE",
        subtotal: 92.49,
        total: 92.49,
        paymentMethod: "card",
        paymentStatus: "paid",
        shippingAddress: { firstName: "Alex", lastName: "Carter", streetAddress: "1 Example Street", city: "Example City", state: "FL", postalCode: "00000", country: "US" },
        items: [{ title: "Sample product", sku: "SAMPLE-PART", qty: 1, unitPrice: 92.49, lineTotal: 92.49 }],
      },
      sample,
    );
  }
  if (!sample.mail) throw new AppError(500, "Could not build the preview");
  return sample.mail;
}

export async function testText(key: string, draft: Partial<TextFields>, to: string) {
  const mail = await previewText(key, draft);
  try {
    await sendPowerlineMail(textDef(key).kind, { to, subject: `[TEST] ${mail.subject}`, html: mail.html });
  } catch (err) {
    throw new AppError(400, `The test email could not be sent: ${reason(err)}`);
  }
  return { ok: true };
}
