-- The supervision loop: contractor availability, flags, rulings, and
-- guidance. Additive. Nothing that exists changes shape, and every table
-- added here is deny by default.
--
-- How the loop runs:
--
-- 1. A flag is a decision waiting for a person. The Worker records one
--    from a Twilio Conversation Intelligence operator result, by fixed
--    rules in src/supervision/flag-rules.ts (never a model), through
--    supervision_flag_record under the firm's agent session. Staff can also
--    raise one by hand with supervision_flag_raise.
-- 2. A supervisor or an admin rules on a flag with supervision_rule: no
--    problem, or a problem. The person who raised a flag by hand can't rule
--    on it. A ruling is final, and a later ruling supersedes it.
-- 3. A ruling of a problem may publish guidance for the ruling's firm. Guidance
--    is a kind from a fixed list with typed parameters, checked here and in
--    src/supervision/guidance.ts. It is never free text for the model. An
--    optional staff note goes in guidance_notes, which the agent can't read.
--    Publishing a kind and scope that already has active guidance replaces
--    it with the next version. guidance_withdraw withdraws it.
-- 4. The agent reads active guidance (kind and parameters) and the
--    contractor availability the scheduling port needs, under row-level
--    security, and enforces each kind in code at the tool level.
--
-- Error codes added here:
--   VL008  the flag was already ruled with the same verdict and guidance,
--          so a second identical ruling would change nothing

-- ------------------------------------------------------------ enums

-- The TypeScript twins are in src/supervision/flags.ts and
-- src/supervision/guidance.ts.
create type public.supervision_flag_source as enum ('operator', 'person');
create type public.supervision_severity as enum ('low', 'medium', 'high');
create type public.supervision_flag_state as enum ('open', 'ruled');
create type public.supervision_verdict as enum ('no_problem', 'problem');
create type public.guidance_kind as enum ('contractor_availability', 'minimum_notice');
create type public.guidance_status as enum ('active', 'replaced', 'withdrawn');

-- ------------------------------------------------------------ audit actions

-- Restated in full, as the first migration asks.
alter table public.audit_log drop constraint audit_log_action_check;
alter table public.audit_log add constraint audit_log_action_check check (action in (
  'policyholder.created', 'claim.created', 'appointment.booked', 'appointment.rescheduled',
  'appointment.confirmed', 'appointment.completed', 'appointment.cancelled', 'proposal.created',
  'proposal.approved', 'proposal.declined', 'proposal.expired', 'receipt.written', 'policy.updated',
  'handoff.recorded', 'handoff.claimed', 'handoff.closed', 'conversation_state.saved',
  'inbound_event.claimed', 'inbound_event.completed', 'channel_conversation.recorded',
  'intelligence_event.recorded', 'passkey.registered', 'approval_texts.updated', 'passkey.removed',
  'supervision_flag.recorded', 'supervision_flag.raised', 'supervision_ruling.recorded',
  'guidance.published', 'guidance.withdrawn'
));

-- ------------------------------------------------------------ permissions

-- The permission list and the agent's limit, restated in full with four
-- additions. The TypeScript twin is PERMISSIONS and ROLE_PERMISSIONS in
-- src/domain/roles.ts.
--   supervision_flags.record  the agent records a flag from an operator result
--   supervision.flag          staff raise a flag by hand
--   supervision.rule          supervisors and admins rule on a flag
--   guidance.publish          supervisors and admins publish and withdraw guidance
alter table public.role_permissions drop constraint role_permissions_permission_check;
alter table public.role_permissions add constraint role_permissions_permission_check check (permission in (
  'claims.create', 'appointments.book', 'appointments.reschedule', 'appointments.confirm',
  'appointments.complete', 'appointments.cancel', 'proposals.create', 'proposals.decide',
  'policies.update', 'handoffs.create', 'handoffs.manage', 'receipts.create',
  'conversations.record', 'channel_conversations.record', 'intelligence_events.record',
  'supervision_flags.record', 'supervision.flag', 'supervision.rule', 'guidance.publish'
));

