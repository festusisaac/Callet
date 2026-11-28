/**
 * Server tools for the ElevenLabs agent. One function, routed by path:
 *   POST /functions/v1/tools/<tool_name>   body: { session_id, ...params }
 *
 * session_id comes from a dynamic variable set by call-init or by our own
 * outbound call, never from the LLM, so the backend always knows the real
 * phone number of the call. Every response has { ok, message }: `message` is
 * what the agent should say.
 */
import {
  checkPin,
  cleanPin,
  decryptPhone,
  encryptPhone,
  fromHex,
  hashPin,
  isWeakPin,
  phoneHash,
} from "../_shared/crypto.ts";
import { db, ensureUser, getUserByPhoneHash, getSession, Session, User } from "../_shared/db.ts";
import { env, optionalEnv } from "../_shared/env.ts";
import { background, hasToolSecret, json } from "../_shared/http.ts";
import { last4, looksLikeNumber, normalizePhone } from "../_shared/phone.ts";
import {
  getBalanceUnits,
  getLimits,
  ProgramError,
  PublicKey,
  setGuardians,
  speakUsd,
  transfer,
  UNITS_PER_USD,
} from "../_shared/solana.ts";
import { placeAgentCall, sendSms, sleep } from "../_shared/voice.ts";

/** Throw to end a tool call with something the agent should say. */
class Say extends Error {}

type Body = Record<string, unknown>;
type Handler = (session: Session, body: Body) => Promise<Record<string, unknown>>;

const MAX_PIN_ATTEMPTS = 5;
const LOCK_MINUTES = 30;
const PIN_FRESH_MS = 5 * 60_000;

// ---------------------------------------------------------------- helpers

async function requireActiveUser(session: Session): Promise<User> {
  const user = await getUserByPhoneHash(session.phone_hash);
  if (!user || user.status !== "active") {
    throw new Say("This number does not have a Callet wallet yet. I can create one for you now.");
  }
  return user;
}

async function verifyUserPin(user: User, input: unknown): Promise<void> {
  if (user.locked_until && new Date(user.locked_until) > new Date()) {
    throw new Say("Your wallet is locked for a while after too many wrong PINs. Please call back later.");
  }
  const pin = cleanPin(input);
  if (!pin) throw new Say("Your PIN is four digits. Please say it again.");

  if (await checkPin(pin, user.pin_hash!, user.pin_salt!)) {
    if (user.failed_pin_attempts > 0) await db.from("users").update({ failed_pin_attempts: 0 }).eq("id", user.id);
    return;
  }

  const failed = user.failed_pin_attempts + 1;
  const lock = failed >= MAX_PIN_ATTEMPTS;
  await db
    .from("users")
    .update({
      failed_pin_attempts: lock ? 0 : failed,
      locked_until: lock ? new Date(Date.now() + LOCK_MINUTES * 60_000).toISOString() : null,
    })
    .eq("id", user.id);
  throw new Say(
    lock
      ? `Too many wrong PINs. Your wallet is locked for ${LOCK_MINUTES} minutes.`
      : `That PIN is not correct. You have ${MAX_PIN_ATTEMPTS - failed} tries left.`,
  );
}

async function getContact(owner: User, id: unknown) {
  if (typeof id !== "string" || !/^[0-9a-f-]{36}$/i.test(id)) {
    throw new Say("I could not find that person. Who do you want to send to?");
  }
  const { data } = await db.from("contacts").select("*").eq("id", id).eq("owner_id", owner.id).maybeSingle();
  if (!data) throw new Say("I could not find that person. Who do you want to send to?");
  return data;
}

function parseAmount(input: unknown): bigint {
  const amount = Number(String(input ?? "").replace(/[^0-9.]/g, ""));
  if (!Number.isFinite(amount) || amount < 0.01) throw new Say("How many dollars do you want to send?");
  if (amount > 100_000) throw new Say("That amount is too large.");
  return BigInt(Math.round(amount * UNITS_PER_USD));
}

const contactView = (c: { id: string; name: string; phone_last4: string }) => ({
  recipient_id: c.id,
  name: c.name,
  number_ending: c.phone_last4,
});

