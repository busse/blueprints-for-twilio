-- Schema. Every table that holds a firm's data carries firm_id, and a row
-- that points at another row in the same firm uses a composite foreign key
-- on (id, firm_id), so no row can reference a row in another firm, even one
-- the service role writes.

-- The GiST exclusion constraint on appointments needs btree_gist.
create extension if not exists btree_gist with schema extensions;

create table public.firms (
  id         uuid primary key default gen_random_uuid(),
  slug       text not null unique check (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  name       text not null,
  time_zone  text not null,
  opens_at   time not null default '08:00',
  closes_at  time not null default '17:00',
  constraint firms_hours check (opens_at < closes_at)
);

-- The agent is the automated assistant: a normal auth user with one
-- membership in one firm. A supervisor rules on flags and publishes guidance.
create table public.memberships (
  user_id  uuid not null references auth.users (id) on delete cascade,
  firm_id  uuid not null references public.firms (id) on delete cascade,
  role     text not null check (role in ('agent', 'supervisor')),
  active   boolean not null default true,
  primary key (user_id, firm_id)
);

create table public.adjusters (
  id       uuid primary key default gen_random_uuid(),
  firm_id  uuid not null references public.firms (id) on delete cascade,
  name     text not null,
  unique (id, firm_id)
);

create table public.policyholders (
  id       uuid primary key default gen_random_uuid(),
  firm_id  uuid not null references public.firms (id) on delete cascade,
  name     text not null,
  phone    text not null check (phone ~ '^\+[1-9][0-9]{7,14}$'),
  unique (id, firm_id),
  unique (firm_id, phone)
);

-- The TypeScript twins are GuidanceAppointmentKind in src/guidance.ts and
-- the context type in src/database.ts.
create type public.appointment_kind as enum ('inspection', 'policy_review');
create type public.appointment_status as enum ('scheduled', 'confirmed', 'completed', 'cancelled');

-- contractor_phone names the third party who must attend, when there is one.
-- Contractor guidance reads it. The model never sees it.
create table public.appointments (
  id                uuid primary key default gen_random_uuid(),
  firm_id           uuid not null references public.firms (id) on delete cascade,
  policyholder_id   uuid not null,
  adjuster_id       uuid not null,
  kind              public.appointment_kind not null,
  status            public.appointment_status not null default 'scheduled',
  starts_at         timestamptz not null,
  ends_at           timestamptz not null,
  contractor_phone  text check (contractor_phone ~ '^\+[1-9][0-9]{7,14}$'),
  unique (id, firm_id),
  foreign key (policyholder_id, firm_id) references public.policyholders (id, firm_id) on delete cascade,
  foreign key (adjuster_id, firm_id) references public.adjusters (id, firm_id) on delete cascade,
  constraint appointments_order check (starts_at < ends_at),
  -- One adjuster can't be in two places at once.
  constraint appointments_no_overlap exclude using gist (
    adjuster_id with =, tstzrange(starts_at, ends_at) with &&
  ) where (status in ('scheduled', 'confirmed'))
);

-- The conversations this firm's own channel handled. A Twilio Conversation
-- Intelligence result names a conversation id and nothing else, so the
-- webhook finds the firm here. A conversation id belongs to one firm at most.
create table public.channel_conversations (
  firm_id          uuid not null references public.firms (id) on delete cascade,
  conversation_id  text not null unique check (conversation_id ~ '^[A-Za-z0-9_.:-]{1,128}$'),
  policyholder_id  uuid not null,
  created_at       timestamptz not null default now(),
  primary key (firm_id, conversation_id),
  foreign key (policyholder_id, firm_id) references public.policyholders (id, firm_id) on delete cascade
);

-- When a contractor named on the firm's appointments can attend, as weekly
-- windows in the firm's time zone, keyed by the contractor's number.
-- Weekdays are ISO: 1 is Monday and 7 is Sunday. Written by the service
-- role only.
create table public.contractor_availability (
  id                uuid primary key default gen_random_uuid(),
  firm_id           uuid not null references public.firms (id) on delete cascade,
  contractor_phone  text not null check (contractor_phone ~ '^\+[1-9][0-9]{7,14}$'),
  weekday           smallint not null check (weekday between 1 and 7),
  starts_at         time not null,
  ends_at           time not null,
  constraint contractor_availability_order check (starts_at < ends_at),
  unique (firm_id, contractor_phone, weekday, starts_at)
);
