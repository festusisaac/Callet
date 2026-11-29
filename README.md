# Callet

**Solana for every phone. Just call.**

Callet lets anyone send and receive USDC on Solana with a normal phone call: no smartphone, no app, no internet, no seed phrase. An ElevenLabs voice agent runs the conversation in English or Pidgin, a Supabase backend holds the tools, and a Solana program holds each caller's wallet and enforces spending limits on-chain.

> **Program ID (devnet):** `6saXqDYjrnuYtBajr7b2P7vQjmkkAKfAPn3xg2ss7v3b`  
> **Call it:** +1 227 246 1506  
> **Pitch and demo video:** https://youtu.be/b4yjsiBVP40

## How it works

```
Feature phone ──call──▶ Twilio number ──▶ ElevenLabs agent ──tool calls──▶ Supabase Edge Functions ──tx──▶ Callet program (devnet)
      ▲                                                                              │
      └──────────────── callback / payment alert (ElevenLabs outbound call or SMS) ◀─┘
```

- **The AI never touches money.** It can only call backend tools, and the backend only signs what the program allows.
- **The program is the vault.** Each phone number gets a wallet PDA with a USDC vault. Transfers are capped by a daily limit only the admin key can change. A stolen backend key can move at most each wallet's daily limit.
- **Registration happens in the first call.** The caller picks a name and PIN, the agent hangs up and calls back. The callback proves the number is theirs, since caller ID can be spoofed but an outgoing call rings the real owner.
- **Send to anyone.** Paying a number that has not registered creates its wallet and texts or calls the owner to come and claim it.
- **Recovery.** Up to three trusted contacts; two approvals plus a delay (48 hours by default) move the wallet to a new number. Transfers freeze while a recovery is pending.

## Repo layout

| Path | What |
| --- | --- |
| [programs/callet/src/lib.rs](programs/callet/src/lib.rs) | Anchor program: config, wallets, daily limits, transfers, guardian recovery |
| [tests/callet.ts](tests/callet.ts) | Program tests (limits, unauthorized signers, admin-only limit changes, recovery) |
| [scripts/](scripts/) | `init.ts` (one-time config + optional test mint), `fund.ts` (demo cash-in) |
| [supabase/migrations/](supabase/migrations/) | Postgres schema (users, call sessions, contacts, payments) |
| [supabase/functions/call-init](supabase/functions/call-init/index.ts) | ElevenLabs call-start webhook: identifies the caller, opens a session |
| [supabase/functions/tools](supabase/functions/tools/index.ts) | Agent tools: `check_balance`, `find_contact`, `send_payment`, `verify_pin`, `add_contact`, `add_guardian`, `start_registration`, `confirm_registration` |
| [supabase/functions/dashboard](supabase/functions/dashboard/index.ts) | Masked, read-only feed for the demo dashboard |
| [agent/](agent/) | Agent system prompt and ElevenLabs setup guide |
| [dashboard/index.html](dashboard/index.html) | Live demo dashboard with Solana Explorer links |

## Setup

You need: Rust (pinned to 1.89 by `rust-toolchain.toml`), Solana CLI 4.x and Anchor 1.2.2 (on Windows, use WSL), Node 18+, the Supabase CLI, an ElevenLabs account and a Twilio number.

### 1. Program

```bash
npm install
solana config set --url devnet
anchor build
bash scripts/test-local.sh                  # tests/ on a fresh solana-test-validator
anchor deploy --provider.cluster devnet
```

Anchor 1.x runs local tests with `surfpool` by default; `scripts/test-local.sh` starts `solana-test-validator` instead, so surfpool is not needed.

### 2. Config and test USDC

```bash
solana-keygen new -o relayer.json           # backend signer (gitignored)
solana airdrop 2 $(solana-keygen pubkey relayer.json)
RELAYER_PUBKEY=$(solana-keygen pubkey relayer.json) npx tsx scripts/init.ts
```

This prints `CALLET_PROGRAM_ID` and `USDC_MINT`. Without `USDC_MINT` set, it creates a test mint you can top up freely: `USDC_MINT=<mint> npx tsx scripts/fund.ts <wallet-address> 25`. To use Circle's devnet USDC instead, pass `USDC_MINT=4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU` and fund from faucet.circle.com.

