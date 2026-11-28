import { createClient } from "npm:@supabase/supabase-js@2.47.10";
import { env } from "./env.ts";
import { encryptPhone, phoneHash, randomBytes, toHex } from "./crypto.ts";
import { last4 } from "./phone.ts";
import { createWallet } from "./solana.ts";

export const db = createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"), {
  auth: { persistSession: false },
});

export type User = {
  id: string;
  phone_hash: string;
  phone_enc: string;
  phone_last4: string;
  display_name: string | null;
  status: "unclaimed" | "active";
  pin_hash: string | null;
  pin_salt: string | null;
  failed_pin_attempts: number;
  locked_until: string | null;
  wallet_id: string;
  wallet_pubkey: string;
  vault_pubkey: string;
};

export type Session = {
  id: string;
  phone_hash: string;
  phone_enc: string;
  direction: "inbound" | "outbound";
  purpose: string;
  pin_verified_at: string | null;
  expires_at: string;
};

export async function getSession(id: unknown): Promise<Session | null> {
  if (typeof id !== "string" || !/^[0-9a-f-]{36}$/i.test(id)) return null;
  const { data } = await db.from("call_sessions").select("*").eq("id", id).maybeSingle();
  if (!data || new Date(data.expires_at) < new Date()) return null;
  return data as Session;
}

export async function getUserByPhoneHash(hex: string): Promise<User | null> {
  const { data, error } = await db.from("users").select("*").eq("phone_hash", hex).maybeSingle();
  if (error) throw error;
  return data as User | null;
}

/**
 * Returns the user for a phone number, creating an unclaimed user and its
 * on-chain wallet if none exists. Used for registration and for sending money
 * to a number that has not registered yet (it can claim the funds later).
 */
export async function ensureUser(e164: string): Promise<User> {
  const { hex, bytes } = await phoneHash(e164);
  const existing = await getUserByPhoneHash(hex);
  if (existing) return existing;

  const walletId = randomBytes(32);
  const { wallet, vault } = await createWallet(walletId, bytes);
  const { data, error } = await db
    .from("users")
    .insert({
      phone_hash: hex,
      phone_enc: await encryptPhone(e164),
      phone_last4: last4(e164),
      status: "unclaimed",
      wallet_id: toHex(walletId),
      wallet_pubkey: wallet.toBase58(),
      vault_pubkey: vault.toBase58(),
    })
    .select("*")
    .single();
  if (error) throw error;
  return data as User;
}
