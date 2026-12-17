import nodemailer, { type Transporter } from "nodemailer";
import { productUrl, storeOrigin } from "../lib/product-seo.js";
import { Product } from "../models/index.js";
import { seUnitPrice } from "./se-pricing.service.js";

function getSmtpConfig() {
  // Mail settings come only from the environment: with no SMTP_USER/SMTP_PASS, emails are skipped.
  const host = process.env.SMTP_HOST || "";
  const port = Number(process.env.SMTP_PORT || 465);
  const secure = process.env.SMTP_SECURE === "false" ? false : port === 465;
  const user = process.env.SMTP_USER || "";
  const pass = process.env.SMTP_PASS || "";
  const from = process.env.SMTP_FROM || `"Power Line & Server Embassy" <${user}>`;
  const notifyEmail = process.env.NOTIFY_EMAIL || process.env.ADMIN_EMAIL || "info@360webcoders.com";

  return { host, port, secure, user, pass, from, notifyEmail };
}

let transporter: Transporter | null = null;

function getTransporter(): Transporter | null {
  const cfg = getSmtpConfig();
  if (!cfg.host || !cfg.user || !cfg.pass) return null;
  if (!transporter) {
    transporter = nodemailer.createTransport({
      host: cfg.host,
      port: cfg.port,
      secure: cfg.secure,
      auth: {
        user: cfg.user,
        pass: cfg.pass,
      },
    });
  }
  return transporter;
}

export function isPowerlineStore(store?: string, type?: string): boolean {
  const s = `${store || ""} ${type || ""}`.toLowerCase();
  if (s.includes("server") || s.includes("embassy") || s.includes("lucky") || s.includes("scoop")) {
    return false;
  }
  return true; // Defaults to Power Line Devices
}

function getStoreTitle(store?: string, type?: string): string {
  const s = `${store || ""} ${type || ""}`.toLowerCase();
  if (s.includes("server") || s.includes("embassy")) return "Server Embassy";
  if (s.includes("lucky") || s.includes("scoop")) return "Lucky Girl Scoop";
  return "Power Line Devices";
}

/** Admin-edited wording for an email (already filled in); missing parts keep the built-in text. */
export type MailText = { subject?: string; heading?: string; body?: string; button?: string };

/** Plain text from the admin to HTML: escaped, blank lines become paragraphs, single newlines <br>. */
export function textToHtml(text: string, pStyle = "font-size:15px;line-height:1.7;color:#475569"): string {
  return text
    .trim()
    .split(/\n\s*\n/)
    .map((para) => `<p style="${pStyle}">${escapeHtml(para.trim()).replace(/\n/g, "<br>")}</p>`)
    .join("");
}

/** Server Embassy RFQ emails come from this mailbox; customers are pointed to the sales mailbox. */
function seRfqEmail(): string {
  return (process.env.SERVEREMBASSY_RFQ_EMAIL || "rfq@serverembassy.com").trim();
}
function seSalesEmail(): string {
  return (process.env.SERVEREMBASSY_SALES_EMAIL || "sales@serverembassy.com").trim();
}

/** Server Embassy order emails (confirmation, status updates, new-order alerts) come from this mailbox. */
function seOrdersEmail(): string {
  return (process.env.SERVEREMBASSY_ORDERS_EMAIL || "orders@serverembassy.com").trim();
}

const PAYMENT_LABEL: Record<string, string> = {
  card: "Credit / debit card",
  ach: "ACH bank transfer",
  wire: "Wire transfer",
  bank: "Bank transfer",
  invoice: "Invoice",
  po: "Purchase order",
};

