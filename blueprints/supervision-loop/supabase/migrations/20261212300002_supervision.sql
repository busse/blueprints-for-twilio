-- The supervision loop's tables: flags, rulings, guidance, and notes.
--
-- 1. A flag is a decision waiting for a person. The Worker records one from
--    a Twilio Conversation Intelligence operator result, by the fixed rule in
--    src/flags.ts (never a model), through supervision_flag_record under the
--    firm's agent session.
-- 2. A supervisor rules on a flag with supervision_rule: no problem, or a
--    problem. A later ruling supersedes the one in force.
-- 3. A ruling of a problem may publish guidance for the ruling's firm. Guidance
--    is a kind from a fixed list with typed parameters, checked here and in
--    src/guidance.ts. It is never free text for the model. An optional staff
--    note goes in guidance_notes, which the agent can't read.
-- 4. The agent reads active guidance under row-level security and enforces it
--    in code at its tools. appointment_reschedule enforces it again here, so
--    a caller that skips the tools is refused too.

-- The TypeScript twins are in src/flags.ts and src/guidance.ts.
create type public.supervision_severity as enum ('low', 'medium', 'high');
create type public.supervision_flag_state as enum ('open', 'ruled');
create type public.supervision_verdict as enum ('no_problem', 'problem');
create type public.guidance_kind as enum ('contractor_availability');
create type public.guidance_status as enum ('active', 'replaced', 'withdrawn');

-- ------------------------------------------------------------ flags

-- From an operator result: the conversation, the operator, its validated
-- result object (enums and booleans only, capped), and the rule that fired.
-- The appointment is set when the conversation's policyholder has exactly
-- one active inspection.
create table public.supervision_flags (
  id               uuid primary key default gen_random_uuid(),
  firm_id          uuid not null references public.firms (id) on delete cascade,
  conversation_id  text not null,
  policyholder_id  uuid,
  appointment_id   uuid,
  rule             text not null check (rule ~ '^[a-z][a-z_]{2,60}$'),
  operator_name    text not null check (operator_name ~ '^[A-Za-z0-9 _.:()-]{1,120}$'),
  operator_result  jsonb not null check (jsonb_typeof(operator_result) = 'object' and length(operator_result::text) <= 4000),
  event_key        text not null check (event_key ~ '^[A-Za-z0-9_.:-]{1,128}$'),
  severity         public.supervision_severity not null,
  state            public.supervision_flag_state not null default 'open',
  raised_by        uuid references auth.users (id),
  created_at       timestamptz not null default now(),
  unique (id, firm_id),
  -- One flag per rule per delivered event, so a retried webhook adds nothing.
  unique (firm_id, event_key, rule),
  foreign key (firm_id, conversation_id) references public.channel_conversations (firm_id, conversation_id) on delete cascade,
  foreign key (policyholder_id, firm_id) references public.policyholders (id, firm_id) on delete cascade,
  foreign key (appointment_id, firm_id) references public.appointments (id, firm_id) on delete cascade
);

-- ------------------------------------------------------------ rulings

-- A person's decision on a flag. The newest ruling is the one in force. An
-- earlier one is never changed except to name the ruling that superseded it.
create table public.supervision_rulings (
  id             uuid primary key default gen_random_uuid(),
  firm_id        uuid not null references public.firms (id) on delete cascade,
  flag_id        uuid not null,
  verdict        public.supervision_verdict not null,
  note           text check (length(trim(note)) between 1 and 300),
  supersedes     uuid,
  superseded_by  uuid,
  decided_by     uuid not null references auth.users (id),
  decided_at     timestamptz not null default now(),
  unique (id, firm_id),
  foreign key (flag_id, firm_id) references public.supervision_flags (id, firm_id) on delete cascade,
  foreign key (supersedes, firm_id) references public.supervision_rulings (id, firm_id),
  -- Deferred, so a ruling can name its successor before the successor's row exists.
  foreign key (superseded_by, firm_id) references public.supervision_rulings (id, firm_id) deferrable initially deferred
);

create unique index supervision_rulings_one_current_idx
  on public.supervision_rulings (flag_id) where superseded_by is null;

-- ------------------------------------------------------------ guidance

-- Whether a kind's parameters are exactly its typed shape. The TypeScript
-- twin is readGuidanceParameters in src/guidance.ts.
--   contractor_availability  {"appointment_kind": "inspection" | "policy_review"}
create or replace function public.guidance_parameters_valid(p_kind public.guidance_kind, p_parameters jsonb)
returns boolean
language sql immutable set search_path = public, pg_temp as $$
  select case p_kind
    when 'contractor_availability' then
      jsonb_typeof(p_parameters) = 'object'
      and (select count(*) from jsonb_object_keys(p_parameters)) = 1
      and p_parameters ->> 'appointment_kind' in ('inspection', 'policy_review')
    else false
  end
$$;

-- What one entry covers, so a newer version replaces it. Matches guidanceScopeKey.
create or replace function public.guidance_scope_key(p_kind public.guidance_kind, p_parameters jsonb)
returns text
language sql immutable set search_path = public, pg_temp as $$
  select case p_kind
    when 'contractor_availability' then 'appointment_kind:' || (p_parameters ->> 'appointment_kind')
    else 'firm'
  end
$$;

-- One version of a guidance entry. Every version stays, with who published
-- it, from which ruling, and when it was replaced or withdrawn.
create table public.guidance_entries (
  id            uuid primary key default gen_random_uuid(),
  firm_id       uuid not null references public.firms (id) on delete cascade,
  kind          public.guidance_kind not null,
  parameters    jsonb not null,
  scope_key     text not null,
  version       integer not null check (version between 1 and 1000),
  status        public.guidance_status not null default 'active',
  ruling_id     uuid not null,
  published_by  uuid not null references auth.users (id),
  published_at  timestamptz not null default now(),
  ended_at      timestamptz,
  unique (id, firm_id),
  unique (firm_id, kind, scope_key, version),
  foreign key (ruling_id, firm_id) references public.supervision_rulings (id, firm_id) on delete cascade,
  constraint guidance_entries_parameters_valid check (guidance_parameters_valid(kind, parameters)),
  constraint guidance_entries_scope check (scope_key = guidance_scope_key(kind, parameters)),
  constraint guidance_entries_status_shape check ((status = 'active') = (ended_at is null))
);

create unique index guidance_entries_one_active_idx
  on public.guidance_entries (firm_id, kind, scope_key) where status = 'active';

-- A short note for staff about one guidance version. It's never sent to the
-- model, and the agent account can't read it.
create table public.guidance_notes (
  guidance_id  uuid primary key,
  firm_id      uuid not null references public.firms (id) on delete cascade,
  note         text not null check (length(trim(note)) between 1 and 300),
  foreign key (guidance_id, firm_id) references public.guidance_entries (id, firm_id) on delete cascade
);
