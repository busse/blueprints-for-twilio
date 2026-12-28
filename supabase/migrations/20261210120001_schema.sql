-- Schema. Migrations run in this order: schema, row-level security,
-- audited functions, then the explicit permissions. Invariants live in the
-- database (CHECKs, an exclusion constraint, and functions) and in a pure
-- TypeScript twin under src/domain/. Any rule change edits both.
--
-- Every tenant-scoped table carries firm_id. Rows that point at other rows
-- in the same firm use composite foreign keys on (id, firm_id), so a row
-- can never reference a row in another firm, even when written by the
-- service role.

-- The exclusion constraint on appointments compares adjuster ids with a
-- GiST index, which needs the btree_gist operator classes.
create extension if not exists btree_gist with schema extensions;

-- ------------------------------------------------------------ enums

-- The TypeScript twin is MEMBER_ROLES in src/domain/roles.ts. An agent is
-- the automated scheduling assistant. It is a normal auth user with one
-- membership in one firm, so every audited function sees it as a caller
-- with a role, and its permissions are limited in role_permissions.
create type public.member_role as enum ('admin', 'supervisor', 'adjuster', 'viewer', 'agent');

-- The TypeScript twin is FIRM_KINDS in src/domain/firms.ts.
create type public.firm_kind as enum ('adjusting_firm', 'carrier_claims_office');

create type public.line_of_business as enum ('property', 'auto');

create type public.claim_status as enum ('open', 'closed');

-- How a policyholder's choice about automated messages was recorded.
create type public.consent_source as enum ('claim_intake', 'sms_reply', 'phone_call');

-- The TypeScript twins are APPOINTMENT_KINDS and APPOINTMENT_STATUSES in
-- src/domain/appointments.ts.
create type public.appointment_kind as enum ('inspection', 'policy_review');
create type public.appointment_status as enum ('scheduled', 'confirmed', 'completed', 'cancelled');

-- The rules policy_check can trigger, in the order it reports them. The
-- TypeScript twin is POLICY_RULES in src/domain/policy.ts.
create type public.policy_rule as enum (
  'past_deadline',
  'weekend',
  'outside_business_hours',
  'different_adjuster',
  'out_of_territory',
  'cancellation'
);

-- Topics a policyholder may raise. Scheduling is the only one a firm may
-- leave to the agent. The others are locked to a person (see
-- firm_policies_person_only_locked below).
create type public.request_topic as enum (
  'scheduling',
  'coverage',
  'claim_value',
  'liability',
  'payment'
);

create type public.proposal_change as enum ('move', 'cancel');
create type public.proposal_decision as enum ('approve', 'decline');
create type public.proposal_status as enum ('pending', 'approved', 'declined', 'expired');

create type public.receipt_channel as enum ('sms', 'voice');
create type public.receipt_outcome as enum (
  'confirmed',
  'rescheduled',
  'proposal_created',
  'handed_to_person',
  'no_action'
);

-- Why the assistant passed a conversation to a person, and where a handoff
-- is in its life. The TypeScript twins are HANDOFF_REASONS and
-- HANDOFF_STATUSES in src/domain/handoffs.ts. unknown_number is a caller or
-- sender whose number is not a policyholder's in the firm.
create type public.handoff_reason as enum (
  'person_only_topic',
  'asked_for_person',
  'unclear',
  'cannot_help',
  'guardrail',
  'technical',
  'unknown_number'
);
create type public.handoff_status as enum ('open', 'claimed', 'closed');

-- A processed inbound webhook event is claimed while its turn runs and
-- completed when the turn is done. The TypeScript twin is
-- INBOUND_EVENT_CLAIMS in src/domain/handoffs.ts.
create type public.inbound_event_status as enum ('processing', 'completed');

-- ------------------------------------------------------------ firms

-- A firm is a tenant. Every tenant-scoped row carries firm_id. The time
-- zone decides what business hours and weekends mean for the firm.
create table public.firms (
  id         uuid primary key default gen_random_uuid(),
  slug       text not null unique check (slug ~ '^[a-z0-9][a-z0-9-]*$'),
  name       text not null check (length(trim(name)) between 1 and 120),
  kind       public.firm_kind not null,
  time_zone  text not null check (time_zone ~ '^[A-Za-z]+(/[A-Za-z_]+)+$'),
  created_at timestamptz not null default now()
);

-- ------------------------------------------------------------ offices