function formatCurrency(val?: number): string {
  if (typeof val !== "number" || isNaN(val)) return "$0.00";
  return `$${val.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/**
 * Send Admin Notification & Customer Acknowledgment on New Quote / RFQ
 * Power Line Devices queries are routed strictly to: RFQ@powerlinedevices.com
 */
export async function sendQuoteAlert(quote: {
  id?: string;
  _id?: unknown;
  name: string;
  email: string;
  phone?: string;
  company?: string;
  partNumber?: string;
  quantity?: number;
  targetPrice?: number;
  message?: string;
  status?: string;
  store?: string;
  type?: string;
  createdAt?: Date;
  kind?: string;
}) {
  // Server Embassy: sender, recipients and wording come from the admin email settings.
  if (!isPowerlineStore(quote.store, quote.type)) {
    return (await import("./store-mail.service.js")).sendQuoteEmails(quote);
  }
  const cfg = getSmtpConfig();
  const transport = getTransporter();
  if (!transport) {
    console.warn("⚠️ [Email] SMTP not configured. Skipping quote alert email.");
    return false;
  }

  const isPl = isPowerlineStore(quote.store, quote.type);
  const storeName = getStoreTitle(quote.store, quote.type);
  const quoteId = String(quote.id || quote._id || "N/A");
  const dateStr = new Date(quote.createdAt || Date.now()).toLocaleString("en-US", {
    dateStyle: "medium",
    timeStyle: "short",
  });

  // Dedicated Power Line RFQ mailbox
  const plRfqEmail = process.env.POWERLINE_RFQ_EMAIL || "RFQ@powerlinedevices.com";
  const adminRecipients = isPl
    ? Array.from(new Set([plRfqEmail, cfg.notifyEmail].filter(Boolean)))
    : Array.from(new Set([seRfqEmail(), cfg.notifyEmail].filter(Boolean)));
  const replyToCustomer = isPl ? plRfqEmail : seSalesEmail();
  const product = isPl ? null : await findQuotedProduct(quote.partNumber);

  const adminHtml = `
  <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 620px; margin: 0 auto; background: #ffffff; border: 1px solid #e2e8f0; border-radius: 12px; overflow: hidden;">
    <div style="background: #0f172a; padding: 24px 32px; color: #ffffff;">
      <span style="font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.1em; color: #38bdf8;">${storeName} Enterprise</span>
      <h2 style="margin: 6px 0 0; font-size: 22px; font-weight: 700;">New Quote / RFQ Submission</h2>
    </div>
    <div style="padding: 28px 32px;">
      <p style="font-size: 14px; color: #475569; margin: 0 0 20px;">A new inbound bulk-quote request has been submitted on <strong>${storeName}</strong>.</p>
      
      <table style="width: 100%; border-collapse: collapse; font-size: 14px;">
        <tr style="border-bottom: 1px solid #f1f5f9;">
          <td style="padding: 10px 0; color: #64748b; font-weight: 600; width: 140px;">Customer / Company:</td>
          <td style="padding: 10px 0; color: #0f172a; font-weight: 600;">${quote.name} ${quote.company ? `(${quote.company})` : ""}</td>
        </tr>
        <tr style="border-bottom: 1px solid #f1f5f9;">
          <td style="padding: 10px 0; color: #64748b; font-weight: 600;">Email:</td>
          <td style="padding: 10px 0; color: #0284c7;"><a href="mailto:${quote.email}" style="color: #0284c7; text-decoration: none;">${quote.email}</a></td>
        </tr>
        <tr style="border-bottom: 1px solid #f1f5f9;">
          <td style="padding: 10px 0; color: #64748b; font-weight: 600;">Phone:</td>
          <td style="padding: 10px 0; color: #0f172a;">${quote.phone || "Not provided"}</td>
        </tr>
        <tr style="border-bottom: 1px solid #f1f5f9;">
          <td style="padding: 10px 0; color: #64748b; font-weight: 600;">Part / SKU:</td>
          <td style="padding: 10px 0; color: #0f172a; font-family: monospace; font-weight: 700;">${quote.partNumber || "General Hardware Inquiry"}</td>
        </tr>${
          product
            ? `
        <tr style="border-bottom: 1px solid #f1f5f9;">
          <td style="padding: 10px 0; color: #64748b; font-weight: 600;">Product:</td>
          <td style="padding: 10px 0; color: #0f172a;"><a href="${product.url}" style="color: #0284c7; text-decoration: none;">${escapeHtml(product.title)}</a><br><span style="color:#64748b;font-size:12px">${product.price > 0 ? `List ${formatCurrency(product.price)} · ` : ""}${product.stock > 0 ? `${product.stock} in stock` : "Out of stock"}</span></td>
        </tr>`
            : ""
        }
        <tr style="border-bottom: 1px solid #f1f5f9;">
          <td style="padding: 10px 0; color: #64748b; font-weight: 600;">Requested Quantity:</td>
          <td style="padding: 10px 0; color: #0f172a; font-weight: 700;">${quote.quantity ?? "N/A"}</td>
        </tr>
        ${
          quote.targetPrice
            ? `
        <tr style="border-bottom: 1px solid #f1f5f9;">
          <td style="padding: 10px 0; color: #64748b; font-weight: 600;">Target Unit Price:</td>
          <td style="padding: 10px 0; color: #16a34a; font-weight: 700;">${formatCurrency(quote.targetPrice)}</td>
        </tr>`
            : ""
        }
        <tr>
          <td style="padding: 10px 0; color: #64748b; font-weight: 600; vertical-align: top;">Message:</td>
          <td style="padding: 10px 0; color: #334155; line-height: 1.5;">${quote.message || "No additional message."}</td>
        </tr>
      </table>

      <div style="margin-top: 24px; padding-top: 16px; border-top: 1px solid #e2e8f0; font-size: 12px; color: #94a3b8;">
        Submitted at ${dateStr} • Routed to: ${isPl ? plRfqEmail : cfg.notifyEmail}
      </div>
    </div>
  </div>`;

  const customerHtml = !isPl ? renderRfqReceivedEmail(quote, product).html : `
  <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 600px; margin: 0 auto; background: #ffffff; border: 1px solid #e2e8f0; border-radius: 12px; overflow: hidden;">
    <div style="background: #0066ff; padding: 24px 32px; color: #ffffff;">
      <h2 style="margin: 0; font-size: 20px; font-weight: 700;">Quote Request Received</h2>
      <p style="margin: 4px 0 0; font-size: 13px; opacity: 0.9;">${storeName} Enterprise Hardware Desk</p>
    </div>
    <div style="padding: 28px 32px;">
      <p style="font-size: 15px; color: #334155; line-height: 1.6; margin: 0 0 16px;">Dear ${quote.name},</p>
      <p style="font-size: 14px; color: #475569; line-height: 1.6; margin: 0 0 20px;">
        Thank you for contacting <strong>${storeName}</strong>. Our enterprise hardware procurement desk has received your Request for Quotation (RFQ) and is reviewing current availability and volume discount tiers.
      </p>

      <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; padding: 18px 20px; margin-bottom: 24px;">
        <div style="font-size: 13px; font-weight: 700; color: #0f172a; margin-bottom: 12px;">RFQ Summary</div>
        <div style="font-size: 13px; color: #475569; margin-bottom: 6px;"><strong>Part / SKU:</strong> ${quote.partNumber || "Hardware inquiry"}</div>
        <div style="font-size: 13px; color: #475569; margin-bottom: 6px;"><strong>Requested Quantity:</strong> ${quote.quantity ?? "N/A"}</div>
        ${quote.targetPrice ? `<div style="font-size: 13px; color: #475569; margin-bottom: 6px;"><strong>Target Price:</strong> ${formatCurrency(quote.targetPrice)}</div>` : ""}
      </div>

      <p style="font-size: 14px; color: #475569; line-height: 1.6; margin: 0 0 16px;">
        A dedicated account manager will be in touch with an official quotation within 1-2 business hours.
      </p>
      <p style="font-size: 14px; color: #475569; margin: 0;">
        Need immediate assistance? Reply directly to this email or reach our procurement desk at <strong><a href="mailto:${replyToCustomer}" style="color: #0066ff; text-decoration: none;">${replyToCustomer}</a></strong>.
      </p>
    </div>
    <div style="background: #f8fafc; padding: 14px 32px; font-size: 12px; color: #94a3b8; border-top: 1px solid #e2e8f0;">
      © ${new Date().getFullYear()} ${storeName}. All rights reserved.
    </div>
  </div>`;

  try {
    // 1. Send Alert to Admin / RFQ Mailbox
    await transport.sendMail({
      from: isPl ? `"${storeName} RFQ" <${cfg.user}>` : `"Server Embassy RFQ" <${seRfqEmail()}>`,
      to: adminRecipients,
      replyTo: `"${quote.name}" <${quote.email}>`,
      subject: `🚨 [New Quote / RFQ] ${quote.partNumber ? `${quote.partNumber} (Qty: ${quote.quantity ?? 1})` : "Hardware RFQ"} - ${quote.name}`,
      html: adminHtml,
    });

    // 2. Send Acknowledgment to Customer
    await transport.sendMail({
      from: isPl ? `"${storeName} Procurement" <${cfg.user}>` : `"Server Embassy RFQ" <${seRfqEmail()}>`,
      to: quote.email,
      replyTo: replyToCustomer,
      subject: isPl ? `We've received your quote request - ${storeName}` : renderRfqReceivedEmail(quote, product).subject,
      html: customerHtml,
    });

    console.log(`✅ [Email] Quote alert dispatched for ${quote.email} (Routed to: ${Array.isArray(adminRecipients) ? adminRecipients.join(", ") : adminRecipients})`);
    return true;
  } catch (err) {
    console.error("❌ [Email] Failed to send quote alert email:", err);
    return false;
  }
}

/**
 * Send Admin Alert & Customer Receipt on New Order
 * Power Line Devices orders are routed strictly to: info@powerlinedevices.com
 */
