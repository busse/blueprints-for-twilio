-- Schema and row-level security for one scenario: a visit a customer wants
-- moved to a weekend, which the business doesn't allow without a
-- supervisor's approval.
--
-- Cut from the working app's schema and trimmed: businesses, memberships,
-- customers, visits, each business's policy, proposals, passkeys, and the
-- audit trail. Every business-scoped table carries business_id, and rows
-- that point at other rows in the same business use composite foreign keys
-- on (id, business_id), so no row can point into another business, even
-- when the service role writes it.
--
-- Row-level security denies by default. Every policy is a read policy, no
-- API role holds a table write, and every change goes through an audited
-- function in the next migration.

create extension if not exists pgcrypto with schema extensions;

-- A UUIDv7: 48 bits of Unix milliseconds, then random bits, with the
-- version and variant set. A2H asks for UUIDv7 interaction and message
-- ids, and Postgres 17 has no generator, so this builds one from
-- gen_random_uuid() (version 4) by overwriting the time bits and turning
-- version 4 into 7 (bits 52 and 53 of the 16 bytes).
create or replace function public.uuid_v7()
returns uuid
language sql volatile set search_path = public, pg_temp as $$
  select encode(
    set_bit(set_bit(
      overlay(uuid_send(gen_random_uuid())
              placing substring(int8send(floor(extract(epoch from clock_timestamp()) * 1000)::bigint) from 3)
              from 1 for 6),
      52, 1), 53, 1),
    'hex')::uuid
$$;

-- ------------------------------------------------------------ enums

create type public.member_role as enum ('admin', 'supervisor', 'scheduler', 'agent');
create type public.visit_status as enum ('scheduled', 'confirmed', 'cancelled');
create type public.policy_rule as enum ('weekend', 'outside_business_hours');
create type public.proposal_decision as enum ('approve', 'decline');
create type public.proposal_status as enum ('pending', 'approved', 'declined', 'expired');

-- ------------------------------------------------------------ tables

create table public.businesses (
  id        uuid primary key default gen_random_uuid(),
  slug      text not null unique check (slug ~ '^[a-z0-9][a-z0-9-]*$'),
  name      text not null check (length(trim(name)) between 1 and 120),
  time_zone text not null check (time_zone ~ '^[A-Za-z]+(/[A-Za-z_]+)+$')
);

-- A person's role in a business. An inactive membership is a stranger
-- everywhere. The agent is the automated assistant: a normal auth user
-- with one membership, so every function sees it as a caller with a role.
create table public.memberships (
  id           uuid primary key default gen_random_uuid(),
  business_id  uuid not null references public.businesses (id) on delete cascade,
  user_id      uuid not null references auth.users (id) on delete cascade,
  role         public.member_role not null,
  display_name text not null check (length(trim(display_name)) between 1 and 80),
  active       boolean not null default true,
  created_at   timestamptz not null default now(),
  unique (business_id, user_id)
);

-- What the assistant may do alone. An unanswered proposal can never
-- default to approval, whatever a business sets.
create table public.business_policies (
  business_id             uuid primary key references public.businesses (id) on delete cascade,
  weekends_allowed        boolean not null,
  business_hours_start    time not null,
  business_hours_end      time not null,
  proposal_expiry_minutes integer not null check (proposal_expiry_minutes between 5 and 2880),
  expiry_outcome          public.proposal_decision not null default 'decline',
  constraint business_policies_hours check (business_hours_start < business_hours_end),
  constraint business_policies_expiry_never_approves check (expiry_outcome <> 'approve')
);

create table public.customers (
  id          uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses (id) on delete cascade,
  full_name   text not null check (length(trim(full_name)) between 1 and 120),
  phone       text not null check (phone ~ '^\+[1-9][0-9]{7,14}$'),
  unique (id, business_id),
  unique (business_id, phone)
);

create table public.visits (
  id          uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses (id) on delete cascade,
  customer_id uuid not null,
  service     text not null check (length(trim(service)) between 1 and 80),
  status      public.visit_status not null default 'scheduled',
  starts_at   timestamptz not null,
  ends_at     timestamptz not null,
  updated_at  timestamptz not null default now(),
  unique (id, business_id),
  foreign key (customer_id, business_id) references public.customers (id, business_id) on delete cascade,
  constraint visits_time_order check (ends_at > starts_at and ends_at <= starts_at + interval '12 hours')
);

