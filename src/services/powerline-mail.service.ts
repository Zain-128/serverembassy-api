import nodemailer, { type Transporter } from "nodemailer";
import { MailAccount, MailEvent } from "../models/index.js";
import { AppError } from "../lib/errors.js";
import { openSecret, sealSecret } from "../lib/secretBox.js";
import { getMainTransporter, getSmtpConfig } from "./email.service.js";

/**
 * Power Line email, configured from its admin (Email settings): the mailboxes it
 * sends from, with their passwords (stored encrypted), and for each kind of email
 * which mailbox sends it and who on the team gets the alert.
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
  const notify = getSmtpConfig().notifyEmail;
  const desk = { quotes: rfq, returns: rma, orders: info, contact: info }[kind];
  const to = kind === "contact" ? [info, rfq, notify] : [desk, info, notify];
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