export async function sendOrderAlert(order: {
  orderNumber: string;
  email: string;
  store?: string;
  type?: string;
  subtotal: number;
  discount?: number;
  shippingCost?: number;
  shippingMethodCode?: string;
  shippingMethodName?: string;
  tax?: number;
  total: number;
  paymentMethod: string;
  paymentStatus: string;
  billingAddress?: any;
  shippingAddress?: any;
  items: Array<{
    title: string;
    sku?: string;
    qty: number;
    unitPrice: number;
    lineTotal: number;
    selectedOption?: string;
  }>;
  placedAt?: Date;
}) {
  const cfg = getSmtpConfig();
  const transport = getTransporter();
  if (!transport) {
    console.warn("⚠️ [Email] SMTP not configured. Skipping order alert email.");
    return false;
  }

  const isPl = isPowerlineStore(order.store, order.type);
  const storeName = getStoreTitle(order.store, order.type);

  // Dedicated Power Line Orders mailbox
  const plOrdersEmail = process.env.POWERLINE_ORDERS_EMAIL || "info@powerlinedevices.com";
  const adminRecipients = isPl
    ? Array.from(new Set([plOrdersEmail, cfg.notifyEmail].filter(Boolean)))
    : Array.from(new Set([seOrdersEmail(), cfg.notifyEmail].filter(Boolean)));
  const replyToCustomer = isPl ? plOrdersEmail : seOrdersEmail();

  const itemsRows = (order.items || [])
    .map(
      (item) => `
    <tr style="border-bottom: 1px solid #f1f5f9;">
      <td style="padding: 12px 0;">
        <div style="font-weight: 600; color: #0f172a; font-size: 14px;">${item.title}</div>
        ${item.sku ? `<div style="font-size: 12px; color: #64748b; font-family: monospace;">SKU: ${item.sku}</div>` : ""}
        ${item.selectedOption ? `<div style="font-size: 12px; color: #64748b;">Option: ${item.selectedOption}</div>` : ""}
      </td>
      <td style="padding: 12px 10px; text-align: center; color: #334155; font-size: 14px;">${item.qty}</td>
      <td style="padding: 12px 0; text-align: right; color: #0f172a; font-weight: 600; font-size: 14px;">${formatCurrency(item.lineTotal)}</td>
    </tr>`,
    )
    .join("");

  const shipping = order.shippingAddress || {};
  const customerName = `${shipping.firstName || ""} ${shipping.lastName || ""}`.trim() || order.email;

  const adminHtml = `
  <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 640px; margin: 0 auto; background: #ffffff; border: 1px solid #e2e8f0; border-radius: 12px; overflow: hidden;">
    <div style="background: #0f172a; padding: 24px 32px; color: #ffffff;">
      <span style="font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.1em; color: #10b981;">New Order Placed</span>
      <h2 style="margin: 6px 0 0; font-size: 22px; font-weight: 700;">Order #${order.orderNumber}</h2>
    </div>
    <div style="padding: 28px 32px;">
      <div style="display: flex; justify-content: space-between; margin-bottom: 24px; padding-bottom: 16px; border-bottom: 1px solid #e2e8f0;">
        <div>
          <div style="font-size: 12px; color: #64748b; font-weight: 600;">Customer</div>
          <div style="font-size: 15px; font-weight: 700; color: #0f172a;">${customerName}</div>
          <div style="font-size: 13px; color: #0284c7;"><a href="mailto:${order.email}" style="color: #0284c7; text-decoration: none;">${order.email}</a></div>
          ${shipping.phone ? `<div style="font-size: 13px; color: #475569;">${shipping.phone}</div>` : ""}
        </div>
        <div style="text-align: right;">
          <div style="font-size: 12px; color: #64748b; font-weight: 600;">Payment & Store</div>
          <div style="font-size: 14px; font-weight: 700; color: #0f172a;">${order.paymentMethod?.toUpperCase()} (${order.paymentStatus})</div>
          <div style="font-size: 13px; color: #64748b;">${storeName}</div>
        </div>
      </div>

      <table style="width: 100%; border-collapse: collapse; margin-bottom: 20px;">
        <thead>
          <tr style="border-bottom: 2px solid #e2e8f0; font-size: 12px; text-transform: uppercase; color: #64748b;">
            <th style="padding: 8px 0; text-align: left;">Item</th>
            <th style="padding: 8px 10px; text-align: center;">Qty</th>
            <th style="padding: 8px 0; text-align: right;">Total</th>
          </tr>
        </thead>
        <tbody>
          ${itemsRows}
        </tbody>
      </table>

      <div style="border-top: 2px solid #e2e8f0; padding-top: 14px; margin-bottom: 24px;">
        <div style="display: flex; justify-content: space-between; font-size: 13px; color: #475569; margin-bottom: 6px;">
          <span>Subtotal:</span>
          <span>${formatCurrency(order.subtotal)}</span>
        </div>
        ${order.discount ? `<div style="display: flex; justify-content: space-between; font-size: 13px; color: #16a34a; margin-bottom: 6px;"><span>Discount:</span><span>-${formatCurrency(order.discount)}</span></div>` : ""}
        <div style="display: flex; justify-content: space-between; font-size: 13px; color: #475569; margin-bottom: 6px;">
          <span>Shipping${order.shippingMethodName ? ` (${order.shippingMethodName})` : ""}:</span>
          <span>${order.shippingCost ? formatCurrency(order.shippingCost) : "FREE"}</span>
        </div>
        <div style="display: flex; justify-content: space-between; font-size: 18px; font-weight: 700; color: #0f172a; margin-top: 10px; padding-top: 10px; border-top: 1px solid #e2e8f0;">
          <span>Total:</span>
          <span style="color: #0284c7;">${formatCurrency(order.total)}</span>
        </div>
      </div>

      ${
        shipping.streetAddress || shipping.address
          ? `
      <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; padding: 16px; margin-bottom: 20px;">
        <div style="font-size: 12px; font-weight: 700; text-transform: uppercase; color: #64748b; margin-bottom: 6px;">Shipping Address</div>
        <div style="font-size: 13px; color: #0f172a; line-height: 1.5;">
          ${shipping.streetAddress || shipping.address}<br/>
          ${[shipping.city, shipping.state, shipping.postalCode].filter(Boolean).join(", ")}${[shipping.city, shipping.state, shipping.postalCode].some(Boolean) ? "<br/>" : ""}
          ${shipping.country || "United States"}
        </div>
      </div>`
          : ""
      }

      <div style="font-size: 12px; color: #94a3b8; text-align: center; border-top: 1px solid #f1f5f9; padding-top: 14px;">
        Order alert delivered to ${isPl ? plOrdersEmail : cfg.notifyEmail}
      </div>
    </div>
  </div>`;

  // Server Embassy: sender, recipients and wording come from the admin email settings.
  if (!isPl) {
    return (await import("./store-mail.service.js")).sendOrderEmails(order, adminHtml);
  }

  const customerHtml = isPl ? `
  <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 640px; margin: 0 auto; background: #ffffff; border: 1px solid #e2e8f0; border-radius: 12px; overflow: hidden;">
    <div style="background: #0066ff; padding: 24px 32px; color: #ffffff;">
      <h2 style="margin: 0; font-size: 22px; font-weight: 700;">Order Confirmation</h2>
      <p style="margin: 4px 0 0; font-size: 14px; opacity: 0.9;">Thank you for your order #${order.orderNumber}</p>
    </div>
    <div style="padding: 28px 32px;">
      <p style="font-size: 15px; color: #334155; line-height: 1.6; margin: 0 0 18px;">Hello ${customerName},</p>
      <p style="font-size: 14px; color: #475569; line-height: 1.6; margin: 0 0 24px;">
        We have received your order on <strong>${storeName}</strong> and our warehouse team is preparing your hardware for inspection and dispatch.
      </p>

      <table style="width: 100%; border-collapse: collapse; margin-bottom: 20px;">
        <thead>
          <tr style="border-bottom: 2px solid #e2e8f0; font-size: 12px; text-transform: uppercase; color: #64748b;">
            <th style="padding: 8px 0; text-align: left;">Item</th>
            <th style="padding: 8px 10px; text-align: center;">Qty</th>
            <th style="padding: 8px 0; text-align: right;">Total</th>
          </tr>
        </thead>
        <tbody>
          ${itemsRows}
        </tbody>
      </table>

      <div style="border-top: 2px solid #e2e8f0; padding-top: 14px; margin-bottom: 24px;">
        <div style="display: flex; justify-content: space-between; font-size: 13px; color: #475569; margin-bottom: 6px;">
          <span>Subtotal:</span>
          <span>${formatCurrency(order.subtotal)}</span>
        </div>
        ${order.discount ? `<div style="display: flex; justify-content: space-between; font-size: 13px; color: #16a34a; margin-bottom: 6px;"><span>Discount:</span><span>-${formatCurrency(order.discount)}</span></div>` : ""}
        <div style="display: flex; justify-content: space-between; font-size: 13px; color: #475569; margin-bottom: 6px;">
          <span>Shipping${order.shippingMethodName ? ` (${order.shippingMethodName})` : ""}:</span>
          <span>${order.shippingCost ? formatCurrency(order.shippingCost) : "FREE"}</span>
        </div>
        <div style="display: flex; justify-content: space-between; font-size: 18px; font-weight: 700; color: #0f172a; margin-top: 10px; padding-top: 10px; border-top: 1px solid #e2e8f0;">
          <span>Total:</span>
          <span style="color: #0066ff;">${formatCurrency(order.total)}</span>
        </div>
      </div>

      ${
        shipping.streetAddress || shipping.address
          ? `
      <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; padding: 16px; margin-bottom: 20px;">
        <div style="font-size: 12px; font-weight: 700; text-transform: uppercase; color: #64748b; margin-bottom: 6px;">Shipping Destination</div>
        <div style="font-size: 13px; color: #0f172a; line-height: 1.5;">
          ${shipping.streetAddress || shipping.address}<br/>
          ${[shipping.city, shipping.state, shipping.postalCode].filter(Boolean).join(", ")}${[shipping.city, shipping.state, shipping.postalCode].some(Boolean) ? "<br/>" : ""}
          ${shipping.country || "United States"}
        </div>
      </div>`
          : ""
      }

      <p style="font-size: 14px; color: #475569; margin: 0;">
        If you have any questions regarding your order or shipment tracking, reply directly to this email or reach us at <strong><a href="mailto:${replyToCustomer}" style="color: #0066ff; text-decoration: none;">${replyToCustomer}</a></strong>.
      </p>
    </div>
    <div style="background: #f8fafc; padding: 14px 32px; font-size: 12px; color: #94a3b8; border-top: 1px solid #e2e8f0;">
      © ${new Date().getFullYear()} ${storeName}. All rights reserved.
    </div>
  </div>` : renderOrderConfirmationEmail(order).html;

  try {
    // 1. Send Alert to Operations / Orders Mailbox
    await transport.sendMail({
      from: isPl ? `"${storeName} Orders" <${cfg.user}>` : `"Server Embassy Orders" <${seOrdersEmail()}>`,
      to: adminRecipients,
      replyTo: `"${customerName}" <${order.email}>`,
      subject: `📦 [New Order #${order.orderNumber}] ${formatCurrency(order.total)} from ${customerName}`,
      html: adminHtml,
    });

    // 2. Send Receipt to Customer
    await transport.sendMail({
      from: isPl ? `"${storeName}" <${cfg.user}>` : `"Server Embassy" <${seOrdersEmail()}>`,
      to: order.email,
      replyTo: replyToCustomer,
      subject: isPl ? `Order Confirmation #${order.orderNumber} - ${storeName}` : renderOrderConfirmationEmail(order).subject,
      html: customerHtml,
    });

    console.log(`✅ [Email] Order notifications sent for #${order.orderNumber} to ${order.email} (Routed to: ${Array.isArray(adminRecipients) ? adminRecipients.join(", ") : adminRecipients})`);
    return true;
  } catch (err) {
    console.error(`❌ [Email] Failed to send order notification for #${order.orderNumber}:`, err);
    return false;
  }
}