-- The agent may also record a flag from an operator result, and nothing
-- else new. It can never raise a flag by hand, rule, or publish guidance.
alter table public.role_permissions drop constraint role_permissions_agent_limited;
alter table public.role_permissions add constraint role_permissions_agent_limited check (
  role <> 'agent'
  or permission in (
    'appointments.confirm', 'appointments.reschedule', 'proposals.create', 'handoffs.create',
    'receipts.create', 'conversations.record', 'channel_conversations.record',
    'intelligence_events.record', 'supervision_flags.record'
  )
);

insert into public.role_permissions (role, permission) values
  ('admin',      'supervision.flag'),
  ('admin',      'supervision.rule'),
  ('admin',      'guidance.publish'),
  ('supervisor', 'supervision.flag'),
  ('supervisor', 'supervision.rule'),
  ('supervisor', 'guidance.publish'),
  ('adjuster',   'supervision.flag'),
  ('agent',      'supervision_flags.record');

-- ------------------------------------------------------------ contractor availability

-- When a contractor named on the firm's appointments can attend, as weekly
-- windows in the firm's time zone. A contractor is known by the phone
-- number the appointment carries. Weekdays are ISO: 1 is Monday and 7 is
-- Sunday. Written by the service role only, like offices and territories.
-- Every active member of the firm reads it, the agent included, so the
-- scheduling port can offer only times that fit.
create table public.contractor_availability (
  id               uuid primary key default gen_random_uuid(),
  firm_id          uuid not null references public.firms (id) on delete cascade,
  contractor_phone text not null check (contractor_phone ~ '^\+[1-9][0-9]{7,14}$'),
  weekday          smallint not null check (weekday between 1 and 7),
  starts_at        time not null,
  ends_at          time not null,
  created_at       timestamptz not null default now(),
  constraint contractor_availability_order check (starts_at < ends_at),
  unique (firm_id, contractor_phone, weekday, starts_at)
);

create index contractor_availability_lookup_idx
  on public.contractor_availability (firm_id, contractor_phone);

-- ------------------------------------------------------------ flags

-- A decision waiting for a person about something the assistant did. From
-- an operator result, it names the conversation, the operator and its
-- result (the result's object only, capped), and the fixed rule that fired.
-- From a person, it names the policyholder and carries a short reason.
-- The appointment and claim are set when known: for an operator flag, only
-- when the conversation's policyholder has exactly one active inspection.
create table public.supervision_flags (
  id               uuid primary key default gen_random_uuid(),
  firm_id          uuid not null references public.firms (id) on delete cascade,
  source           public.supervision_flag_source not null,
  conversation_id  text,
  policyholder_id  uuid,
  appointment_id   uuid,
  claim_id         uuid,
  rule             text not null check (rule ~ '^[a-z][a-z_]{2,60}$'),
  operator_name    text check (operator_name ~ '^[A-Za-z0-9 _.:()-]{1,120}$'),
  operator_result  jsonb check (
    operator_result is null
    or (jsonb_typeof(operator_result) = 'object' and length(operator_result::text) <= 4000)
  ),
  event_key        text check (event_key ~ '^[A-Za-z0-9_.:-]{1,128}$'),
  note             text check (length(trim(note)) between 1 and 300),
  severity         public.supervision_severity not null,
  state            public.supervision_flag_state not null default 'open',
  raised_by        uuid references auth.users (id),
  created_at       timestamptz not null default now(),
  unique (id, firm_id),
  foreign key (firm_id, conversation_id)
    references public.channel_conversations (firm_id, conversation_id) on delete cascade,
  foreign key (policyholder_id, firm_id) references public.policyholders (id, firm_id) on delete cascade,
  foreign key (appointment_id, firm_id) references public.appointments (id, firm_id) on delete cascade,
  foreign key (claim_id, firm_id) references public.claims (id, firm_id) on delete cascade,
  constraint supervision_flags_source_shape check (
    case source
      when 'operator' then conversation_id is not null and operator_name is not null
        and operator_result is not null and event_key is not null and note is null
      else conversation_id is null and operator_name is null and operator_result is null
        and event_key is null and note is not null and policyholder_id is not null
    end
  )
);

-- One flag per rule per delivered event, so a retried webhook adds nothing.
create unique index supervision_flags_event_rule_idx
  on public.supervision_flags (firm_id, event_key, rule) where event_key is not null;

create index supervision_flags_firm_state_idx
  on public.supervision_flags (firm_id, state, created_at desc);

-- ------------------------------------------------------------ rulings

-- A person's decision on a flag. The newest ruling on a flag is the one in
-- force. An earlier one is never changed except to name the ruling that
-- superseded it.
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
  -- Deferred, so a ruling can name its successor in the same transaction
  -- before the successor's row exists.
  foreign key (superseded_by, firm_id) references public.supervision_rulings (id, firm_id)
    deferrable initially deferred
);

