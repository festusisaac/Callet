/**
 * Outbound calls through ElevenLabs (the agent rings the user, e.g. the
 * registration callback or a "you received money" alert) and SMS via Twilio.
 */
import { env, optionalEnv } from "./env.ts";
import { db } from "./db.ts";
import { encryptPhone, phoneHash } from "./crypto.ts";

export type CallPurpose = "inbound" | "verify_registration" | "payment_received";

/**
 * Every dynamic variable the agent prompt references. ElevenLabs fails a call
 * if a referenced variable is missing, so every call gets the full set.
 */
export function agentVariables(vars: Partial<Record<string, string>>): Record<string, string> {
  return {
    session_id: "",
    call_purpose: "inbound",
    caller_status: "new",
    display_name: "",
    balance: "",
    sender_name: "",
    amount: "",
    ...Object.fromEntries(Object.entries(vars).filter(([, v]) => v !== undefined)) as Record<string, string>,
  };
}

/** Creates a call session for the number, then asks ElevenLabs to ring it. */
export async function placeAgentCall(toE164: string, purpose: CallPurpose, vars: Record<string, string> = {}) {
  const sessionId = crypto.randomUUID();
  const { hex } = await phoneHash(toE164);
  const { error } = await db.from("call_sessions").insert({
    id: sessionId,
    phone_hash: hex,
    phone_enc: await encryptPhone(toE164),
    direction: "outbound",
    purpose,
    expires_at: new Date(Date.now() + 30 * 60_000).toISOString(),
  });
  if (error) throw error;

  const res = await fetch("https://api.elevenlabs.io/v1/convai/twilio/outbound-call", {
    method: "POST",
    headers: { "xi-api-key": env("ELEVENLABS_API_KEY"), "Content-Type": "application/json" },
    body: JSON.stringify({
      agent_id: env("ELEVENLABS_AGENT_ID"),
      agent_phone_number_id: env("ELEVENLABS_PHONE_NUMBER_ID"),
      to_number: toE164,
      conversation_initiation_client_data: {
        dynamic_variables: agentVariables({ ...vars, session_id: sessionId, call_purpose: purpose }),
      },
    }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`ElevenLabs outbound call failed (${res.status}): ${JSON.stringify(body)}`);

  const callSid = body.callSid ?? body.call_sid ?? null;
  if (callSid) await db.from("call_sessions").update({ call_sid: callSid }).eq("id", sessionId);
  return { sessionId, callSid };
}

export async function sendSms(toE164: string, text: string) {
  const sid = optionalEnv("TWILIO_ACCOUNT_SID");
  const token = optionalEnv("TWILIO_AUTH_TOKEN");
  const from = optionalEnv("TWILIO_FROM_NUMBER");
  if (!sid || !token || !from) {
    console.warn("Twilio not configured; skipping SMS");
    return;
  }
  const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${btoa(`${sid}:${token}`)}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ To: toE164, From: from, Body: text }),
  });
  if (!res.ok) throw new Error(`Twilio SMS failed (${res.status}): ${await res.text()}`);
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
