# ElevenLabs agent setup

How to wire the agent to the Supabase backend. Replace `<ref>` with your
Supabase project ref and `<secret>` with `CALLET_TOOL_SECRET`.

## 1. Phone number

1. Buy a Twilio number with voice (and SMS, if you want SMS alerts).
2. In ElevenLabs: **Phone Numbers → Import number → Twilio**, enter the number, Account SID and Auth Token, and assign the Callet agent.
3. Copy the phone number's ID into `ELEVENLABS_PHONE_NUMBER_ID` (used for outbound callbacks and alerts).

## 2. Conversation initiation webhook

In the agent's **Security** settings, enable fetching conversation initiation data for inbound Twilio calls:

- URL: `https://<ref>.supabase.co/functions/v1/call-init`
- Header: `x-callet-secret: <secret>`

Use the header, not `?key=<secret>`: ElevenLabs drops the query string when it calls this webhook, so the secret never arrives and every call fails with "Missing required dynamic variables".

Also allow these dynamic variables to be overridden: `session_id`, `call_purpose`, `caller_status`, `display_name`, `balance`, `sender_name`, `amount`.

## 3. Server tools

Create one **Webhook** tool per row. All are `POST` to
`https://<ref>.supabase.co/functions/v1/tools/<name>`, with header
`x-callet-secret` = `<secret>` (store it as an ElevenLabs secret).

Every tool has a body parameter **`session_id`** whose value type is
**Dynamic variable → `session_id`**. It must not be LLM-filled: it is how the
backend knows which phone is on the line.

| Tool name | LLM-filled body params | Description for the LLM |
| --- | --- | --- |
| `check_balance` | none | Get the caller's balance, daily limit and how much they can still send today. |
| `find_contact` | `query` (string): a name, or the digits of a phone number | Find who the caller wants to pay. Returns `matches` with `recipient_id`, `name`, `number_ending`. |
| `send_payment` | `recipient_id` (string, from find_contact), `amount_usd` (number), `pin` (string, 4 digits) | Send dollars after the caller confirmed recipient and amount and said their PIN. |
| `verify_pin` | `pin` (string, 4 digits) | Check the PIN before changing trusted contacts. |
| `add_contact` | `name` (string), `phone_number` (string, digits) | Save a contact. |
| `add_guardian` | `recipient_id` (string, from find_contact) | Make a contact a trusted contact for recovery. Requires verify_pin in the last 5 minutes. |
| `start_registration` | `display_name` (string), `pin` (string, 4 digits) | Create a wallet for a new caller. After it succeeds, end the call: the backend calls them back. |
| `confirm_registration` | `pin` (string, 4 digits) | On the callback call only: confirm the PIN to finish the wallet. |

Every response is JSON with `ok` and `message`; the prompt tells the agent to say `message`.

## 4. System tools and voice

- Enable the **End call** system tool.
- Voice: a warm Nigerian English voice from the voice library. Pidgin is English-based, so an English voice reads it well; test a few lines.
- LLM: a fast model; turns must feel instant on a phone line.
- Keep **Language** on English. The prompt handles switching to Pidgin.

## 5. Keypad PIN (open question)

Spoken PINs can be overheard. Check whether your ElevenLabs plan exposes keypad (DTMF) input on Twilio calls. If it does, change the prompt to ask callers to type their PIN and pass the digits to the same `pin` params. Until confirmed, the demo uses spoken PINs.
