/**
 * Glossy Scoop (store "luckygirl") delivery and promo codes. It sells in Pakistan
 * only: a flat courier fee by area and no US sales tax. The storefront has the
 * same numbers in lucky_girl_scoop/src/lib/checkout.ts; change both together.
 */
const USD_TO_PKR = 278.5;

const ZONES = {
  LGS_KARACHI: { name: "Karachi delivery", feePKR: 0 },
  LGS_SINDH: { name: "Inside Sindh delivery", feePKR: 250 },
  LGS_OUTSIDE_SINDH: { name: "Outside Sindh delivery", feePKR: 350 },
} as const;
type ZoneCode = keyof typeof ZONES;

const PROMO_RATES: Record<string, number> = { SCOOP10: 0.1, LUCKYGIRL10: 0.1 };

/** By the method code; a storefront that does not send one names the area in the address's state. */
export function lgsShipping(code?: string, state?: unknown) {
  const asked = (code || "").trim().toUpperCase();
  const area = String(state ?? "").trim().toLowerCase();
  const zone: ZoneCode = Object.hasOwn(ZONES, asked)
    ? (asked as ZoneCode)
    : area.startsWith("karachi")
      ? "LGS_KARACHI"
      : area.startsWith("inside sindh")
        ? "LGS_SINDH"
        : "LGS_OUTSIDE_SINDH";
  return {
    shippingCost: ZONES[zone].feePKR / USD_TO_PKR,
    shippingMethodCode: zone as string,
    shippingMethodName: ZONES[zone].name as string,
  };
}

/** The discount for a built-in promo code, or null when the code is not one of them. */
export function lgsPromoDiscount(code: string, subtotal: number): number | null {
  const key = code.trim().toUpperCase();
  return Object.hasOwn(PROMO_RATES, key) ? subtotal * PROMO_RATES[key] : null;
}