/**
 * Send Contact Message Alert
 * Power Line Devices:
 * - Quote/RFQ inquiries routed to: RFQ@powerlinedevices.com
 * - Order/General inquiries routed to: info@powerlinedevices.com
 */
export async function sendContactAlert(contact: {
  name: string;
  email: string;
  subject?: string;
  message: string;
  store?: string;
  type?: string;
}) {
  if (!isPowerlineStore(contact.store, contact.type)) {
    return (await import("./store-mail.service.js")).sendContactEmails(contact);
  }
  const cfg = getSmtpConfig();
  const transport = getTransporter();
  if (!transport) return false;

  const isPl = isPowerlineStore(contact.store, contact.type);
  const storeName = getStoreTitle(contact.store, contact.type);

  let targetRecipient: string | string[] = cfg.notifyEmail;
  if (isPl) {
    const isRfq = /quote|rfq|bulk|pricing|part|volume/i.test(`${contact.subject || ""} ${contact.message || ""}`);
    const plRfqEmail = process.env.POWERLINE_RFQ_EMAIL || "RFQ@powerlinedevices.com";
    const plOrdersEmail = process.env.POWERLINE_ORDERS_EMAIL || "info@powerlinedevices.com";
    const primary = isRfq ? plRfqEmail : plOrdersEmail;
    targetRecipient = Array.from(new Set([primary, cfg.notifyEmail].filter(Boolean)));
  }

  const html = `
  <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 600px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 8px; overflow: hidden;">
    <div style="background: #0f172a; padding: 20px; color: #ffffff;">
      <h3 style="margin: 0;">New Contact Form Message - ${storeName}</h3>
    </div>
    <div style="padding: 24px;">
      <p><strong>From:</strong> ${contact.name} (<a href="mailto:${contact.email}">${contact.email}</a>)</p>
      ${contact.subject ? `<p><strong>Subject:</strong> ${contact.subject}</p>` : ""}
      <div style="margin-top: 16px; padding: 12px; background: #f8fafc; border-radius: 6px; font-size: 14px; line-height: 1.6;">
        ${contact.message.replace(/\n/g, "<br>")}
      </div>
      <div style="margin-top: 20px; font-size: 12px; color: #94a3b8; border-top: 1px solid #f1f5f9; padding-top: 10px;">
        Routed to: ${Array.isArray(targetRecipient) ? targetRecipient.join(", ") : targetRecipient}
      </div>
    </div>
  </div>`;

  try {
    await transport.sendMail({
      from: `"${storeName} Contact" <${cfg.user}>`,
      to: targetRecipient,
      replyTo: `"${contact.name}" <${contact.email}>`,
      subject: `💬 [Contact Form] ${contact.subject || `Message from ${contact.name}`} - ${storeName}`,
      html,
    });
    console.log(`✅ [Email] Contact message routed to ${Array.isArray(targetRecipient) ? targetRecipient.join(", ") : targetRecipient}`);
    return true;
  } catch (err) {
    console.error("❌ [Email] Failed to send contact message email:", err);
    return false;
  }
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

const STATUS_EMAIL_COPY: Record<string, { subject: string; heading: string; body: string }> = {
  payment_pending: {
    subject: "We're waiting for your payment",
    heading: "Awaiting payment",
    body: "Your order is reserved. We'll start preparing it as soon as your payment clears. Bank transfers and ACH payments usually take 1 to 3 business days.",
  },
  payment_received: {
    subject: "Payment received",
    heading: "Payment received",
    body: "Thank you. We've received your payment and your order is now in our fulfilment queue.",
  },
  processing: {
    subject: "Your order is being prepared",
    heading: "Your order is being prepared",
    body: "Our warehouse team is picking, inspecting and packing your hardware. We'll email you the tracking details as soon as it's dispatched.",
  },
  dispatched: {
    subject: "Your order has been dispatched",
    heading: "Your order has been dispatched",
    body: "Your order has been packed and handed to the carrier. Use the tracking details below to follow it. Tracking can take a few hours to show the first scan.",
  },
  shipped: {
    subject: "Your order is on its way",
    heading: "Your order is on its way",
    body: "Your package is in transit with the carrier. You can follow it with the tracking details below.",
  },
  completed: {
    subject: "Your order is complete",
    heading: "Order completed",
    body: "Your order has been delivered and is now complete. Thank you for choosing us. If anything isn't right, reply to this email and our team will help.",
  },
  cancelled: {
    subject: "Your order has been cancelled",
    heading: "Order cancelled",
    body: "Your order has been cancelled. If you were charged, any refund is sent back to your original payment method. Reply to this email if you have questions.",
  },
  refunded: {
    subject: "Your refund has been issued",
    heading: "Refund issued",
    body: "We've issued a refund to your original payment method. It usually appears within 7 to 10 business days, depending on your bank.",
  },
};

/** The built-in text of a status email (what {{statusMessage}} stands for in the admin settings). */
export function statusMessageFor(status: string): string {
  return (STATUS_EMAIL_COPY[status]?.body ?? "").replace(/&#39;/g, "'");
}

/** Accent colour, kicker and the status-specific summary line for each status email. */
const STATUS_EMAIL_STYLE: Record<string, { accent: string; kicker: string; row?: [string, string] }> = {
  payment_pending: { accent: "#b45309", kicker: "Payment pending", row: ["Payment status", "Pending"] },
  payment_received: { accent: "#15803d", kicker: "Payment received", row: ["Payment status", "Confirmed"] },
  processing: { accent: "#2563eb", kicker: "Processing", row: ["Order status", "Processing"] },
  dispatched: { accent: "#7c3aed", kicker: "Dispatched" },
  shipped: { accent: "#0369a1", kicker: "Shipped" },
  completed: { accent: "#15803d", kicker: "Order completed" },
  cancelled: { accent: "#b91c1c", kicker: "Cancelled", row: ["Order status", "Cancelled"] },
  refunded: { accent: "#475569", kicker: "Refunded", row: ["Refund status", "Issued"] },
};

function emailDate(d = new Date()): string {
  return d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "America/New_York" });
}