create unique index supervision_rulings_one_current_idx
  on public.supervision_rulings (flag_id) where superseded_by is null;

-- ------------------------------------------------------------ guidance

-- Whether a guidance kind's parameters are well formed. The TypeScript twin
-- is readGuidanceParameters in src/supervision/guidance.ts.
--   contractor_availability  {"appointment_kind": "inspection" | "policy_review"}
--   minimum_notice           {"hours": an integer from 2 to 72}
create or replace function public.guidance_parameters_valid(p_kind public.guidance_kind, p_parameters jsonb)
returns boolean
language sql immutable set search_path = public, pg_temp as $$
  select case p_kind
    when 'contractor_availability' then
      jsonb_typeof(p_parameters) = 'object'
      and (select count(*) from jsonb_object_keys(p_parameters)) = 1
      and p_parameters ->> 'appointment_kind' in ('inspection', 'policy_review')
    when 'minimum_notice' then
      jsonb_typeof(p_parameters) = 'object'
      and (select count(*) from jsonb_object_keys(p_parameters)) = 1
      and jsonb_typeof(p_parameters -> 'hours') = 'number'
      and (p_parameters ->> 'hours') ~ '^[0-9]{1,2}$'
      and (p_parameters ->> 'hours')::integer between 2 and 72
    else false
  end
$$;

-- What one guidance entry covers, so a newer version can replace it.
create or replace function public.guidance_scope_key(p_kind public.guidance_kind, p_parameters jsonb)
returns text
language sql immutable set search_path = public, pg_temp as $$
  select case p_kind
    when 'contractor_availability' then 'appointment_kind:' || (p_parameters ->> 'appointment_kind')
    else 'firm'
  end
$$;

-- One version of a guidance entry. Every version stays, so the console can
-- show the history: who published it, from which ruling, and whether it was
-- replaced or withdrawn.
create table public.guidance_entries (
  id            uuid primary key default gen_random_uuid(),
  firm_id       uuid not null references public.firms (id) on delete cascade,
  kind          public.guidance_kind not null,
  parameters    jsonb not null,
  scope_key     text not null check (scope_key ~ '^[a-z_]+(:[a-z_]+)?$'),
  version       integer not null check (version between 1 and 1000),
  status        public.guidance_status not null default 'active',
  ruling_id     uuid not null,
  published_by  uuid not null references auth.users (id),
  published_at  timestamptz not null default now(),
  ended_by      uuid references auth.users (id),
  ended_at      timestamptz,
  unique (id, firm_id),
  unique (firm_id, kind, scope_key, version),
  foreign key (ruling_id, firm_id) references public.supervision_rulings (id, firm_id) on delete cascade,
  constraint guidance_entries_parameters_valid check (guidance_parameters_valid(kind, parameters)),
  constraint guidance_entries_scope check (scope_key = guidance_scope_key(kind, parameters)),
  constraint guidance_entries_status_shape check (
    (status = 'active') = (ended_at is null) and (ended_at is null) = (ended_by is null)
  )
);

create unique index guidance_entries_one_active_idx
  on public.guidance_entries (firm_id, kind, scope_key) where status = 'active';

-- A short note for staff about one guidance version. It is never sent to
-- the model, and the agent account can't read it.
create table public.guidance_notes (
  guidance_id uuid primary key,
  firm_id     uuid not null references public.firms (id) on delete cascade,
  note        text not null check (length(trim(note)) between 1 and 300),
  foreign key (guidance_id, firm_id) references public.guidance_entries (id, firm_id) on delete cascade
);

-- ------------------------------------------------------------ row-level security

alter table public.contractor_availability enable row level security;
alter table public.supervision_flags       enable row level security;
alter table public.supervision_rulings     enable row level security;
alter table public.guidance_entries        enable row level security;
alter table public.guidance_notes          enable row level security;

