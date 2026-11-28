/**
 * ElevenLabs "conversation initiation" webhook for inbound Twilio calls.
 * ElevenLabs posts { caller_id, agent_id, called_number, call_sid } before the
 * agent speaks; we answer with dynamic variables that personalise the call and
 * a session_id that every tool call sends back.
 */
import { encryptPhone, phoneHash } from "../_shared/crypto.ts";
import { db, getUserByPhoneHash } from "../_shared/db.ts";
import { hasToolSecret, json } from "../_shared/http.ts";
import { normalizePhone } from "../_shared/phone.ts";
import { getBalanceUnits, PublicKey, speakUsd } from "../_shared/solana.ts";
import { agentVariables } from "../_shared/voice.ts";

const reply = (vars: Record<string, string>) =>
  json({ type: "conversation_initiation_client_data", dynamic_variables: agentVariables(vars) });

Deno.serve(async (req) => {
  if (req.method !== "POST") return json({ error: "method not allowed" }, 405);
  if (!hasToolSecret(req)) return json({ error: "unauthorized" }, 401);

  const body = await req.json().catch(() => ({}));
  const phone = normalizePhone(body.caller_id ?? "");
  if (!phone) return reply({ caller_status: "hidden_number" });

  const { hex } = await phoneHash(phone);
  const sessionId = crypto.randomUUID();
  const { error } = await db.from("call_sessions").insert({
    id: sessionId,
    phone_hash: hex,
    phone_enc: await encryptPhone(phone),
    direction: "inbound",
    purpose: "inbound",
    call_sid: body.call_sid ?? null,
    expires_at: new Date(Date.now() + 30 * 60_000).toISOString(),
  });
  if (error) {
    console.error(error);
    return reply({ caller_status: "error" });
  }

  const user = await getUserByPhoneHash(hex);
  if (!user) return reply({ session_id: sessionId, caller_status: "new" });

  const balance = speakUsd(await getBalanceUnits(new PublicKey(user.vault_pubkey)));
  return reply({
    session_id: sessionId,
    caller_status: user.status === "active" ? "registered" : "unclaimed",
    display_name: user.display_name ?? "",
    balance,
  });
});