async function notifyRecipient(recipient: User, senderName: string, units: bigint) {
  const phone = await decryptPhone(recipient.phone_enc);
  const balance = await getBalanceUnits(new PublicKey(recipient.vault_pubkey));
  const mode = optionalEnv("NOTIFY_MODE") ?? "call";
  const claimed = recipient.status === "active";
  const sms = claimed
    ? `Callet: ${senderName} sent you $${(Number(units) / UNITS_PER_USD).toFixed(2)}. Your balance is $${(Number(balance) / UNITS_PER_USD).toFixed(2)}.`
    : `Callet: ${senderName} sent you $${(Number(units) / UNITS_PER_USD).toFixed(2)}. Call ${optionalEnv("CALLET_PUBLIC_NUMBER") ?? "Callet"} from this phone to collect it. No app or data needed.`;

  if (mode === "sms" || mode === "both") await sendSms(phone, sms);
  if (mode === "call" || mode === "both") {
    try {
      await placeAgentCall(phone, "payment_received", {
        caller_status: claimed ? "registered" : "unclaimed",
        display_name: recipient.display_name ?? "",
        sender_name: senderName,
        amount: speakUsd(units),
        balance: speakUsd(balance),
      });
    } catch (e) {
      console.error("notification call failed, falling back to SMS", e);
      if (mode === "call") await sendSms(phone, sms);
    }
  }
}

// ------------------------------------------------------------------ tools