create policy contractor_availability_read on public.contractor_availability
  for select using (is_firm_member(firm_id));

-- Flags hold an operator's result. The firm's admins and supervisors read
-- them, and a person reads the flags they raised by hand. The agent records
-- operator flags as raised_by, and still can't read them back, because the
-- second branch covers hand-raised flags only. The TypeScript twin is
-- SUPERVISION_READ_ROLES in src/domain/roles.ts.
create policy supervision_flags_read on public.supervision_flags
  for select using (
    has_firm_role(firm_id, array['admin', 'supervisor']::public.member_role[])
    or (source = 'person' and raised_by = auth.uid() and is_firm_member(firm_id))
  );

create policy supervision_rulings_read on public.supervision_rulings
  for select using (
    has_firm_role(firm_id, array['admin', 'supervisor']::public.member_role[])
  );

-- Every active member reads the firm's guidance, the agent included: the
-- agent needs the kind and parameters to enforce it.
create policy guidance_entries_read on public.guidance_entries
  for select using (is_firm_member(firm_id));

-- Staff read the notes. The agent doesn't.
create policy guidance_notes_read on public.guidance_notes
  for select using (
    has_firm_role(firm_id, array['admin', 'supervisor', 'adjuster', 'viewer']::public.member_role[])
  );

-- ------------------------------------------------------------ supervision_flag_record

-- Records a flag from an operator result for one of the firm's own
-- conversations. The agent calls it under its own session, once the Worker
-- has routed the event to the firm and a fixed rule fired. The policyholder
-- comes from channel_conversations. The appointment and claim are filled in
-- only when that policyholder has exactly one active inspection. Answers
-- 'recorded', or 'duplicate' when this event already raised this rule.
create or replace function public.supervision_flag_record(
  p_firm_id         uuid,
  p_conversation_id text,
  p_event_key       text,
  p_rule            text,
  p_operator_name   text,
  p_operator_result jsonb,
  p_severity        public.supervision_severity)
returns text
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  holder      uuid;
  appointment uuid;
  claim       uuid;
  new_id      uuid;
begin
  perform require_permission(p_firm_id, 'supervision_flags.record');
  select policyholder_id into holder from channel_conversations
  where firm_id = p_firm_id and conversation_id = p_conversation_id;
  if not found then
    raise exception 'conversation not found' using errcode = 'P0002';
  end if;
  if p_severity is null then
    raise exception 'the severity is required';
  end if;

  if holder is not null then
    select min(a.id::text)::uuid, min(a.claim_id::text)::uuid into appointment, claim
    from appointments a join claims c on c.id = a.claim_id and c.firm_id = a.firm_id
    where a.firm_id = p_firm_id and c.policyholder_id = holder and a.kind = 'inspection'
      and a.status in ('scheduled', 'confirmed')
    having count(*) = 1;
  end if;

  insert into supervision_flags (
    firm_id, source, conversation_id, policyholder_id, appointment_id, claim_id, rule,
    operator_name, operator_result, event_key, severity, raised_by)
  values (
    p_firm_id, 'operator', p_conversation_id, holder, appointment, claim, p_rule,
    p_operator_name, p_operator_result, p_event_key, p_severity, auth.uid())
  on conflict (firm_id, event_key, rule) where event_key is not null do nothing
  returning id into new_id;
  if new_id is null then
    return 'duplicate';
  end if;

  insert into audit_log (firm_id, actor_id, action, entity_type, entity_id, detail)
  values (p_firm_id, auth.uid(), 'supervision_flag.recorded', 'supervision_flag', new_id,
          jsonb_build_object('rule', p_rule, 'severity', p_severity, 'operator_name', p_operator_name));
  return 'recorded';
end $$;

-- ------------------------------------------------------------ supervision_flag_raise

-- A person raises a flag by hand about a policyholder's conversation, with a
-- severity and a short note. Admins, supervisors, and adjusters
-- (supervision.flag). The appointment, when given, must be the
-- policyholder's. Returns the new flag's id.
create or replace function public.supervision_flag_raise(
  p_policyholder_id uuid,
  p_appointment_id  uuid,
  p_severity        public.supervision_severity,
  p_note            text)
returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  target_firm uuid;
  claim       uuid;
  holder      uuid;
  new_id      uuid;
begin
  select firm_id into target_firm from policyholders
  where id = p_policyholder_id and is_firm_member(firm_id);
  if not found then
    raise exception 'policyholder not found' using errcode = 'P0002';
  end if;
  perform require_permission(target_firm, 'supervision.flag');
  if p_severity is null then
    raise exception 'the severity is required';
  end if;
  if p_note is null or length(trim(p_note)) not between 1 and 300 then
    raise exception 'a note of 1 to 300 characters is required' using errcode = '23514';
  end if;
  if p_appointment_id is not null then
    select a.claim_id, c.policyholder_id into claim, holder
    from appointments a join claims c on c.id = a.claim_id and c.firm_id = a.firm_id
    where a.id = p_appointment_id and a.firm_id = target_firm;
    if not found or holder <> p_policyholder_id then
      raise exception 'appointment not found' using errcode = 'P0002';
    end if;
  end if;

  insert into supervision_flags (
    firm_id, source, policyholder_id, appointment_id, claim_id, rule, note, severity, raised_by)
  values (
    target_firm, 'person', p_policyholder_id, p_appointment_id, claim, 'raised_by_person',
    trim(p_note), p_severity, auth.uid())
  returning id into new_id;

  insert into audit_log (firm_id, actor_id, action, entity_type, entity_id, detail)
  values (target_firm, auth.uid(), 'supervision_flag.raised', 'supervision_flag', new_id,
          jsonb_build_object('severity', p_severity));
  return new_id;
end $$;

-- ------------------------------------------------------------ supervision_rule