export type OrderStatusEmailInput = {
  orderNumber: string;
  email: string;
  store?: string;
  type?: string;
  status: string;
  statusLabel: string;
  customerName?: string;
  note?: string;
  total?: number;
  shipment?: { carrier: string; service?: string; trackingNumber: string; trackingUrl?: string };
};

/** Customer email for an order status change, with tracking details when there's a shipment. */
export async function sendOrderStatusEmail(input: OrderStatusEmailInput): Promise<boolean> {
  if (!isPowerlineStore(input.store, input.type)) {
    return (await import("./store-mail.service.js")).sendOrderStatus(input);
  }
  const transport = getTransporter();
  const rendered = renderOrderStatusEmail(input);
  if (!rendered || !transport) {
    if (!transport) console.warn("⚠️ [Email] SMTP not configured. Skipping order status email.");
    return false;
  }
  const cfg = getSmtpConfig();
  const storeName = getStoreTitle(input.store, input.type);
  const isPl = isPowerlineStore(input.store, input.type);
  try {
    await transport.sendMail({
      from: isPl ? `"${storeName}" <${cfg.user}>` : `"Server Embassy" <${seOrdersEmail()}>`,
      to: input.email,
      replyTo: isPl ? cfg.notifyEmail : seOrdersEmail(),
      subject: rendered.subject,
      html: rendered.html,
    });
    console.log(`✅ [Email] Status "${input.status}" email sent for #${input.orderNumber}`);
    return true;
  } catch (err) {
    console.error(`❌ [Email] Status email failed for #${input.orderNumber}:`, err);
    return false;
  }
}

