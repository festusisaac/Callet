-- Callet schema. All tables are service-role only (RLS on, no policies):
-- the Edge Functions are the only clients.
--
-- Phone numbers are stored two ways:
--   phone_hash  HMAC-SHA256(PHONE_HASH_SECRET, e164), hex. Used for lookup; same value goes on-chain.
--   phone_enc   AES-GCM(PHONE_ENC_KEY, e164), base64. Needed to place callback / notification calls.

create table users (
  id                  uuid primary key default gen_random_uuid(),
  phone_hash          text not null unique,
  phone_enc           text not null,
  phone_last4         text not null,
  display_name        text,
  -- 'unclaimed': someone sent money to this number before it registered.
  status              text not null default 'unclaimed' check (status in ('unclaimed', 'active')),
  pin_hash            text,
  pin_salt            text,
  failed_pin_attempts int not null default 0,
  locked_until        timestamptz,
  wallet_id           text not null unique,   -- hex of the 32-byte on-chain wallet id
  wallet_pubkey       text not null unique,
  vault_pubkey        text not null unique,
  created_at          timestamptz not null default now(),
  activated_at        timestamptz
);

create table pending_registrations (
  phone_hash   text primary key,
  phone_enc    text not null,
  display_name text not null,
  pin_hash     text not null,
  pin_salt     text not null,
  attempts     int not null default 0,
  created_at   timestamptz not null default now(),
  expires_at   timestamptz not null
);

-- One row per phone call. The id is passed to the voice agent as a dynamic
-- variable and sent back with every tool call, so the backend always knows the
-- real phone number of the call (the LLM never supplies it).
create table call_sessions (
  id              uuid primary key,
  phone_hash      text not null,
  phone_enc       text not null,
  direction       text not null check (direction in ('inbound', 'outbound')),
  purpose         text not null,  -- inbound | verify_registration | payment_received
  call_sid        text,
  pin_verified_at timestamptz,
  created_at      timestamptz not null default now(),
  expires_at      timestamptz not null
);

create table contacts (
  id          uuid primary key default gen_random_uuid(),
  owner_id    uuid not null references users (id) on delete cascade,
  name        text not null,
  phone_hash  text not null,
  phone_enc   text not null,
  phone_last4 text not null,
  is_guardian boolean not null default false,
  created_at  timestamptz not null default now(),
  unique (owner_id, phone_hash)
);
create index contacts_owner_idx on contacts (owner_id);

create table payments (
  id           uuid primary key default gen_random_uuid(),
  sender_id    uuid not null references users (id),
  recipient_id uuid not null references users (id),
  amount_units bigint not null check (amount_units > 0),  -- USDC base units (6 decimals)
  status       text not null default 'pending' check (status in ('pending', 'confirmed', 'rejected', 'failed')),
  signature    text,
  error        text,
  created_at   timestamptz not null default now(),
  confirmed_at timestamptz
);
create index payments_created_idx on payments (created_at desc);

alter table users                 enable row level security;
alter table pending_registrations enable row level security;
alter table call_sessions         enable row level security;
alter table contacts              enable row level security;
alter table payments              enable row level security;