create table public.offices (
  id         uuid primary key default gen_random_uuid(),
  firm_id    uuid not null references public.firms (id) on delete cascade,
  name       text not null check (length(trim(name)) between 1 and 80),
  created_at timestamptz not null default now(),
  unique (firm_id, name),
  unique (id, firm_id)
);

-- ------------------------------------------------------------ memberships

-- Links a Supabase auth user to a firm with a role. A membership with
-- active = false is a deactivated user. They can still authenticate, but
-- every policy treats them as a stranger (zero rows, zero writes).
--
-- Appointments, claims, and territories refer to an adjuster by membership
-- id, which keeps those references inside the firm. An adjuster belongs
-- to exactly one office.
create table public.memberships (
  id           uuid primary key default gen_random_uuid(),
  firm_id      uuid not null references public.firms (id) on delete cascade,
  user_id      uuid not null references auth.users (id) on delete cascade,
  role         public.member_role not null,
  office_id    uuid,
  display_name text not null check (length(trim(display_name)) between 1 and 80),
  active       boolean not null default true,
  created_at   timestamptz not null default now(),
  unique (firm_id, user_id),
  unique (id, firm_id),
  foreign key (office_id, firm_id) references public.offices (id, firm_id),
  constraint memberships_adjuster_has_office check (role <> 'adjuster' or office_id is not null)
);

-- ------------------------------------------------------------ territories

-- A named area an office covers, identified by a list of five-digit
-- postal codes.
create table public.territories (
  id           uuid primary key default gen_random_uuid(),
  firm_id      uuid not null references public.firms (id) on delete cascade,
  office_id    uuid not null,
  name         text not null check (length(trim(name)) between 1 and 80),
  postal_codes text[] not null check (
    cardinality(postal_codes) between 1 and 200
    and array_to_string(postal_codes, ',') ~ '^[0-9]{5}(,[0-9]{5})*$'
  ),
  created_at   timestamptz not null default now(),
  unique (firm_id, name),
  unique (id, firm_id),
  foreign key (office_id, firm_id) references public.offices (id, firm_id) on delete cascade
);

-- Which adjusters cover which territory.
create table public.territory_adjusters (
  firm_id      uuid not null references public.firms (id) on delete cascade,
  territory_id uuid not null,
  adjuster_id  uuid not null,
  primary key (territory_id, adjuster_id),
  foreign key (territory_id, firm_id) references public.territories (id, firm_id) on delete cascade,
  foreign key (adjuster_id, firm_id) references public.memberships (id, firm_id) on delete cascade
);

-- ------------------------------------------------------------ policyholders

-- Policyholders have no login. Consent to automated messages is recorded
-- with when and how it was given or withdrawn.
create table public.policyholders (
  id                  uuid primary key default gen_random_uuid(),
  firm_id             uuid not null references public.firms (id) on delete cascade,
  full_name           text not null check (length(trim(full_name)) between 1 and 120),
  phone               text not null check (phone ~ '^\+[1-9][0-9]{7,14}$'),
  postal_code         text not null check (postal_code ~ '^[0-9]{5}$'),
  messaging_consent   boolean not null,
  consent_recorded_at timestamptz not null,
  consent_source      public.consent_source not null,
  preferred_language  text check (preferred_language ~ '^[a-z]{2}$'),
  created_at          timestamptz not null default now(),
  unique (id, firm_id)
);

-- ------------------------------------------------------------ claims

create table public.claims (
  id                   uuid primary key default gen_random_uuid(),
  firm_id              uuid not null references public.firms (id) on delete cascade,
  claim_number         text not null check (claim_number ~ '^[A-Z0-9][A-Z0-9-]{3,19}$'),
  policyholder_id      uuid not null,
  line_of_business     public.line_of_business not null,
  loss_date            date not null,
  filed_at             timestamptz not null,
  assigned_adjuster_id uuid,
  status               public.claim_status not null default 'open',
  created_by           uuid references auth.users (id),
  created_at           timestamptz not null default now(),
  unique (firm_id, claim_number),
  unique (id, firm_id),
  foreign key (policyholder_id, firm_id) references public.policyholders (id, firm_id) on delete cascade,
  foreign key (assigned_adjuster_id, firm_id) references public.memberships (id, firm_id)
);

-- ------------------------------------------------------------ appointments