/** Subject and HTML of an order status email, or null for a status that sends none. */
export function renderOrderStatusEmail(input: OrderStatusEmailInput, text: MailText = {}): { subject: string; html: string } | null {
  const copy = STATUS_EMAIL_COPY[input.status];
  if (!copy) return null;
  const cfg = getSmtpConfig();
  const storeName = getStoreTitle(input.store, input.type);
  const site = storeOrigin(isPowerlineStore(input.store, input.type) ? "powerline" : "serverembassy");
  const replyTo = isPowerlineStore(input.store, input.type) ? cfg.notifyEmail : seOrdersEmail();
  const style = STATUS_EMAIL_STYLE[input.status] ?? { accent: "#142238", kicker: input.statusLabel };
  const name = escapeHtml(input.customerName?.trim() || "there");
  const s = input.shipment;
  const orderNo = escapeHtml(input.orderNumber);

  const rows: [string, string, boolean?][] = [["Order number", `#${orderNo}`]];
  if (typeof input.total === "number" && input.total > 0) rows.push(["Total amount", `<strong>${formatCurrency(input.total)}</strong>`]);
  if (style.row) rows.push([style.row[0], style.row[1], true]);
  if (input.status === "dispatched") rows.push(["Dispatch date", emailDate(), true]);
  if (input.status === "completed") rows.push(["Completion date", emailDate(), true]);
  if (s) {
    rows.push(["Courier", `${escapeHtml(s.carrier)}${s.service ? ` ${escapeHtml(s.service)}` : ""}`]);
    rows.push(["Tracking number", escapeHtml(s.trackingNumber), true]);
  }
  const rowsHtml = rows
    .map(
      ([label, value, accent]) =>
        `<tr><td style="padding:8px 0;color:#64748b">${label}</td><td align="right" style="padding:8px 0;${accent ? `color:${style.accent};font-weight:bold` : ""}">${value}</td></tr>`,
    )
    .join("");

  const cta =
    s?.trackingUrl && (input.status === "dispatched" || input.status === "shipped")
      ? { label: "Track Shipment", href: s.trackingUrl }
      : input.status === "completed"
        ? { label: "Shop Again", href: site }
        : { label: "View Order", href: `${site}/account` };

  const noteHtml = input.note?.trim()
    ? `<p style="font-size:14px;color:#334155;line-height:1.6;margin:0 0 24px;padding:12px 14px;border-left:3px solid ${style.accent};background:#f8fafc">${escapeHtml(input.note.trim())}</p>`
    : "";

  const brand = escapeHtml(storeName.toUpperCase());
  const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0;padding:0;background:#f1f5f9">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f1f5f9;font-family:Arial,Helvetica,sans-serif;color:#172033"><tr><td align="center" style="padding:24px 10px">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:600px;background:#ffffff;border:1px solid #e2e8f0;border-radius:12px;overflow:hidden">
<tr><td align="center" style="background:#142238;color:#ffffff;padding:26px"><strong style="font-size:23px;letter-spacing:2px">${brand}</strong><div style="font-size:11px;color:#cbd5e1;margin-top:8px;letter-spacing:2px">ORDER NOTIFICATION</div></td></tr>
<tr><td style="height:5px;line-height:5px;font-size:0;background:${style.accent}">&nbsp;</td></tr>
<tr><td style="padding:30px">
<div style="font-size:12px;font-weight:bold;color:${style.accent};letter-spacing:1.5px;text-transform:uppercase">${escapeHtml(style.kicker)}</div>
<h1 style="font-size:28px;line-height:1.2;margin:10px 0 8px;color:#172033">${text.heading ? escapeHtml(text.heading) : copy.heading}</h1>
<div style="color:#64748b;font-size:14px">Order #${orderNo}</div>
<p style="margin:28px 0 0;font-size:15px">Dear ${name},</p>
${text.body ? textToHtml(text.body) : `<p style="font-size:15px;line-height:1.7;color:#475569">${copy.body}</p>`}
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;margin:24px 0"><tr><td style="padding:18px"><strong style="font-size:15px">Order summary</strong><table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="font-size:14px;margin-top:12px">${rowsHtml}</table></td></tr></table>
${noteHtml}
<table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr><td align="center" bgcolor="#142238" style="border-radius:6px"><a href="${escapeHtml(cta.href)}" style="display:block;padding:15px;color:#ffffff;text-decoration:none;font-weight:bold">${text.button && cta.label === "View Order" ? escapeHtml(text.button) : cta.label}</a></td></tr></table>
<p style="font-size:13px;color:#64748b;line-height:1.6;margin-top:24px">Need assistance? Reply to this email or contact <a href="mailto:${escapeHtml(replyTo)}" style="color:#142238">our support team</a>.</p>
</td></tr>
<tr><td align="center" style="background:#f8fafc;border-top:1px solid #e2e8f0;padding:22px;color:#64748b;font-size:12px;line-height:1.7">${escapeHtml(storeName)} · <a href="${site}" style="color:#475569">Visit website</a><br>© ${new Date().getFullYear()} ${escapeHtml(storeName)}. This is an automated order notification.</td></tr>
</table></td></tr></table></body></html>`;

  return { subject: text.subject || `${copy.subject} · Order #${input.orderNumber}`, html };
}

/** Send one email with the store's SMTP settings. False when SMTP is not configured or sending fails. */
export async function sendEmail(opts: { to: string; subject: string; html: string; fromName: string; replyTo?: string }): Promise<boolean> {
  const transport = getTransporter();
  if (!transport) {
    console.warn("⚠️ [Email] SMTP not configured. Skipping email:", opts.subject);
    return false;
  }
  const cfg = getSmtpConfig();
  try {
    await transport.sendMail({
      from: `"${opts.fromName.replace(/"/g, "")}" <${cfg.user}>`,
      to: opts.to,
      replyTo: opts.replyTo || cfg.notifyEmail,
      subject: opts.subject,
      html: opts.html,
    });
    return true;
  } catch (err) {
    console.error(`❌ [Email] "${opts.subject}" failed:`, err);
    return false;
  }
}

export { escapeHtml, formatCurrency, getTransporter as getMainTransporter, getSmtpConfig };

type ConfirmationOrder = Parameters<typeof sendOrderAlert>[0];

/**
 * Server Embassy order confirmation for the customer, in the same letterhead as
 * the order status emails: navy header, accent bar, items, totals (with tax),
 * shipping address, payment and a View Order button.
 */
