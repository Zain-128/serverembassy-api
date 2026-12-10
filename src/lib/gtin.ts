/**
 * GTIN (UPC / EAN / ITF-14) check. Spreadsheet apps turn long numbers into
 * "8.86113E+11", which loses digits for good; such values must not reach Google.
 */
export function normalizeGtin(value: unknown): string | null {
  const raw = String(value ?? "").trim();
  if (!raw) return "";
  const digits = raw.replace(/[\s-]/g, "");
  if (!/^\d+$/.test(digits)) return null;
  // An 11-digit UPC usually lost its leading zero in a spreadsheet.
  if (digits.length === 11) return validGtin(`0${digits}`);
  return validGtin(digits);
}

function validGtin(digits: string): string | null {
  if (![8, 12, 13, 14].includes(digits.length)) return null;
  // Check digit: weights 3,1,3,1... from the right, excluding the check digit itself.
  let sum = 0;
  for (let i = digits.length - 2, w = 3; i >= 0; i--, w = w === 3 ? 1 : 3) sum += Number(digits[i]) * w;
  return (10 - (sum % 10)) % 10 === Number(digits[digits.length - 1]) ? digits : null;
}