-- An inspection carries the deadline it must finish by, set at booking
-- from the claim's filing time and the firm's policy. A policy review has
-- no deadline. The exclusion constraint keeps an adjuster's active
-- appointments from overlapping, even if two writes race. The audited
-- functions check the same thing first, so a caller gets a clear refusal.
create table public.appointments (
  id                  uuid primary key default gen_random_uuid(),
  firm_id             uuid not null references public.firms (id) on delete cascade,
  claim_id            uuid not null,
  adjuster_id         uuid not null,
  kind                public.appointment_kind not null,
  status              public.appointment_status not null default 'scheduled',
  starts_at           timestamptz not null,
  ends_at             timestamptz not null,
  inspection_deadline timestamptz,
  contractor_name     text check (length(trim(contractor_name)) between 1 and 120),
  contractor_phone    text check (contractor_phone ~ '^\+[1-9][0-9]{7,14}$'),
  created_by          uuid references auth.users (id),
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  unique (id, firm_id),
  foreign key (claim_id, firm_id) references public.claims (id, firm_id) on delete cascade,
  foreign key (adjuster_id, firm_id) references public.memberships (id, firm_id),
  constraint appointments_time_order check (
    ends_at > starts_at and ends_at <= starts_at + interval '12 hours'
  ),
  constraint appointments_inspection_deadline check (
    (kind = 'inspection') = (inspection_deadline is not null)
  ),
  constraint appointments_contractor_pair check (
    (contractor_name is null) = (contractor_phone is null)
  ),
  constraint appointments_no_overlap exclude using gist (
    adjuster_id with =,
    tstzrange(starts_at, ends_at) with &&
  ) where (status in ('scheduled', 'confirmed'))
);

create index appointments_firm_starts_idx on public.appointments (firm_id, starts_at);

-- ------------------------------------------------------------ firm policies

-- One row per firm: the settings that decide what the agent may do on its
-- own. The TypeScript twin of the rules that read it is checkPolicy in
-- src/domain/policy.ts.
--
-- Two limits are fixed for every firm, and CHECK constraints hold them:
-- coverage, claim value, liability, and payment questions always go to a
-- person, and an expired proposal never defaults to approval.
create table public.firm_policies (
  firm_id                  uuid primary key references public.firms (id) on delete cascade,
  inspection_deadline_days integer not null check (inspection_deadline_days between 1 and 90),
  business_hours_start     time not null,
  business_hours_end       time not null,
  weekends_allowed         boolean not null,
  adjuster_change_allowed  boolean not null,
  quiet_hours_start        time not null,
  quiet_hours_end          time not null,
  proposal_expiry_minutes  integer not null check (proposal_expiry_minutes between 5 and 2880),
  expiry_outcome           public.proposal_decision not null default 'decline',
  person_only_topics       public.request_topic[] not null
    default array['coverage', 'claim_value', 'liability', 'payment']::public.request_topic[],
  updated_at               timestamptz not null default now(),
  constraint firm_policies_business_hours check (business_hours_start < business_hours_end),
  constraint firm_policies_quiet_hours check (quiet_hours_start <> quiet_hours_end),
  constraint firm_policies_expiry_never_approves check (expiry_outcome <> 'approve'),
  constraint firm_policies_person_only_locked check (
    person_only_topics @> array['coverage', 'claim_value', 'liability', 'payment']::public.request_topic[]
  )
);

-- ------------------------------------------------------------ proposals

-- A change outside policy, waiting for a supervisor. A move carries the
-- requested slot and adjuster. A cancellation carries neither. The default
-- outcome is copied from the firm's policy when the proposal is created,
-- and the same fixed limit applies: it is never approval.
create table public.proposals (
  id                    uuid primary key default gen_random_uuid(),
  firm_id               uuid not null references public.firms (id) on delete cascade,
  appointment_id        uuid not null,
  change                public.proposal_change not null,
  requested_starts_at   timestamptz,
  requested_ends_at     timestamptz,
  requested_adjuster_id uuid,
  rules                 public.policy_rule[] not null check (cardinality(rules) >= 1),
  evidence              jsonb not null default '{}'::jsonb check (
    jsonb_typeof(evidence) = 'object' and length(evidence::text) <= 8000
  ),
  recommendation        public.proposal_decision not null,
  status                public.proposal_status not null default 'pending',
  expires_at            timestamptz not null,
  default_outcome       public.proposal_decision not null,
  decided_by            uuid references auth.users (id),
  decided_at            timestamptz,
  created_by            uuid references auth.users (id),
  created_at            timestamptz not null default now(),
  foreign key (appointment_id, firm_id) references public.appointments (id, firm_id) on delete cascade,
  foreign key (requested_adjuster_id, firm_id) references public.memberships (id, firm_id),
  constraint proposals_change_shape check (
    case change
      when 'move' then requested_starts_at is not null
        and requested_ends_at > requested_starts_at
        and requested_adjuster_id is not null
      else requested_starts_at is null
        and requested_ends_at is null
        and requested_adjuster_id is null
    end
  ),
  constraint proposals_decided_shape check (
    (status = 'pending') = (decided_at is null)
    and (decided_by is null or status in ('approved', 'declined'))
  ),
  constraint proposals_default_never_approves check (default_outcome <> 'approve')
);