const tools: Record<string, Handler> = {
  async check_balance(session) {
    const user = await requireActiveUser(session);
    const wallet = new PublicKey(user.wallet_pubkey);
    const [balance, limits] = await Promise.all([
      getBalanceUnits(new PublicKey(user.vault_pubkey)),
      getLimits(wallet),
    ]);
    return {
      ok: true,
      balance: speakUsd(balance),
      daily_limit: limits ? speakUsd(limits.dailyLimit) : null,
      can_still_send_today: limits ? speakUsd(limits.remainingToday) : null,
      message: `You have ${speakUsd(balance)}.`,
    };
  },

  async find_contact(session, body) {
    const user = await requireActiveUser(session);
    const query = String(body.query ?? "").trim();
    if (!query) throw new Say("Who do you want to send to? Say their name or phone number.");

    if (looksLikeNumber(query)) {
      const e164 = normalizePhone(query);
      if (!e164) throw new Say("That number does not sound right. Please say it again, digit by digit.");
      const { hex } = await phoneHash(e164);
      if (hex === user.phone_hash) throw new Say("That is your own number.");

      const { data: existing } = await db
        .from("contacts")
        .select("*")
        .eq("owner_id", user.id)
        .eq("phone_hash", hex)
        .maybeSingle();
      if (existing) {
        return { ok: true, matches: [contactView(existing)], message: `That is ${existing.name}, number ending ${existing.phone_last4}.` };
      }

      const registered = await getUserByPhoneHash(hex);
      const isActive = registered?.status === "active" && !!registered.display_name;
      const name = isActive ? registered!.display_name! : `number ending ${last4(e164)}`;
      const { data: contact, error } = await db
        .from("contacts")
        .insert({ owner_id: user.id, name, phone_hash: hex, phone_enc: await encryptPhone(e164), phone_last4: last4(e164) })
        .select("*")
        .single();
      if (error) throw error;
      return {
        ok: true,
        matches: [contactView(contact)],
        has_callet: isActive,
        message: isActive
          ? `That is ${name}, number ending ${last4(e164)}.`
          : `That number, ending ${last4(e164)}, does not use Callet yet. If you send money, they will get a message telling them how to collect it.`,
      };
    }

    const pattern = `%${query.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const { data: matches } = await db
      .from("contacts")
      .select("id, name, phone_last4")
      .eq("owner_id", user.id)
      .ilike("name", pattern)
      .limit(3);
    if (!matches?.length) {
      throw new Say(`I could not find ${query} in your contacts. You can tell me their phone number instead.`);
    }
    return {
      ok: true,
      matches: matches.map(contactView),
      message:
        matches.length === 1
          ? `I found ${matches[0].name}, number ending ${matches[0].phone_last4}.`
          : `I found ${matches.length} people: ${matches.map((m) => `${m.name}, ending ${m.phone_last4}`).join("; ")}. Which one?`,
    };
  },

  async add_contact(session, body) {
    const user = await requireActiveUser(session);
    const name = String(body.name ?? "").trim().replace(/\s+/g, " ").slice(0, 40);
    const e164 = normalizePhone(String(body.phone_number ?? ""));
    if (name.length < 2) throw new Say("What name should I save them as?");
    if (!e164) throw new Say("That number does not sound right. Please say it again, digit by digit.");
    const { hex } = await phoneHash(e164);
    if (hex === user.phone_hash) throw new Say("That is your own number.");

    const { data, error } = await db
      .from("contacts")
      .upsert(
        { owner_id: user.id, name, phone_hash: hex, phone_enc: await encryptPhone(e164), phone_last4: last4(e164) },
        { onConflict: "owner_id,phone_hash" },
      )
      .select("*")
      .single();
    if (error) throw error;
    return { ok: true, contact: contactView(data), message: `Saved ${name}, number ending ${last4(e164)}.` };
  },

  async verify_pin(session, body) {
    const user = await requireActiveUser(session);
    await verifyUserPin(user, body.pin);
    await db.from("call_sessions").update({ pin_verified_at: new Date().toISOString() }).eq("id", session.id);
    return { ok: true, message: "Thank you, PIN confirmed." };
  },

  async send_payment(session, body) {
    const user = await requireActiveUser(session);
    const units = parseAmount(body.amount_usd);
    const contact = await getContact(user, body.recipient_id);
    await verifyUserPin(user, body.pin);

    const balance = await getBalanceUnits(new PublicKey(user.vault_pubkey));
    if (balance < units) throw new Say(`You only have ${speakUsd(balance)}, so I cannot send ${speakUsd(units)}.`);

    const recipient = await ensureUser(await decryptPhone(contact.phone_enc));
    if (recipient.id === user.id) throw new Say("You cannot send money to yourself.");

    const { data: payment, error } = await db
      .from("payments")
      .insert({ sender_id: user.id, recipient_id: recipient.id, amount_units: Number(units) })
      .select("id")
      .single();
    if (error) throw error;

    let signature: string;
    try {
      // No off-chain limit check on purpose: the program is the one that enforces it.
      signature = await transfer(fromHex(user.wallet_id), new PublicKey(recipient.vault_pubkey), units);
    } catch (e) {
      const code = e instanceof ProgramError ? e.code : null;
      await db
        .from("payments")
        .update({
          status: code ? "rejected" : "failed",
          error: code ?? String(e).slice(0, 500),
          signature: e instanceof ProgramError ? e.signature ?? null : null,
        })
        .eq("id", payment.id);

      if (code === "DailyLimitExceeded") {
        const limits = await getLimits(new PublicKey(user.wallet_pubkey));
        throw new Say(
          limits
            ? `I cannot send that. Your daily limit is ${speakUsd(limits.dailyLimit)}, and you can still send ${speakUsd(limits.remainingToday)} today.`
            : "I cannot send that because it is above your daily limit.",
        );
      }
      if (code === "RecoveryPending") throw new Say("Your wallet is frozen while it is being moved to a new number.");
      if (code === "Paused") throw new Say("Payments are paused right now. Please try again later.");
      throw e;
    }

    await db
      .from("payments")
      .update({ status: "confirmed", signature, confirmed_at: new Date().toISOString() })
      .eq("id", payment.id);

    background(notifyRecipient(recipient, user.display_name ?? `number ending ${user.phone_last4}`, units));

    return {
      ok: true,
      signature,
      new_balance: speakUsd(balance - units),
      message: `Done. You sent ${speakUsd(units)} to ${contact.name}. You now have ${speakUsd(balance - units)}. ${contact.name} is being notified.`,
    };
  },

  async add_guardian(session, body) {
    const user = await requireActiveUser(session);
    if (!session.pin_verified_at || Date.now() - new Date(session.pin_verified_at).getTime() > PIN_FRESH_MS) {
      throw new Say("For your safety, please say your PIN first.");
    }
    const contact = await getContact(user, body.recipient_id);
    if (contact.is_guardian) throw new Say(`${contact.name} is already one of your trusted contacts.`);

    const { data: current } = await db
      .from("contacts")
      .select("phone_hash")
      .eq("owner_id", user.id)
      .eq("is_guardian", true);
    if ((current?.length ?? 0) >= 3) throw new Say("You already have three trusted contacts, which is the most allowed.");

    const hashes = [...(current ?? []).map((c) => c.phone_hash), contact.phone_hash].map(fromHex);
    try {
      await setGuardians(fromHex(user.wallet_id), hashes);
    } catch (e) {
      if (e instanceof ProgramError && e.code === "RecoveryPending") {
        throw new Say("You cannot change trusted contacts while your wallet is being moved to a new number.");
      }
      throw e;
    }
    await db.from("contacts").update({ is_guardian: true }).eq("id", contact.id);

    const total = hashes.length;
    return {
      ok: true,
      message:
        total >= 2
          ? `${contact.name} is now a trusted contact. You have ${total}. If you lose this phone, two of them can help move your wallet to a new number.`
          : `${contact.name} is now a trusted contact. Add one more so they can help you if you lose this phone.`,
    };
  },

  async start_registration(session, body) {
    if (session.direction !== "inbound") throw new Say("Please call Callet from your own phone to register.");
    const existing = await getUserByPhoneHash(session.phone_hash);
    if (existing?.status === "active") throw new Say("This number already has a Callet wallet.");

    const name = String(body.display_name ?? "").trim().replace(/\s+/g, " ").slice(0, 40);
    if (name.length < 2) throw new Say("What name should people see when you send them money?");
    const pin = cleanPin(body.pin);
    if (!pin) throw new Say("Please choose a PIN of exactly four digits.");
    if (isWeakPin(pin)) throw new Say("That PIN is too easy to guess. Please choose four different digits.");

    const { data: pending } = await db
      .from("pending_registrations")
      .select("created_at")
      .eq("phone_hash", session.phone_hash)
      .maybeSingle();
    if (pending && Date.now() - new Date(pending.created_at).getTime() < 60_000) {
      throw new Say("I am already calling you back. Please hang up and answer the call.");
    }

    const { hash, salt } = await hashPin(pin);
    const { error } = await db.from("pending_registrations").upsert({
      phone_hash: session.phone_hash,
      phone_enc: session.phone_enc,
      display_name: name,
      pin_hash: hash,
      pin_salt: salt,
      attempts: 0,
      created_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
    });
    if (error) throw error;

    // Caller ID can be spoofed on incoming calls; an outgoing call rings the real owner.
    const phone = await decryptPhone(session.phone_enc);
    const delay = Number(env("CALLBACK_DELAY_SECS", "8")) * 1000;
    background(
      (async () => {
        await sleep(delay);
        await placeAgentCall(phone, "verify_registration", { display_name: name, caller_status: "new" });
      })(),
    );

    return {
      ok: true,
      message: `Thank you, ${name}. To prove this phone is yours, I will hang up now and call you right back. When I call, say your PIN.`,
    };
  },

  async confirm_registration(session, body) {
    if (session.direction !== "outbound" || session.purpose !== "verify_registration") {
      throw new Say("I can only confirm a new wallet on the call I make back to you.");
    }
    const { data: pending } = await db
      .from("pending_registrations")
      .select("*")
      .eq("phone_hash", session.phone_hash)
      .maybeSingle();
    if (!pending || new Date(pending.expires_at) < new Date()) {
      throw new Say("Your registration has expired. Please call Callet again to start over.");
    }

    const pin = cleanPin(body.pin);
    if (!pin || !(await checkPin(pin, pending.pin_hash, pending.pin_salt))) {
      const attempts = pending.attempts + 1;
      if (attempts >= 3) {
        await db.from("pending_registrations").delete().eq("phone_hash", session.phone_hash);
        throw new Say("That PIN does not match, so I have cancelled the registration. Please call again to start over.");
      }
      await db.from("pending_registrations").update({ attempts }).eq("phone_hash", session.phone_hash);
      throw new Say("That PIN does not match the one you chose. Please say it again.");
    }

    const user = await ensureUser(await decryptPhone(session.phone_enc)); // creates the on-chain wallet
    const { error } = await db
      .from("users")
      .update({
        status: "active",
        display_name: pending.display_name,
        pin_hash: pending.pin_hash,
        pin_salt: pending.pin_salt,
        activated_at: new Date().toISOString(),
      })
      .eq("id", user.id);
    if (error) throw error;
    await db.from("pending_registrations").delete().eq("phone_hash", session.phone_hash);

    const balance = await getBalanceUnits(new PublicKey(user.vault_pubkey));
    return {
      ok: true,
      balance: speakUsd(balance),
      message:
        balance > 0n
          ? `Your wallet is ready, ${pending.display_name}. Someone already sent you money, so you have ${speakUsd(balance)}.`
          : `Your wallet is ready, ${pending.display_name}. Your balance is zero dollars. Anyone can now send you money using this phone number.`,
    };
  },
};

// ----------------------------------------------------------------- router

Deno.serve(async (req) => {
  if (req.method !== "POST") return json({ error: "method not allowed" }, 405);
  if (!hasToolSecret(req)) return json({ error: "unauthorized" }, 401);

  const name = new URL(req.url).pathname.split("/").filter(Boolean).pop() ?? "";
  const tool = tools[name];
  if (!tool) return json({ error: `unknown tool ${name}` }, 404);

  const body: Body = await req.json().catch(() => ({}));
  const session = await getSession(body.session_id);
  if (!session) return json({ ok: false, message: "This call session has expired. Please call again." });

  try {
    return json(await tool(session, body));
  } catch (e) {
    if (e instanceof Say) return json({ ok: false, message: e.message });
    console.error(`tool ${name} failed`, e);
    return json({ ok: false, message: "Something went wrong on our side. Please try again in a moment." });
  }
});