-- One row per registered passkey. The public key is the credential's COSE
-- key as a JWK. It isn't secret, but only its owner and the business's
-- admins read the row. A removed passkey keeps its row, so the decisions
-- it signed still name it, and it can never sign again.
create table public.passkey_credentials (
  id            uuid primary key default gen_random_uuid(),
  business_id   uuid not null references public.businesses (id) on delete cascade,
  user_id       uuid not null references auth.users (id) on delete cascade,
  credential_id text not null unique check (credential_id ~ '^[A-Za-z0-9_-]+$' and length(credential_id) between 16 and 1400),
  public_key    jsonb not null check (jsonb_typeof(public_key) = 'object' and length(public_key::text) <= 2000),
  algorithm     integer not null check (algorithm in (-7, -257)),
  sign_count    bigint not null default 0 check (sign_count between 0 and 4294967295),
  label         text not null check (length(label) between 1 and 60),
  created_at    timestamptz not null default now(),
  last_used_at  timestamptz,
  removed_at    timestamptz,
  removed_by    uuid references auth.users (id),
  unique (id, business_id)
);

-- The number an approval request would be texted to, per person. Personal
-- data, so only its owner reads it. The service role sets it. The
-- blueprint never sends a text (see the README), and builds the A2H
-- request's channel from this row.
create table public.approval_numbers (
  business_id uuid not null references public.businesses (id) on delete cascade,
  user_id     uuid not null references auth.users (id) on delete cascade,
  phone       text not null check (phone ~ '^\+[1-9][0-9]{7,14}$'),
  primary key (business_id, user_id)
);

-- A change outside policy, waiting for a supervisor. The id is the A2H
-- interaction id, and a2h_request_message_id is the AUTHORIZE request's
-- message id, so a RESPONSE can name the request it answers.
create table public.proposals (
  id                       uuid primary key default public.uuid_v7(),
  business_id              uuid not null references public.businesses (id) on delete cascade,
  visit_id                 uuid not null,
  requested_starts_at      timestamptz not null,
  requested_ends_at        timestamptz not null,
  original_starts_at       timestamptz not null,
  original_ends_at         timestamptz not null,
  rules                    public.policy_rule[] not null check (cardinality(rules) >= 1),
  evidence                 jsonb not null default '{}'::jsonb check (jsonb_typeof(evidence) = 'object' and length(evidence::text) <= 4000),
  recommendation           public.proposal_decision not null,
  status                   public.proposal_status not null default 'pending',
  expires_at               timestamptz not null,
  default_outcome          public.proposal_decision not null,
  a2h_request_message_id   uuid not null default public.uuid_v7(),
  created_by               uuid not null references auth.users (id),
  created_at               timestamptz not null default now(),
  decided_by               uuid references auth.users (id),
  decided_at               timestamptz,
  decided_credential_id    uuid,
  decided_credential_label text,
  -- The WebAuthn assertion that signed the decision, kept as A2H evidence.
  decided_assertion        jsonb check (decided_assertion is null or (jsonb_typeof(decided_assertion) = 'object' and length(decided_assertion::text) <= 12000)),
  -- The nonce behind the challenge that assertion signed. The challenge row
  -- is deleted later, and this is what rebuilds the challenge.
  decided_nonce            text,
  foreign key (visit_id, business_id) references public.visits (id, business_id) on delete cascade,
  foreign key (decided_credential_id, business_id) references public.passkey_credentials (id, business_id),
  unique (id, business_id),
  constraint proposals_requested_order check (requested_ends_at > requested_starts_at),
  constraint proposals_default_never_approves check (default_outcome <> 'approve'),
  -- A pending proposal has no decision. A decided one names who decided
  -- and the passkey that signed. An expired one names neither.
  constraint proposals_decided_shape check (
    case status
      when 'pending' then decided_at is null and decided_by is null and decided_credential_id is null and decided_assertion is null
      when 'expired' then decided_at is not null and decided_by is null and decided_credential_id is null and decided_assertion is null
      else decided_at is not null and decided_by is not null and decided_credential_id is not null and decided_assertion is not null
    end
  )
);

create unique index proposals_one_pending_idx on public.proposals (visit_id) where (status = 'pending');