-- An appointment has at most one pending proposal at a time.
create unique index proposals_one_pending_idx
  on public.proposals (appointment_id) where (status = 'pending');

-- ------------------------------------------------------------ price list

-- What each kind of usage costs, at list prices, read from the vendors'
-- public pricing pages. The TypeScript twin is PRICE_LIST_VERSIONS in
-- src/domain/prices.ts, and the costs stack suite checks that the two hold
-- the same lines. The TypeScript twin of price_item is PRICE_ITEMS, in the
-- same order, which is the order of a receipt's cost lines.
create type public.price_item as enum (
  'model_input_tokens',
  'model_cache_read_tokens',
  'model_cache_write_tokens',
  'model_output_tokens',
  'sms_outbound_segment',
  'sms_inbound_segment',
  'voice_inbound_local_minute',
  'conversation_relay_minute',
  'voice_transcription_minute',
  'orchestrator_ingestion_characters',
  'memory_generation_characters',
  'memory_recall',
  'intelligence_operator_characters'
);

-- A version holds a full set of lines and takes effect on its date. A
-- receipt is priced by the latest version in effect when it was recorded,
-- and stores the version's name. A new price is a new version. Old
-- versions stay, so every receipt can still be explained.
create table public.price_list_versions (
  version        text primary key check (version ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}[a-z]?$'),
  effective_from date not null unique,
  unique (version, effective_from)
);

-- One price. Model items name the model id, and every other item has none.
-- Each line repeats its version's effective date, which the foreign key
-- holds equal.
create table public.price_lines (
  version         text not null,
  effective_from  date not null,
  item            public.price_item not null,
  model_id        text check (model_id ~ '^[a-z0-9][a-z0-9.-]{0,79}$'),
  unit            text not null check (length(trim(unit)) between 1 and 160),
  unit_quantity   bigint not null check (unit_quantity > 0),
  price_micro_usd bigint not null check (price_micro_usd > 0),
  source_url      text not null check (source_url ~ '^https://[^[:space:]]+$'),
  read_on         date not null,
  foreign key (version, effective_from) references public.price_list_versions (version, effective_from),
  constraint price_lines_one_per_item unique nulls not distinct (version, item, model_id),
  constraint price_lines_model_shape check (
    (item in ('model_input_tokens', 'model_cache_read_tokens', 'model_cache_write_tokens',
              'model_output_tokens')) = (model_id is not null)
  )
);

insert into public.price_list_versions (version, effective_from) values ('2026-12-10', '2026-12-10');

-- Read December 10, 2026. Claude Haiku 5.5 has a higher price for prompts
-- over 100,000 tokens. The agent's manifest caps a turn at 12,000 tokens,
-- so only the lower price is listed.
insert into public.price_lines
  (version, effective_from, item, model_id, unit, unit_quantity, price_micro_usd, source_url, read_on)
