/**
 * Read-only feed for the demo dashboard. Phone numbers are masked; no
 * secrets or hashes leave the server.
 */
import { db } from "../_shared/db.ts";
import { env } from "../_shared/env.ts";
import { corsHeaders, json } from "../_shared/http.ts";

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });
  if (req.method !== "GET") return json({ error: "method not allowed" }, 405);

  const [{ data: users }, { data: payments }] = await Promise.all([
    db
      .from("users")
      .select("id, display_name, phone_last4, status, wallet_pubkey, created_at")
      .order("created_at", { ascending: false })
      .limit(50),
    db
      .from("payments")
      .select("id, sender_id, recipient_id, amount_units, status, signature, error, created_at")
      .order("created_at", { ascending: false })
      .limit(50),
  ]);

  const names = new Map((users ?? []).map((u) => [u.id, u.display_name ?? `…${u.phone_last4}`]));
  const confirmed = (payments ?? []).filter((p) => p.status === "confirmed");

  return json({
    cluster: env("SOLANA_CLUSTER", "devnet"),
    program_id: env("CALLET_PROGRAM_ID"),
    stats: {
      wallets: users?.length ?? 0,
      payments: confirmed.length,
      volume_usd: confirmed.reduce((s, p) => s + Number(p.amount_units), 0) / 1_000_000,
    },
    wallets: (users ?? []).map((u) => ({
      name: u.display_name,
      number: `••• ${u.phone_last4}`,
      status: u.status,
      wallet: u.wallet_pubkey,
      created_at: u.created_at,
    })),
    payments: (payments ?? []).map((p) => ({
      id: p.id,
      from: names.get(p.sender_id) ?? "unknown",
      to: names.get(p.recipient_id) ?? "unknown",
      amount_usd: Number(p.amount_units) / 1_000_000,
      status: p.status,
      error: p.status === "rejected" ? p.error : null,
      signature: p.signature,
      created_at: p.created_at,
    })),
  });
});