export function renderOrderConfirmationEmail(order: ConfirmationOrder, text: MailText = {}): { subject: string; html: string } {
  const site = storeOrigin("serverembassy");
  const ship = order.shippingAddress || {};
  const first = escapeHtml(String(ship.firstName || "").trim() || "there");
  const fullName = `${ship.firstName || ""} ${ship.lastName || ""}`.trim();
  const method = String(order.paymentMethod || "").toLowerCase();
  const paid = order.paymentStatus === "paid";
  const accent = "#2563eb";
  const placed = (order.placedAt ? new Date(order.placedAt) : new Date()).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "America/New_York",
  });

  const intro = paid
    ? "Thank you for your order. We've received your payment, and our warehouse team is now inspecting and packing your hardware. We'll email you the tracking details as soon as it ships."
    : method === "ach"
      ? "Thank you for your order. Your ACH payment is processing, which usually takes 1 to 3 business days. We're preparing your order in the meantime and will email you the tracking details as soon as it ships."
      : method === "wire" || method === "bank"
        ? "Thank you for your order. It's reserved for you: please complete your wire transfer using the instructions from checkout, quoting your order number. We'll start preparing it as soon as the payment clears."
        : "Thank you for your order. We've received it and our team will be in touch shortly with the next steps.";

  const itemRows = (order.items || [])
    .map(
      (i) => `<tr>
<td style="padding:12px 0;border-bottom:1px solid #eef1f5;vertical-align:top">
  <div style="font-size:14px;font-weight:bold;color:#172033;line-height:1.4">${escapeHtml(i.title)}</div>
  ${i.sku ? `<div style="font-size:12px;color:#64748b;font-family:Menlo,Consolas,monospace;margin-top:3px">SKU: ${escapeHtml(i.sku)}</div>` : ""}
  ${i.selectedOption ? `<div style="font-size:12px;color:#64748b;margin-top:2px">${escapeHtml(i.selectedOption)}</div>` : ""}
  <div style="font-size:12px;color:#64748b;margin-top:3px">${i.qty} × ${formatCurrency(i.unitPrice)}</div>
</td>
<td align="right" style="padding:12px 0 12px 12px;border-bottom:1px solid #eef1f5;vertical-align:top;font-size:14px;font-weight:bold;color:#172033;white-space:nowrap">${formatCurrency(i.lineTotal)}</td>
</tr>`,
    )
    .join("");

  const row = (label: string, value: string, extra = "") =>
    `<tr><td style="padding:6px 0;color:#64748b;font-size:14px">${label}</td><td align="right" style="padding:6px 0;font-size:14px;color:#172033;${extra}">${value}</td></tr>`;
  const shippingLabel = order.shippingMethodName
    ? `Shipping <span style="color:#94a3b8">(${escapeHtml(order.shippingMethodName)})</span>`
    : "Shipping";
  const totals = [
    row("Subtotal", formatCurrency(order.subtotal)),
    order.discount ? row("Discount", `−${formatCurrency(order.discount)}`, "color:#15803d") : "",
    row(shippingLabel, order.shippingCost ? formatCurrency(order.shippingCost) : "FREE", order.shippingCost ? "" : "color:#15803d;font-weight:bold"),
    row("Tax", formatCurrency(order.tax ?? 0)),
  ].join("");

  const addressLines = [
    fullName,
    ship.company,
    ship.streetAddress || ship.address,
    [ship.city, [ship.state, ship.postalCode].filter(Boolean).join(" ")].filter(Boolean).join(", "),
    ship.country,
  ]
    .filter((l) => l && String(l).trim())
    .map((l) => escapeHtml(String(l)))
    .join("<br>");

  const paymentLabel = PAYMENT_LABEL[method] || escapeHtml(order.paymentMethod || "—");
  const paymentState = paid
    ? `<span style="color:#15803d;font-weight:bold">Paid</span>`
    : method === "ach"
      ? `<span style="color:#b45309;font-weight:bold">Processing</span>`
      : `<span style="color:#b45309;font-weight:bold">Awaiting payment</span>`;
  const support = seOrdersEmail();

  const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0;padding:0;background:#f1f5f9">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f1f5f9;font-family:Arial,Helvetica,sans-serif;color:#172033"><tr><td align="center" style="padding:24px 10px">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:600px;background:#ffffff;border:1px solid #e2e8f0;border-radius:12px;overflow:hidden">
<tr><td align="center" style="background:#142238;color:#ffffff;padding:26px"><strong style="font-size:23px;letter-spacing:2px">SERVER EMBASSY</strong><div style="font-size:11px;color:#cbd5e1;margin-top:8px;letter-spacing:2px">ORDER CONFIRMATION</div></td></tr>
<tr><td style="height:5px;line-height:5px;font-size:0;background:${accent}">&nbsp;</td></tr>
<tr><td style="padding:30px">
<div style="font-size:12px;font-weight:bold;color:${accent};letter-spacing:1.5px">ORDER CONFIRMED</div>
<h1 style="font-size:28px;line-height:1.2;margin:10px 0 8px;color:#172033">${escapeHtml(text.heading || "Thank you for your order")}</h1>
<div style="color:#64748b;font-size:14px">Order #${escapeHtml(order.orderNumber)} · placed ${placed}</div>
<p style="margin:28px 0 0;font-size:15px">Dear ${first},</p>
${text.body ? textToHtml(text.body) : `<p style="font-size:15px;line-height:1.7;color:#475569">${intro}</p>`}
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border:1px solid #e2e8f0;border-radius:8px;margin:24px 0 0"><tr><td style="padding:6px 18px 14px">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0">
<tr><td style="padding:12px 0 6px;font-size:12px;font-weight:bold;color:#64748b;letter-spacing:1px;border-bottom:1px solid #e2e8f0">ITEMS</td><td align="right" style="padding:12px 0 6px;font-size:12px;font-weight:bold;color:#64748b;letter-spacing:1px;border-bottom:1px solid #e2e8f0">AMOUNT</td></tr>
${itemRows}
</table>
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin-top:8px">${totals}
<tr><td style="padding:12px 0 4px;border-top:1px solid #e2e8f0;font-size:17px;font-weight:bold;color:#172033">Total</td><td align="right" style="padding:12px 0 4px;border-top:1px solid #e2e8f0;font-size:20px;font-weight:bold;color:${accent}">${formatCurrency(order.total)}</td></tr>
</table>
</td></tr></table>
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:16px 0 24px"><tr>
<td valign="top" width="50%" style="padding-right:8px"><table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px"><tr><td style="padding:16px">
<div style="font-size:12px;font-weight:bold;color:#64748b;letter-spacing:1px;margin-bottom:8px">SHIPPING TO</div>
<div style="font-size:14px;line-height:1.6;color:#172033">${addressLines || "—"}</div>
</td></tr></table></td>
<td valign="top" width="50%" style="padding-left:8px"><table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px"><tr><td style="padding:16px">
<div style="font-size:12px;font-weight:bold;color:#64748b;letter-spacing:1px;margin-bottom:8px">PAYMENT</div>
<div style="font-size:14px;line-height:1.6;color:#172033">${paymentLabel}<br>${paymentState}</div>
</td></tr></table></td>
</tr></table>
<table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr><td align="center" bgcolor="#142238" style="border-radius:6px"><a href="${site}/account" style="display:block;padding:15px;color:#ffffff;text-decoration:none;font-weight:bold">${escapeHtml(text.button || "View Order")}</a></td></tr></table>
<p style="font-size:13px;color:#64748b;line-height:1.6;margin-top:24px">Questions about your order? Reply to this email or write to <a href="mailto:${support}" style="color:#142238">${support}</a>. You can also call us at +1 (727) 214-2001.</p>
</td></tr>
<tr><td align="center" style="background:#f8fafc;border-top:1px solid #e2e8f0;padding:22px;color:#64748b;font-size:12px;line-height:1.7">Server Embassy LLC · 7901 4th St. N Ste 300, St. Petersburg, FL 33702 · <a href="${site}" style="color:#475569">Visit website</a><br>© ${new Date().getFullYear()} Server Embassy. This is an automated order notification.</td></tr>
</table></td></tr></table></body></html>`;

  return { subject: text.subject || `Order Confirmation #${order.orderNumber} · Server Embassy`, html };
}

export type QuotedProduct = { title: string; sku: string; url: string; image: string; price: number; condition: string; stock: number };