values
  ('2026-12-10', '2026-12-10', 'model_input_tokens', 'claude-haiku-5-5',
   'per million input tokens, prompts up to 100,000 tokens', 1000000, 100000,
   'https://platform.claude.com/docs/en/about-claude/pricing', '2026-12-10'),
  ('2026-12-10', '2026-12-10', 'model_output_tokens', 'claude-haiku-5-5',
   'per million output tokens, prompts up to 100,000 tokens', 1000000, 500000,
   'https://platform.claude.com/docs/en/about-claude/pricing', '2026-12-10'),
  ('2026-12-10', '2026-12-10', 'sms_outbound_segment', null,
   'per outbound SMS segment, US', 1, 8300,
   'https://www.twilio.com/en-us/sms/pricing/us', '2026-12-10'),
  ('2026-12-10', '2026-12-10', 'sms_inbound_segment', null,
   'per inbound SMS segment, US', 1, 8300,
   'https://www.twilio.com/en-us/sms/pricing/us', '2026-12-10'),
  ('2026-12-10', '2026-12-10', 'voice_inbound_local_minute', null,
   'per minute to receive a call on a local US number', 1, 8500,
   'https://www.twilio.com/en-us/voice/pricing/us', '2026-12-10'),
  ('2026-12-10', '2026-12-10', 'conversation_relay_minute', null,
   'per Conversation Relay minute', 1, 70000,
   'https://www.twilio.com/en-us/products/conversational-ai/pricing', '2026-12-10'),
  ('2026-12-10', '2026-12-10', 'orchestrator_ingestion_characters', null,
   'per 1,000 characters of Conversation Orchestrator ingestion', 1000, 200,
   'https://www.twilio.com/en-us/products/conversational-ai/pricing', '2026-12-10'),
  ('2026-12-10', '2026-12-10', 'memory_generation_characters', null,
   'per 1,000 characters of Conversation Memory generation, input plus output', 1000, 2800,
   'https://www.twilio.com/en-us/products/conversational-ai/pricing', '2026-12-10'),
  ('2026-12-10', '2026-12-10', 'memory_recall', null,
   'per Conversation Memory recall', 1, 7000,
   'https://www.twilio.com/en-us/products/conversational-ai/pricing', '2026-12-10');