-- Single-use WebAuthn challenges, bound to the purpose, the user, the
-- business, and for a decision the proposal and the decision. No API role
-- reads a row.
create table public.passkey_challenges (
  id          uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses (id) on delete cascade,
  user_id     uuid not null references auth.users (id) on delete cascade,
  purpose     text not null check (purpose in ('register', 'decide')),
  proposal_id uuid,
  decision    public.proposal_decision,
  nonce       text not null,
  challenge   text not null,
  expires_at  timestamptz not null,
  used_at     timestamptz,
  foreign key (proposal_id, business_id) references public.proposals (id, business_id) on delete cascade,
  constraint passkey_challenges_shape check ((purpose = 'decide') = (proposal_id is not null and decision is not null))
);

-- The HMAC key the Worker and this database share. One row at most, set by
-- the service role, never read by an API role.
create table public.passkey_verifier (
  singleton boolean primary key default true check (singleton),
  key       bytea not null check (length(key) >= 32),
  set_at    timestamptz not null default now()
);

create table public.audit_log (
  id          bigint generated always as identity primary key,
  business_id uuid not null references public.businesses (id) on delete cascade,
  actor_id    uuid,
  action      text not null check (action in (
    'visit.rescheduled', 'proposal.created', 'proposal.approved', 'proposal.declined',
    'proposal.expired', 'passkey.registered', 'passkey.removed')),
  entity_id   uuid,
  detail      jsonb not null default '{}'::jsonb,
  created_at  timestamptz not null default now()
);

-- ------------------------------------------------------------ row-level security

-- SECURITY DEFINER so policies can read memberships without recursing
-- through row-level security. Every such function sets search_path with
-- pg_temp last, so a temporary table can't shadow a real one.
create or replace function public.is_member(target uuid)
returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select exists (select 1 from memberships where business_id = target and user_id = auth.uid() and active)
$$;

create or replace function public.has_role(target uuid, roles public.member_role[])
returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select exists (
    select 1 from memberships
    where business_id = target and user_id = auth.uid() and active and role = any (roles))
$$;

alter table public.businesses          enable row level security;
alter table public.memberships         enable row level security;
alter table public.business_policies   enable row level security;
alter table public.customers           enable row level security;
alter table public.visits              enable row level security;
alter table public.passkey_credentials enable row level security;
alter table public.proposals           enable row level security;
alter table public.passkey_challenges  enable row level security;
alter table public.approval_numbers    enable row level security;
alter table public.passkey_verifier    enable row level security;
alter table public.audit_log           enable row level security;

create policy businesses_read on public.businesses for select using (is_member(id));
create policy memberships_read on public.memberships for select using (is_member(business_id));
create policy business_policies_read on public.business_policies for select using (is_member(business_id));
create policy customers_read on public.customers for select using (is_member(business_id));
create policy visits_read on public.visits for select using (is_member(business_id));
create policy proposals_read on public.proposals for select using (is_member(business_id));
create policy passkey_credentials_read_own on public.passkey_credentials
  for select using (user_id = auth.uid() and is_member(business_id));
create policy passkey_credentials_read_admin on public.passkey_credentials
  for select using (has_role(business_id, array['admin']::public.member_role[]));
create policy approval_numbers_read_own on public.approval_numbers
  for select using (user_id = auth.uid() and is_member(business_id));
create policy audit_log_read on public.audit_log
  for select using (has_role(business_id, array['admin']::public.member_role[]));
-- passkey_challenges and passkey_verifier have no policy, and the API
-- roles hold no grant on them either.

-- ------------------------------------------------------------ grants

revoke all on all tables in schema public from anon, authenticated;
revoke all on all sequences in schema public from anon, authenticated;
grant select on public.businesses, public.memberships, public.business_policies, public.customers,
  public.visits, public.passkey_credentials, public.proposals, public.approval_numbers, public.audit_log to anon, authenticated;
grant all on all tables in schema public to service_role;
grant all on all sequences in schema public to service_role;
alter default privileges in schema public revoke all on tables from anon, authenticated;
alter default privileges in schema public revoke all on sequences from anon, authenticated;
alter default privileges in schema public revoke execute on functions from public, anon, authenticated;

revoke execute on all functions in schema public from public, anon, authenticated;
grant execute on function public.is_member(uuid) to anon, authenticated, service_role;
grant execute on function public.has_role(uuid, public.member_role[]) to anon, authenticated, service_role;
grant execute on function public.uuid_v7() to service_role;