To register someone without the callback (for example, a Twilio trial account cannot call unverified numbers), an operator can create an active wallet directly after checking who they are: `SUPABASE_SERVICE_ROLE_KEY=<key> npm run register -- <phone> "<name>"`. It asks for their PIN on the terminal.

### 3. Supabase

```bash
supabase link --project-ref <ref>
supabase db push
cp supabase/functions/.env.example supabase/functions/.env   # fill it in
supabase secrets set --env-file supabase/functions/.env
supabase functions deploy call-init
supabase functions deploy tools
supabase functions deploy dashboard
```

`RELAYER_SECRET_KEY` is the contents of `relayer.json`. Generate `PHONE_HASH_SECRET`, `PHONE_ENC_KEY` and `PIN_PEPPER` with `openssl rand -base64 32`.

### 4. ElevenLabs and Twilio

Follow [agent/tools.md](agent/tools.md) and paste [agent/system-prompt.md](agent/system-prompt.md) into the agent.

### 5. Dashboard

Open `dashboard/index.html?api=https://<ref>.supabase.co/functions/v1/dashboard`, or run `npm run dashboard`.

## Security model

| Concern | Answer |
| --- | --- |
| Caller ID can be faked | Every payment needs the PIN, registration uses a callback, and on-chain limits cap any damage. |
| The LLM is tricked into acting for another number | Tools never take a phone number from the LLM. Each call gets a server-issued `session_id` passed as a dynamic variable; the backend maps it to the real number. |
| PIN guessing | 5 wrong PINs lock the wallet for 30 minutes. PINs are PBKDF2-hashed with a per-user salt and a server-side pepper; trivial PINs are refused. |
| Database leak | Phone numbers are stored as an HMAC (for lookup) and AES-GCM ciphertext (for callbacks), never in plain text. PIN hashes are useless without the pepper. |
| Backend key stolen | The attacker can move at most each wallet's daily limit, cannot raise limits, and cannot skip the recovery delay. The admin rotates the key with `set_relayer` or stops everything with `set_paused`. |
| Lost phone | Two of three trusted contacts approve; after the delay the wallet moves to the new number. The owner or admin can cancel during the delay. |
| Overheard PIN | Keypad (DTMF) entry where supported; spoken PIN in the demo. |

**Known limits, stated plainly.** Callet is partly custodial today: the backend signs, and guardian approvals reach the program through the backend, since guardians have no keys of their own. The recovery delay and admin cancel are the safeguards. Moving to user-held keys is on the roadmap.

## Demo script (about 3 minutes)

1. Show a feature phone: no app, no data, no seed phrase.
2. Register live on speaker: name, PIN, hang up, callback, PIN again.
3. Fund the wallet (`scripts/fund.ts`), then "Send 10 dollars to" a judge's number. Their phone rings.
4. Show the payment on the dashboard and on Solana Explorer.
5. Try to send above the daily limit: the program rejects it. With `LAND_FAILED_TX=true` the rejected transaction is on Explorer too.

## Status

- Live on devnet and tested end to end by phone from Nigeria: [a $5 USDC payment made by voice](https://explorer.solana.com/tx/PLFVaHpHqS2JkH5XTFQWddrtbHNRuZCVRCnR1h5gfZazd2LwMcnpAwSiYbFdWsmNM1EKfnmH9Ta4y1H2yxr4puw?cluster=devnet). In the same call, a payment above the balance and a PIN change were refused.
- Recovery is implemented on-chain and tested, but the voice flow for it (calling guardians to approve) is not built yet.
- The PIN is spoken for now; keypad entry is on the roadmap.

## Roadmap

- Keypad (DTMF) PIN entry so nobody can overhear the PIN
- Voice flow for wallet recovery (calling guardians to approve)
- A local Nigerian number through a local carrier, so calls cost local rates
- A portal for POS agents, where people pay in and take out cash
- Higher limits after an ID check (NIN or BVN)
- More languages: Hausa, Yoruba, Igbo
- Moving to keys held by users instead of the backend

## License

MIT
