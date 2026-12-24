import type { OrderStatus } from "../models/index.js";

/** Customer- and staff-facing names for each order status. */
export const ORDER_STATUS_LABELS: Record<OrderStatus, string> = {
  payment_pending: "Payment Pending",
  payment_received: "Payment Received",
  processing: "Processing",
  dispatched: "Dispatched",
  shipped: "Shipped",
  completed: "Order Completed",
  cancelled: "Cancelled",
  refunded: "Refunded",
  pending: "Payment Pending",
  delivered: "Order Completed",
};

export function orderStatusLabel(status?: string): string {
  return ORDER_STATUS_LABELS[status as OrderStatus] ?? (status ? status.replace(/_/g, " ") : "Processing");
}

/** Status a new order starts in, from how far its payment got at checkout. */
export function initialOrderStatus(paymentStatus: string): OrderStatus {
  // A held card payment is not received: staff check it and capture it in the admin.
  return paymentStatus === "paid" ? "payment_received" : "payment_pending";
}

export const CARRIERS = ["FedEx", "UPS", "USPS", "DHL"] as const;

/** Public tracking page for a known carrier; "" for anything else. */
export function carrierTrackingUrl(carrier: string, trackingNumber: string): string {
  const n = encodeURIComponent(trackingNumber.trim());
  const c = carrier.toLowerCase();
  if (!n) return "";
  if (c.includes("fedex")) return `https://www.fedex.com/fedextrack/?trknbr=${n}`;
  if (c.includes("ups")) return `https://www.ups.com/track?loc=en_US&tracknum=${n}`;
  if (c.includes("usps")) return `https://tools.usps.com/go/TrackConfirmAction?tLabels=${n}`;
  if (c.includes("dhl")) return `https://www.dhl.com/us-en/home/tracking/tracking-express.html?submit=1&tracking-id=${n}`;
  return "";
}
