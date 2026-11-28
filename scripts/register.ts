/**
 * Operator registration: create an active Callet wallet for a number without
 * the callback call. For people the operator has checked in person, e.g. when
 * the Twilio trial account cannot call their number.
 *
 *   SUPABASE_SERVICE_ROLE_KEY=<key> npx tsx scripts/register.ts <phone> "<name>"
 *
 * The PIN is asked for on the terminal (or set PIN=1234 to skip the prompt).
 * If the number already has an unclaimed wallet (someone sent it money), that
 * wallet is activated instead of creating a new one.
 *
 * Env:
 *   SUPABASE_SERVICE_ROLE_KEY  required (Supabase dashboard -> Project Settings -> API keys)
 *   SUPABASE_URL               default https://unagmjwywwtpgalypvot.supabase.co
 *   Secrets (PHONE_HASH_SECRET, PHONE_ENC_KEY, PIN_PEPPER, ...) are read from
 *   supabase/functions/.env and must match the deployed backend.
 *   RELAYER_KEYPAIR            default ./relayer.json (signs create_wallet, like the backend)
 */
import * as anchor from "@anchor-lang/core";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { Connection, PublicKey } from "@solana/web3.js";
import { webcrypto as crypto } from "crypto";
import fs from "fs";
import path from "path";
import readline from "readline";
import { loadKeypair } from "./common";

const ROOT = path.join(__dirname, "..");
const WEAK_PINS = new Set(["0000", "1111", "2222", "3333", "4444", "5555", "6666", "7777", "8888", "9999", "1234", "4321", "1212", "0123"]);

function loadEnvFile(file: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    const m = line.match(/^([A-Z_]+)=(.*)$/);
    if (m) out[m[1]] = m[2];
  }
  return out;
}

const fnEnv = loadEnvFile(path.join(ROOT, "supabase/functions/.env"));
const env = (name: string, fallback?: string) => {
  const v = process.env[name] || fnEnv[name] || fallback;
  if (!v) throw new Error(`Missing ${name}`);
  return v;
};

// Same rules as supabase/functions/_shared/phone.ts
function normalizePhone(input: string): string | null {
  const cc = env("DEFAULT_COUNTRY_CODE", "234");
  const trimmed = input.trim();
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

// Same as supabase/functions/_shared/crypto.ts
const b64 = (s: string) => new Uint8Array(Buffer.from(s, "base64"));
const toB64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
const toHex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
const encoder = new TextEncoder();

async function phoneHash(e164: string) {
  const key = await crypto.subtle.importKey("raw", b64(env("PHONE_HASH_SECRET")), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(e164)));
}

async function encryptPhone(e164: string) {
  const key = await crypto.subtle.importKey("raw", b64(env("PHONE_ENC_KEY")), "AES-GCM", false, ["encrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, encoder.encode(e164)));
  return toB64(new Uint8Array([...iv, ...ct]));
}

async function hashPin(pin: string) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey("raw", encoder.encode(pin + env("PIN_PEPPER")), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: 100_000 }, key, 256);
  return { hash: toB64(new Uint8Array(bits)), salt: toB64(salt) };
}

function ask(question: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => rl.question(question, (a) => (rl.close(), resolve(a.trim()))));
}

async function rest(method: string, query: string, body?: unknown): Promise<any[]> {
  const key = env("SUPABASE_SERVICE_ROLE_KEY");
  const res = await fetch(`${env("SUPABASE_URL", "https://unagmjwywwtpgalypvot.supabase.co")}/rest/v1/${query}`, {
    method,
    headers: { apikey: key, Authorization: `Bearer ${key}`, "Content-Type": "application/json", Prefer: "return=representation" },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(`Supabase ${method} ${query.split("?")[0]} failed (${res.status}): ${await res.text()}`);
  return (await res.json()) as any[];
}

async function main() {
  const [phoneArg, ...nameParts] = process.argv.slice(2);
  const name = nameParts.join(" ").trim().replace(/\s+/g, " ").slice(0, 40);
  const phone = normalizePhone(phoneArg ?? "");
  if (!phone || name.length < 2) throw new Error('Usage: npx tsx scripts/register.ts <phone> "<name>"');

  const pin = (process.env.PIN || (await ask(`PIN for ${name} (${phone}): `))).replace(/\D/g, "");
  if (!/^\d{4}$/.test(pin)) throw new Error("PIN must be exactly 4 digits.");
  if (WEAK_PINS.has(pin)) throw new Error("That PIN is too easy to guess.");

  const hashBytes = await phoneHash(phone);
  const hashHex = toHex(hashBytes);
  const [existing] = await rest("GET", `users?phone_hash=eq.${hashHex}&select=id,status,wallet_pubkey`);
  if (existing?.status === "active") throw new Error(`${phone} already has an active wallet (${existing.wallet_pubkey}).`);

  let userId = existing?.id as string | undefined;
  let walletAddress = existing?.wallet_pubkey as string | undefined;

  if (!existing) {
    // Create the on-chain wallet, signed by the relayer as the backend does.
    const relayer = loadKeypair(process.env.RELAYER_KEYPAIR ?? path.join(ROOT, "relayer.json"));
    const connection = new Connection(env("SOLANA_RPC_URL", "https://api.devnet.solana.com"), "confirmed");
    const provider = new anchor.AnchorProvider(connection, new anchor.Wallet(relayer), { commitment: "confirmed" });
    const idl = JSON.parse(fs.readFileSync(path.join(ROOT, "target/idl/callet.json"), "utf8"));
    const program = new anchor.Program(idl as anchor.Idl, provider);

    const mint = new PublicKey(env("USDC_MINT"));
    const walletId = crypto.getRandomValues(new Uint8Array(32));
    const [config] = PublicKey.findProgramAddressSync([Buffer.from("config")], program.programId);
    const [wallet] = PublicKey.findProgramAddressSync([Buffer.from("wallet"), walletId], program.programId);
    const [phoneIndex] = PublicKey.findProgramAddressSync([Buffer.from("phone"), hashBytes], program.programId);
    const vault = getAssociatedTokenAddressSync(mint, wallet, true);

    const sig = await program.methods
      .createWallet(Array.from(walletId), Array.from(hashBytes))
      .accountsPartial({ config, relayer: relayer.publicKey, mint, wallet, phoneIndex, vault })
      .rpc();
    console.log(`Created wallet on-chain: ${sig}`);

    const [row] = await rest("POST", "users", {
      phone_hash: hashHex,
      phone_enc: await encryptPhone(phone),
      phone_last4: phone.slice(-4),
      status: "unclaimed",
      wallet_id: toHex(walletId),
      wallet_pubkey: wallet.toBase58(),
      vault_pubkey: vault.toBase58(),
    });
    userId = row.id;
    walletAddress = wallet.toBase58();
  }

  const { hash, salt } = await hashPin(pin);
  await rest("PATCH", `users?id=eq.${userId}`, {
    status: "active",
    display_name: name,
    pin_hash: hash,
    pin_salt: salt,
    failed_pin_attempts: 0,
    activated_at: new Date().toISOString(),
  });

  console.log(`${existing ? "Activated" : "Registered"} ${name} (…${phone.slice(-4)}). Wallet: ${walletAddress}`);
}

main().catch((e) => {
  console.error(e.message ?? e);
  process.exit(1);
});
