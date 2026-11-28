import { env } from "./env.ts";

const encoder = new TextEncoder();

export const toB64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
export const fromB64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
export const toHex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
export const fromHex = (s: string) => Uint8Array.from(s.match(/../g)!.map((h) => parseInt(h, 16)));

export function timingSafeEqual(a: string, b: string): boolean {
  const x = encoder.encode(a);
  const y = encoder.encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

export function randomBytes(n: number): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(n));
}

// ------------------------------------------------------------ phone numbers

let hmacKey: Promise<CryptoKey> | undefined;
let aesKey: Promise<CryptoKey> | undefined;

/** HMAC of an E.164 number. The same 32 bytes are used on-chain. */
export async function phoneHash(e164: string): Promise<{ hex: string; bytes: Uint8Array }> {
  hmacKey ??= crypto.subtle.importKey(
    "raw",
    fromB64(env("PHONE_HASH_SECRET")),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const bytes = new Uint8Array(await crypto.subtle.sign("HMAC", await hmacKey, encoder.encode(e164)));
  return { hex: toHex(bytes), bytes };
}

function getAesKey() {
  aesKey ??= crypto.subtle.importKey("raw", fromB64(env("PHONE_ENC_KEY")), "AES-GCM", false, [
    "encrypt",
    "decrypt",
  ]);
  return aesKey;
}

export async function encryptPhone(e164: string): Promise<string> {
  const iv = randomBytes(12);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await getAesKey(), encoder.encode(e164)));
  const out = new Uint8Array(iv.length + ct.length);
  out.set(iv);
  out.set(ct, iv.length);
  return toB64(out);
}

export async function decryptPhone(enc: string): Promise<string> {
  const raw = fromB64(enc);
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: raw.slice(0, 12) }, await getAesKey(), raw.slice(12));
  return new TextDecoder().decode(pt);
}

// --------------------------------------------------------------------- PINs

const PIN_ITERATIONS = 100_000;

/**
 * A 4-digit PIN has only 10,000 values, so hashing alone cannot protect it if
 * the database leaks. The server-side pepper (not stored in the DB) is what
 * makes offline guessing impossible; the attempt lockout handles online guessing.
 */
export async function hashPin(pin: string, saltB64?: string): Promise<{ hash: string; salt: string }> {
  const salt = saltB64 ? fromB64(saltB64) : randomBytes(16);
  const key = await crypto.subtle.importKey("raw", encoder.encode(pin + env("PIN_PEPPER")), "PBKDF2", false, [
    "deriveBits",
  ]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations: PIN_ITERATIONS },
    key,
    256,
  );
  return { hash: toB64(new Uint8Array(bits)), salt: toB64(salt) };
}

export async function checkPin(pin: string, hash: string, salt: string): Promise<boolean> {
  const { hash: computed } = await hashPin(pin, salt);
  return timingSafeEqual(computed, hash);
}

const WEAK_PINS = new Set(["0000", "1111", "2222", "3333", "4444", "5555", "6666", "7777", "8888", "9999", "1234", "4321", "1212", "0123"]);

export function cleanPin(input: unknown): string | null {
  const digits = String(input ?? "").replace(/\D/g, "");
  return /^\d{4}$/.test(digits) ? digits : null;
}

export const isWeakPin = (pin: string) => WEAK_PINS.has(pin);
