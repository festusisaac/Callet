import { env } from "./env.ts";

/**
 * Normalise a spoken or caller-ID number to E.164.
 * "0802 222 4471" -> "+2348022224471" (default country code 234).
 */
export function normalizePhone(input: string): string | null {
  const cc = env("DEFAULT_COUNTRY_CODE", "234");
  const trimmed = String(input ?? "").trim();
  let digits = trimmed.replace(/\D/g, "");
  if (!digits) return null;

  if (trimmed.startsWith("+")) {
    // already international
  } else if (digits.startsWith("00")) {
    digits = digits.slice(2);
  } else if (digits.startsWith("0")) {
    digits = cc + digits.slice(1);
  } else if (!digits.startsWith(cc)) {
    digits = cc + digits;
  }
  return digits.length >= 8 && digits.length <= 15 ? `+${digits}` : null;
}

export const last4 = (e164: string) => e164.slice(-4);

export const looksLikeNumber = (s: string) => String(s ?? "").replace(/\D/g, "").length >= 7;