-- A supervisor or an admin rules on a flag (supervision.rule). The person
-- who raised a flag by hand can't rule on it: 42501 with the hint
-- own_flag. A ruling of no_problem takes no guidance. A ruling of problem
-- may publish guidance of one kind for the flag's firm (guidance.publish),
-- with its parameters checked by guidance_parameters_valid (23514 when
-- they're wrong), and an optional staff note.
--
-- A flag that was already ruled gets a new ruling that supersedes the one
-- in force. Guidance the superseded ruling published, if still active, is
-- withdrawn in the same transaction, so only the ruling in force has
-- guidance in effect. A ruling identical to the one in force (same verdict
-- and no new guidance) is refused with VL008. Returns the new ruling's id.
create or replace function public.supervision_rule(
  p_flag_id             uuid,
  p_verdict             public.supervision_verdict,
  p_note                text,
  p_guidance_kind       public.guidance_kind,
  p_guidance_parameters jsonb,
  p_guidance_note       text)
returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  flag          supervision_flags%rowtype;
  current_rule  supervision_rulings%rowtype;
  new_ruling    uuid;
  new_guidance  uuid;
  scope         text;
  next_version  integer;
  previous      guidance_entries%rowtype;
  replaced_id   uuid;
begin
  select * into flag from supervision_flags
  where id = p_flag_id and is_firm_member(firm_id)
  for update;
  if not found then
    raise exception 'flag not found' using errcode = 'P0002';
  end if;
  perform require_permission(flag.firm_id, 'supervision.rule');
  if flag.source = 'person' and flag.raised_by = auth.uid() then
    raise exception 'the person who raised a flag cannot rule on it. Another supervisor or an admin must rule'
      using errcode = '42501', hint = 'own_flag';
  end if;
  if p_verdict is null then
    raise exception 'a verdict is required';
  end if;
  if p_note is not null and length(trim(p_note)) not between 1 and 300 then
    raise exception 'the note must be 1 to 300 characters' using errcode = '23514';
  end if;
  if p_guidance_kind is null and (p_guidance_parameters is not null or p_guidance_note is not null) then
    raise exception 'guidance parameters and a note need a guidance kind';
  end if;
  if p_guidance_kind is not null then
    if p_verdict <> 'problem' then
      raise exception 'only a ruling of problem can publish guidance';
    end if;
    perform require_permission(flag.firm_id, 'guidance.publish');
    if p_guidance_parameters is null or not guidance_parameters_valid(p_guidance_kind, p_guidance_parameters) then
      raise exception 'the guidance parameters do not fit the guidance kind' using errcode = '23514';
    end if;
    if p_guidance_note is not null and length(trim(p_guidance_note)) not between 1 and 300 then
      raise exception 'the guidance note must be 1 to 300 characters' using errcode = '23514';
    end if;
  end if;

  select * into current_rule from supervision_rulings
  where flag_id = flag.id and superseded_by is null
  for update;
  if found and current_rule.verdict = p_verdict and p_guidance_kind is null then
    raise exception 'the flag is already ruled %', p_verdict using errcode = 'VL008';
  end if;

  new_ruling := gen_random_uuid();
  if current_rule.id is not null then
    -- One ruling is in force per flag (a unique index), so the one in force
    -- names its successor first. That foreign key is deferred to commit.
    update supervision_rulings set superseded_by = new_ruling where id = current_rule.id;
    for previous in
      select * from guidance_entries
      where ruling_id = current_rule.id and status = 'active'
      for update
    loop
      update guidance_entries set status = 'withdrawn', ended_by = auth.uid(), ended_at = now()
      where id = previous.id;
      insert into audit_log (firm_id, actor_id, action, entity_type, entity_id, detail)
      values (flag.firm_id, auth.uid(), 'guidance.withdrawn', 'guidance', previous.id,
              jsonb_build_object('kind', previous.kind, 'version', previous.version,
                                 'reason', 'ruling_superseded', 'ruling_id', new_ruling));
    end loop;
  end if;

  insert into supervision_rulings (id, firm_id, flag_id, verdict, note, supersedes, decided_by)
  values (new_ruling, flag.firm_id, flag.id, p_verdict, nullif(trim(p_note), ''), current_rule.id, auth.uid());

  update supervision_flags set state = 'ruled' where id = flag.id;

  insert into audit_log (firm_id, actor_id, action, entity_type, entity_id, detail)
  values (flag.firm_id, auth.uid(), 'supervision_ruling.recorded', 'supervision_ruling', new_ruling,
          jsonb_build_object('flag_id', flag.id, 'verdict', p_verdict,
                             'supersedes', current_rule.id, 'guidance_kind', p_guidance_kind));

  if p_guidance_kind is not null then
    scope := guidance_scope_key(p_guidance_kind, p_guidance_parameters);
    perform pg_advisory_xact_lock(hashtextextended('guidance:' || flag.firm_id::text || ':' || p_guidance_kind::text || ':' || scope, 0));
    for previous in
      select * from guidance_entries
      where firm_id = flag.firm_id and kind = p_guidance_kind and scope_key = scope and status = 'active'
      for update
    loop
      update guidance_entries set status = 'replaced', ended_by = auth.uid(), ended_at = now()
      where id = previous.id;
      replaced_id := previous.id;
    end loop;
    select coalesce(max(version), 0) + 1 into next_version from guidance_entries
    where firm_id = flag.firm_id and kind = p_guidance_kind and scope_key = scope;

    insert into guidance_entries (firm_id, kind, parameters, scope_key, version, ruling_id, published_by)
    values (flag.firm_id, p_guidance_kind, p_guidance_parameters, scope, next_version, new_ruling, auth.uid())
    returning id into new_guidance;
    if p_guidance_note is not null then
      insert into guidance_notes (guidance_id, firm_id, note) values (new_guidance, flag.firm_id, trim(p_guidance_note));
    end if;

    insert into audit_log (firm_id, actor_id, action, entity_type, entity_id, detail)
    values (flag.firm_id, auth.uid(), 'guidance.published', 'guidance', new_guidance,
            jsonb_build_object('kind', p_guidance_kind, 'parameters', p_guidance_parameters,
                               'version', next_version, 'ruling_id', new_ruling,
                               'replaced', replaced_id));
  end if;
  return new_ruling;
end $$;

-- ------------------------------------------------------------ guidance_withdraw

-- Withdraws active guidance (guidance.publish). It stops applying at the
-- agent's next turn. Guidance that is no longer active is refused with
-- VL003.
create or replace function public.guidance_withdraw(p_guidance_id uuid)
returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  target guidance_entries%rowtype;
begin
  select * into target from guidance_entries
  where id = p_guidance_id and is_firm_member(firm_id)
  for update;
  if not found then
    raise exception 'guidance not found' using errcode = 'P0002';
  end if;
  perform require_permission(target.firm_id, 'guidance.publish');
  if target.status <> 'active' then
    raise exception 'the guidance is already %', target.status using errcode = 'VL003';
  end if;

  update guidance_entries set status = 'withdrawn', ended_by = auth.uid(), ended_at = now()
  where id = target.id;

  insert into audit_log (firm_id, actor_id, action, entity_type, entity_id, detail)
  values (target.firm_id, auth.uid(), 'guidance.withdrawn', 'guidance', target.id,
          jsonb_build_object('kind', target.kind, 'version', target.version, 'reason', 'withdrawn'));
end $$;

-- ------------------------------------------------------------ firm_wipe

-- The reset primitive, now also clearing what this migration added.
-- Children go before parents. Rulings that point at each other go in one
-- statement, which the foreign keys check once it ends.
create or replace function public.firm_wipe()
returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  delete from guidance_notes          where firm_id is not null;
  delete from guidance_entries        where id is not null;
  delete from supervision_rulings     where id is not null;
  delete from supervision_flags       where id is not null;
  delete from contractor_availability where id is not null;
  delete from approval_texts         where id is not null;
  delete from passkey_challenges     where id is not null;
  delete from approval_text_settings where firm_id is not null;
  delete from approval_settings      where firm_id is not null;
  delete from receipts            where id is not null;
  delete from intelligence_events where id is not null;
  delete from channel_conversations where firm_id is not null;
  delete from handoffs            where id is not null;
  delete from conversation_states where firm_id is not null;
  delete from inbound_events      where firm_id is not null;
  delete from proposals           where id is not null;
  delete from passkey_credentials where id is not null;
  delete from appointments        where id is not null;
  delete from claims              where id is not null;
  delete from policyholders       where id is not null;
  delete from territory_adjusters where firm_id is not null;
  delete from territories         where id is not null;
  delete from firm_policies       where firm_id is not null;
  delete from audit_log           where id is not null;
  delete from memberships         where id is not null;
  delete from offices             where id is not null;
end $$;

-- ------------------------------------------------------------ grants

revoke all on table public.contractor_availability, public.supervision_flags, public.supervision_rulings,
  public.guidance_entries, public.guidance_notes from anon, authenticated;
grant select on table public.contractor_availability, public.supervision_flags, public.supervision_rulings,
  public.guidance_entries, public.guidance_notes to anon, authenticated;
grant all on table public.contractor_availability, public.supervision_flags, public.supervision_rulings,
  public.guidance_entries, public.guidance_notes to service_role;

revoke execute on function public.guidance_parameters_valid(public.guidance_kind, jsonb) from public, anon;
revoke execute on function public.guidance_scope_key(public.guidance_kind, jsonb) from public, anon;
revoke execute on function public.supervision_flag_record(uuid, text, text, text, text, jsonb, public.supervision_severity)
  from public, anon;
revoke execute on function public.supervision_flag_raise(uuid, uuid, public.supervision_severity, text) from public, anon;
revoke execute on function public.supervision_rule(uuid, public.supervision_verdict, text, public.guidance_kind, jsonb, text)
  from public, anon;
revoke execute on function public.guidance_withdraw(uuid) from public, anon;
revoke execute on function public.firm_wipe() from public, anon, authenticated;

-- The CHECKs call the two pure helpers whoever writes, so signed-in users
-- may run them. Neither reads a table.
grant execute on function public.guidance_parameters_valid(public.guidance_kind, jsonb) to authenticated, service_role;
grant execute on function public.guidance_scope_key(public.guidance_kind, jsonb) to authenticated, service_role;
grant execute on function public.supervision_flag_record(uuid, text, text, text, text, jsonb, public.supervision_severity)
  to authenticated, service_role;
grant execute on function public.supervision_flag_raise(uuid, uuid, public.supervision_severity, text)
  to authenticated, service_role;
grant execute on function public.supervision_rule(uuid, public.supervision_verdict, text, public.guidance_kind, jsonb, text)
  to authenticated, service_role;
grant execute on function public.guidance_withdraw(uuid) to authenticated, service_role;
grant execute on function public.firm_wipe() to service_role;