/** The catalog product an RFQ's part number refers to (by SKU or MPN), if any. */
export async function findQuotedProduct(partNumber?: string): Promise<QuotedProduct | null> {
  const pn = String(partNumber || "").trim();
  if (!pn || pn.length > 80 || /^(PO#|CFG-|B2B )/i.test(pn)) return null;
  try {
    const rx = new RegExp(`^${pn.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i");
    const p = await Product.findOne({ $or: [{ sku: rx }, { mpn: rx }], status: "published" })
      .select("title sku slug images price sePrice condition stock")
      .lean();
    if (!p) return null;
    const imgs = (p.images ?? []) as Array<{ url?: string; isPrimary?: boolean }>;
    const image = (imgs.find((i) => i.isPrimary) ?? imgs[0])?.url ?? "";
    const condition: Record<string, string> = { new: "New", certified_refurbished: "Refurbished", used: "Used" };
    return {
      title: p.title,
      sku: p.sku,
      url: productUrl(p.slug, "serverembassy"),
      image: /^https:\/\//.test(image) ? image : "",
      // Only Server Embassy RFQs look a product up.
      price: seUnitPrice(p),
      condition: condition[String(p.condition)] ?? "",
      stock: Number(p.stock) || 0,
    };
  } catch (err) {
    console.error("RFQ product lookup failed:", err);
    return null;
  }
}

type RfqForEmail = Parameters<typeof sendQuoteAlert>[0];

/**
 * Server Embassy RFQ acknowledgement for the customer: the product they asked
 * about (photo, title, SKU, condition, link), their request, what happens next,
 * and the sales desk (sales@serverembassy.com) to reach.
 */
export function renderRfqReceivedEmail(quote: RfqForEmail, product: QuotedProduct | null, text: MailText = {}): { subject: string; html: string } {
  const site = storeOrigin("serverembassy");
  const sales = seSalesEmail();
  const accent = "#2563eb";
  const first = escapeHtml(String(quote.name || "").trim().split(/\s+/)[0] || "there");
  const pn = String(quote.partNumber || "").trim();
  const row = (label: string, value: string) =>
    `<tr><td style="padding:7px 0;color:#64748b;font-size:14px;vertical-align:top;width:42%">${label}</td><td align="right" style="padding:7px 0;font-size:14px;color:#172033;font-weight:bold">${value}</td></tr>`;
  const rows = [
    pn ? row("Part number", `<span style="font-family:Menlo,Consolas,monospace">${escapeHtml(pn)}</span>`) : "",
    row("Quantity", String(quote.quantity ?? 1)),
    quote.targetPrice ? row("Target price", formatCurrency(quote.targetPrice)) : "",
    quote.company ? row("Company", escapeHtml(quote.company)) : "",
  ].join("");

  const productCard = product
    ? `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border:1px solid #e2e8f0;border-radius:8px;margin:24px 0 0"><tr>
${product.image ? `<td width="110" valign="top" style="padding:16px 0 16px 16px"><a href="${product.url}"><img src="${escapeHtml(product.image)}" width="96" height="96" alt="" style="display:block;width:96px;height:96px;object-fit:contain;border:1px solid #eef1f5;border-radius:8px;background:#ffffff"></a></td>` : ""}
<td valign="top" style="padding:16px">
<div style="font-size:12px;font-weight:bold;color:#64748b;letter-spacing:1px">PRODUCT</div>
<a href="${product.url}" style="display:block;margin-top:6px;font-size:15px;font-weight:bold;line-height:1.4;color:#172033;text-decoration:none">${escapeHtml(product.title)}</a>
<div style="margin-top:6px;font-size:12px;color:#64748b;font-family:Menlo,Consolas,monospace">SKU: ${escapeHtml(product.sku)}</div>
<div style="margin-top:4px;font-size:13px;color:#475569">${[product.condition, product.stock > 0 ? "In stock" : "Available on order"].filter(Boolean).join(" · ")}</div>
</td></tr></table>`
    : "";

  const message = quote.message?.trim() && !/^Bulk Quote Request for /.test(quote.message.trim())
    ? `<p style="font-size:14px;color:#334155;line-height:1.6;margin:16px 0 0;padding:12px 14px;border-left:3px solid ${accent};background:#f8fafc">${escapeHtml(quote.message.trim()).replace(/\n/g, "<br>")}</p>`
    : "";

  const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0;padding:0;background:#f1f5f9">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f1f5f9;font-family:Arial,Helvetica,sans-serif;color:#172033"><tr><td align="center" style="padding:24px 10px">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:600px;background:#ffffff;border:1px solid #e2e8f0;border-radius:12px;overflow:hidden">
<tr><td align="center" style="background:#142238;color:#ffffff;padding:26px"><strong style="font-size:23px;letter-spacing:2px">SERVER EMBASSY</strong><div style="font-size:11px;color:#cbd5e1;margin-top:8px;letter-spacing:2px">QUOTE REQUEST</div></td></tr>
<tr><td style="height:5px;line-height:5px;font-size:0;background:${accent}">&nbsp;</td></tr>
<tr><td style="padding:30px">
<div style="font-size:12px;font-weight:bold;color:${accent};letter-spacing:1.5px">RFQ RECEIVED</div>
<h1 style="font-size:28px;line-height:1.2;margin:10px 0 8px;color:#172033">${escapeHtml(text.heading || "We're preparing your quote")}</h1>
<div style="color:#64748b;font-size:14px">${pn ? `For ${escapeHtml(pn)} · ` : ""}Qty ${quote.quantity ?? 1}</div>
<p style="margin:28px 0 0;font-size:15px">Dear ${first},</p>
${textToHtml(text.body || "Thank you for your request for quotation. Our sales desk is checking current stock and volume pricing and will send you an official quote, usually within 1 business day.")}
${productCard}
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;margin:16px 0 0"><tr><td style="padding:12px 18px">
<div style="font-size:12px;font-weight:bold;color:#64748b;letter-spacing:1px;padding:4px 0 2px">YOUR REQUEST</div>
<table role="presentation" width="100%" cellspacing="0" cellpadding="0">${rows}</table>
</td></tr></table>
${message}
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin-top:24px"><tr><td align="center" bgcolor="#142238" style="border-radius:6px"><a href="${product ? product.url : `${site}/shop`}" style="display:block;padding:15px;color:#ffffff;text-decoration:none;font-weight:bold">${product ? escapeHtml(text.button || "View Product") : "Browse the Catalog"}</a></td></tr></table>
<p style="font-size:13px;color:#64748b;line-height:1.6;margin-top:24px">Need it sooner, or want to add more parts? Reply to this email or contact our sales team at <a href="mailto:${sales}" style="color:#142238;font-weight:bold">${sales}</a> · +1 (727) 214-2001.</p>
</td></tr>
<tr><td align="center" style="background:#f8fafc;border-top:1px solid #e2e8f0;padding:22px;color:#64748b;font-size:12px;line-height:1.7">Server Embassy LLC · 7901 4th St. N Ste 300, St. Petersburg, FL 33702 · <a href="${site}" style="color:#475569">Visit website</a><br>© ${new Date().getFullYear()} Server Embassy.</td></tr>
</table></td></tr></table></body></html>`;

  return { subject: text.subject || `We've received your quote request${pn ? ` for ${pn}` : ""} · Server Embassy`, html };
}