-- The second version, read December 10, 2026 and in effect from December
-- 11, 2026. It repeats every line of the first and adds four: prompt cache
-- reads and 5-minute cache writes for Claude Haiku 5.5 (the cache the model
-- adapter's breakpoint uses), real-time transcription of a call, and
-- Twilio-authored Conversation Intelligence language operators. A real
-- account's usage records showed the first list left out the last two.
-- Transcription is priced per minute and receipts count seconds, so its
-- unit quantity is 60. Receipts the first version priced keep it.
insert into public.price_list_versions (version, effective_from) values ('2026-12-11', '2026-12-11');

insert into public.price_lines
  (version, effective_from, item, model_id, unit, unit_quantity, price_micro_usd, source_url, read_on)
select '2026-12-11', '2026-12-11', item, model_id, unit, unit_quantity, price_micro_usd, source_url, read_on
from public.price_lines where version = '2026-12-10';

insert into public.price_lines
  (version, effective_from, item, model_id, unit, unit_quantity, price_micro_usd, source_url, read_on)
values
  ('2026-12-11', '2026-12-11', 'model_cache_read_tokens', 'claude-haiku-5-5',
   'per million cache hit and refresh tokens, prompts up to 100,000 tokens', 1000000, 10000,
   'https://platform.claude.com/docs/en/about-claude/pricing', '2026-12-10'),
  ('2026-12-11', '2026-12-11', 'model_cache_write_tokens', 'claude-haiku-5-5',
   'per million 5-minute cache write tokens, prompts up to 100,000 tokens', 1000000, 125000,
   'https://platform.claude.com/docs/en/about-claude/pricing', '2026-12-10'),
  ('2026-12-11', '2026-12-11', 'voice_transcription_minute', null,
   'per minute of real-time (streaming) Conversation Intelligence transcription, counted by the second', 60, 27000,
   'https://www.twilio.com/en-us/voice/pricing/us', '2026-12-10'),
  ('2026-12-11', '2026-12-11', 'intelligence_operator_characters', null,
   'per 1,000 characters of Twilio-authored Conversation Intelligence language operators, input plus output', 1000, 5000,
   'https://www.twilio.com/en-us/products/conversational-ai/pricing', '2026-12-10');

-- ------------------------------------------------------------ receipts

-- One row per conversation turn or exchange, with its usage and what it
-- cost at list prices. Firm staff read them. Policyholders have no login,
-- so they never can.
--
-- message_segments counts outbound SMS segments. input_tokens counts every
-- input token, the prompt cache's reads and writes included, as the
-- provider reports them. A usage column that is null was not measured by
-- the channel that recorded the receipt, and receipts written before a
-- column existed hold null in it. The timing columns are for staff to
-- read and never priced: classifier_ms is the topic classifier's time,
-- model_ms and tool_ms the summed time of every model and tool call, and
-- first_token_ms the time to the first token, where the channel knows it.
-- The cost
-- is computed in the database from the usage (receipt_cost), never taken
-- from the caller, and cost_partial is true when any figure that would
-- carry a cost was unmeasured or unpriced.
create table public.receipts (
  id                       uuid primary key default gen_random_uuid(),
  firm_id                  uuid not null references public.firms (id) on delete cascade,
  appointment_id           uuid,
  claim_id                 uuid,
  channel                  public.receipt_channel not null,
  model_name               text not null check (length(trim(model_name)) between 1 and 80),
  input_tokens             integer not null check (input_tokens >= 0),
  output_tokens            integer not null check (output_tokens >= 0),
  message_segments         integer not null check (message_segments >= 0),
  voice_seconds            integer not null check (voice_seconds >= 0),
  latency_ms               integer not null check (latency_ms >= 0),
  tool_calls               integer not null default 0 check (tool_calls between 0 and 100),
  outcome                  public.receipt_outcome not null,
  estimated_cost_micro_usd bigint not null check (estimated_cost_micro_usd >= 0),
  inbound_message_segments     integer check (inbound_message_segments >= 0),
  orchestrator_characters      integer check (orchestrator_characters >= 0),
  memory_generation_characters integer check (memory_generation_characters >= 0),
  memory_recalls               integer check (memory_recalls >= 0),
  cache_read_input_tokens      integer check (cache_read_input_tokens >= 0),
  cache_write_input_tokens     integer check (cache_write_input_tokens >= 0),
  transcription_seconds        integer check (transcription_seconds >= 0),
  intelligence_operator_characters integer check (intelligence_operator_characters >= 0),
  model_calls                  integer check (model_calls between 0 and 100),
  classifier_ms                integer check (classifier_ms >= 0),
  model_ms                     integer check (model_ms >= 0),
  tool_ms                      integer check (tool_ms >= 0),
  first_token_ms               integer check (first_token_ms >= 0),
  -- The price list version that priced the receipt, or null when none was
  -- in effect. The breakdown is what receipt_cost returned.
  price_list_version       text references public.price_list_versions (version),
  cost_breakdown           jsonb not null check (
    jsonb_typeof(cost_breakdown) = 'object' and length(cost_breakdown::text) <= 8000
  ),
  cost_partial             boolean not null,
  -- The agent account that recorded the receipt for its own turn, or null
  -- when the service role wrote it (the seed).
  recorded_by              uuid references auth.users (id),
  created_at               timestamptz not null default now(),
  foreign key (appointment_id, firm_id) references public.appointments (id, firm_id) on delete cascade,
  foreign key (claim_id, firm_id) references public.claims (id, firm_id) on delete cascade,
  constraint receipts_subject check (appointment_id is not null or claim_id is not null),
  constraint receipts_cache_within_input check (
    coalesce(cache_read_input_tokens, 0) + coalesce(cache_write_input_tokens, 0) <= input_tokens
  )
);

-- ------------------------------------------------------------ handoffs

-- A conversation the assistant passed to a person. The assistant records
-- it, and the firm's staff claim and close it. The topic is set when the
-- handoff was for a person-only topic. The summary is a short note for the
-- person who follows up, and it may quote the policyholder, so the staff
-- page escapes it like any other text.
--
-- A handoff names a policyholder, or, when the caller or sender is not a
-- policyholder in the firm, carries only the number they used
-- (contact_phone) with the reason unknown_number. That number is personal
-- data: it is read under the same policy as every other handoff, and the
-- channels never log it.
create table public.handoffs (
  id              uuid primary key default gen_random_uuid(),
  firm_id         uuid not null references public.firms (id) on delete cascade,
  policyholder_id uuid,
  contact_phone   text check (contact_phone ~ '^\+[1-9][0-9]{7,14}$'),
  appointment_id  uuid,
  claim_id        uuid,
  topic           public.request_topic,
  reason          public.handoff_reason not null,
  summary         text not null check (length(summary) between 1 and 300),
  channel         public.receipt_channel not null,
  status          public.handoff_status not null default 'open',
  created_by      uuid references auth.users (id),
  created_at      timestamptz not null default now(),
  claimed_by      uuid references auth.users (id),
  claimed_at      timestamptz,
  closed_by       uuid references auth.users (id),
  closed_at       timestamptz,
  foreign key (policyholder_id, firm_id) references public.policyholders (id, firm_id) on delete cascade,
  foreign key (appointment_id, firm_id) references public.appointments (id, firm_id) on delete cascade,
  foreign key (claim_id, firm_id) references public.claims (id, firm_id) on delete cascade,
  constraint handoffs_status_shape check (
    case status
      when 'open' then claimed_at is null and closed_at is null
      when 'claimed' then claimed_at is not null and claimed_by is not null and closed_at is null
      else closed_at is not null and closed_by is not null
    end
  ),
  constraint handoffs_topic_reason check (topic is null or reason = 'person_only_topic'),
  -- Exactly one of a policyholder and a contact number.
  constraint handoffs_subject check ((policyholder_id is null) = (contact_phone is not null)),
  -- A handoff without a policyholder is an unknown number, with no
  -- appointment, claim, or topic. Every other reason names a policyholder.
  constraint handoffs_unknown_number_shape check (
    (reason = 'unknown_number') = (policyholder_id is null)
    and (policyholder_id is not null or (appointment_id is null and claim_id is null and topic is null))
  )
);

create index handoffs_firm_status_idx on public.handoffs (firm_id, status, created_at desc);

-- handoff_record_unmatched looks up the latest handoff for a number to
-- record at most one per number per firm per 24 hours.
create index handoffs_contact_recent_idx
  on public.handoffs (firm_id, contact_phone, created_at desc) where contact_phone is not null;

-- ------------------------------------------------------------ conversation state

-- What the conversation core asks its host to carry from one turn to the
-- next, for one policyholder in one firm: the turn count, the unclear turns
-- in a row, the turns in a row without an action, the tokens used, the
-- slots it offered, and the actions it completed. conversation_state_save
-- checks the keys and their shapes. The transcript is not stored. A row
-- past its expiry time is treated as absent.
create table public.conversation_states (
  firm_id         uuid not null references public.firms (id) on delete cascade,
  policyholder_id uuid not null,
  appointment_id  uuid,
  state           jsonb not null check (
    jsonb_typeof(state) = 'object' and length(state::text) <= 8000
  ),
  expires_at      timestamptz not null,
  updated_at      timestamptz not null default now(),
  primary key (firm_id, policyholder_id),
  foreign key (policyholder_id, firm_id) references public.policyholders (id, firm_id) on delete cascade,
  foreign key (appointment_id, firm_id) references public.appointments (id, firm_id) on delete cascade
);

-- ------------------------------------------------------------ inbound events

-- Webhook events a channel has taken on, so a retried delivery that lands
-- on another Worker isolate does no second write and sends no second reply.
-- The event id is the one the provider put in the signed body, unique per
-- firm. A claim that stays in processing past its lease can be taken over
-- by a later delivery, which covers a turn that died partway.
create table public.inbound_events (
  firm_id      uuid not null references public.firms (id) on delete cascade,
  event_id     text not null check (event_id ~ '^[A-Za-z0-9_.:-]{1,128}$'),
  channel      public.receipt_channel not null,
  status       public.inbound_event_status not null default 'processing',
  attempts     integer not null default 1 check (attempts between 1 and 20),
  outcome      text check (outcome ~ '^[a-z_]{1,40}$'),
  claimed_at   timestamptz not null default now(),
  completed_at timestamptz,
  primary key (firm_id, event_id),
  constraint inbound_events_status_shape check ((status = 'completed') = (completed_at is not null))
);

-- ------------------------------------------------------------ channel conversations

-- Which Twilio conversation belongs to which firm, as this app saw it. The
-- SMS channel records the conversation of each message it handles, and the
-- voice channel records the conversation of each call it takes, under the
-- firm's agent session. The firm comes from the channel's own routing
-- (the number and the Conversation Configuration the event arrived on),
-- never from anything a caller said. Conversation Intelligence webhooks
-- are routed to a firm by this table alone.
--
-- A Twilio conversation id names one conversation in one account, so it
-- is unique across firms as well as within one. The second unique index
-- makes a conversation recorded for one firm impossible to record for
-- another, even if two writes race.
create table public.channel_conversations (
  firm_id         uuid not null references public.firms (id) on delete cascade,
  conversation_id text not null check (conversation_id ~ '^[A-Za-z0-9_.:-]{1,128}$'),
  channel         public.receipt_channel not null,
  policyholder_id uuid,
  call_sid        text check (call_sid ~ '^CA[0-9a-f]{32}$'),
  first_seen_at   timestamptz not null default now(),
  last_seen_at    timestamptz not null default now(),
  primary key (firm_id, conversation_id),
  foreign key (policyholder_id, firm_id) references public.policyholders (id, firm_id) on delete cascade,
  constraint channel_conversations_call_sid_voice check (call_sid is null or channel = 'voice'),
  constraint channel_conversations_seen_order check (last_seen_at >= first_seen_at)
);

create unique index channel_conversations_one_firm_idx on public.channel_conversations (conversation_id);

-- ------------------------------------------------------------ intelligence events

-- Twilio Conversation Intelligence results for a conversation this app
-- handled: one row per webhook delivery that could be attributed to a firm
-- through channel_conversations. The payload's shape isn't confirmed on a
-- real account, so the row keeps the few fields that were present and well
-- formed, and the payload itself, capped in size. The summary and the
-- payload can hold conversation text, so only the firm's admins and
-- supervisors read this table.
--
-- event_key is the event id the payload carries, or sha256:<hex> of the
-- body when it carries none, so a retried delivery stores nothing new.
create table public.intelligence_events (
  id              uuid primary key default gen_random_uuid(),
  firm_id         uuid not null references public.firms (id) on delete cascade,
  conversation_id text not null,
  event_key       text not null check (event_key ~ '^[A-Za-z0-9_.:-]{1,128}$'),
  operator_name   text check (operator_name ~ '^[A-Za-z0-9 _.:()-]{1,120}$'),
  sentiment_label text check (sentiment_label in ('positive', 'negative', 'neutral', 'mixed')),
  sentiment_score double precision check (sentiment_score between -1 and 1),
  summary         text check (length(summary) between 1 and 4000),
  payload         jsonb not null check (
    jsonb_typeof(payload) = 'object' and length(payload::text) <= 32768
  ),
  received_at     timestamptz not null default now(),
  recorded_by     uuid references auth.users (id),
  unique (firm_id, event_key),
  foreign key (firm_id, conversation_id)
    references public.channel_conversations (firm_id, conversation_id) on delete cascade
);

create index intelligence_events_firm_received_idx on public.intelligence_events (firm_id, received_at desc);

-- ------------------------------------------------------------ audit log

-- Per-firm audit trail. Only SECURITY DEFINER functions write it. Any
-- later migration that redeclares audit_log_action_check must restate the
-- full list of actions, never a copy of an older list.
create table public.audit_log (
  id          bigint generated always as identity primary key,
  firm_id     uuid not null references public.firms (id) on delete cascade,
  actor_id    uuid,
  action      text not null,
  entity_type text not null,
  entity_id   uuid,
  detail      jsonb not null default '{}'::jsonb,
  created_at  timestamptz not null default now(),
  constraint audit_log_action_check check (action in (
    'policyholder.created',
    'claim.created',
    'appointment.booked',
    'appointment.rescheduled',
    'appointment.confirmed',
    'appointment.completed',
    'appointment.cancelled',
    'proposal.created',
    'proposal.approved',
    'proposal.declined',
    'proposal.expired',
    'receipt.written',
    'policy.updated',
    'handoff.recorded',
    'handoff.claimed',
    'handoff.closed',
    'conversation_state.saved',
    'inbound_event.claimed',
    'inbound_event.completed',
    'channel_conversation.recorded',
    'intelligence_event.recorded'
  ))
);

create index audit_log_firm_created_idx
  on public.audit_log (firm_id, created_at desc);

-- ------------------------------------------------------------ job runs

-- A receipt for every seed and reset run. Service role only: row-level
-- security is enabled with no policies, so no API role reads it.
create table public.job_runs (
  id          bigint generated always as identity primary key,
  job         text not null,
  started_at  timestamptz not null default now(),
  finished_at timestamptz,
  ok          boolean,
  detail      jsonb not null default '{}'::jsonb
);

-- ------------------------------------------------------------ status transitions

-- The single SQL source of transition legality. The TypeScript twin is
-- isTransitionAllowed in src/domain/appointments.ts. An appointment is
-- born scheduled. It may be confirmed, and from scheduled or confirmed it
-- moves once more, to completed or cancelled. Both of those are terminal.
create or replace function public.appointment_transition_allowed(
  from_status public.appointment_status,
  to_status   public.appointment_status
) returns boolean
language sql immutable as $$
  select (from_status = 'scheduled' and to_status in ('confirmed', 'completed', 'cancelled'))
      or (from_status = 'confirmed' and to_status in ('completed', 'cancelled'))
$$;
