-- Every write goes through one of these functions. Each is SECURITY
-- DEFINER, finds its row through is_firm_member (so another firm's row reads
-- as missing), and checks the caller's role before it writes.
--
-- Error codes:
--   P0002  not found, or in another firm
--   42501  the caller's role may not do this
--   VL002  the adjuster already has an appointment in that slot
--   VL008  the flag already has that ruling in force, so a second one would change nothing
--   VL010  the slot breaks the firm's active guidance (hint: the guidance kind)

create or replace function public.require_role(p_firm_id uuid, p_roles text[])
returns void
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  if not has_firm_role(p_firm_id, p_roles) then
    raise exception 'this account may not do that' using errcode = '42501';
  end if;
end $$;

-- ------------------------------------------------------------ the agent's writes

-- Records that this firm's channel handled a conversation, so a later
-- Conversation Intelligence result for it can find the firm. A conversation
-- id another firm holds fails on the unique index.
create or replace function public.channel_conversation_record(
  p_firm_id uuid, p_conversation_id text, p_policyholder_id uuid)
returns text
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  inserted text;
begin
  perform require_role(p_firm_id, array['agent']);
  insert into channel_conversations (firm_id, conversation_id, policyholder_id)
  values (p_firm_id, p_conversation_id, p_policyholder_id)
  on conflict (firm_id, conversation_id) do nothing
  returning conversation_id into inserted;
  return case when inserted is null then 'duplicate' else 'recorded' end;
end $$;

-- Whether a slot fits the firm's active guidance for this appointment. The
-- TypeScript twin is slotGuardFor in src/guidance.ts, which the tools use.
-- Contractor guidance applies to an appointment of its kind that names a
-- contractor. The slot must then sit inside one of the contractor's weekly
-- windows, on one firm-local day. A contractor with no windows fits nothing.
create or replace function public.guidance_allows_slot(
  p_appointment public.appointments, p_starts_at timestamptz, p_ends_at timestamptz)
returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  with local_slot as (
    select (p_starts_at at time zone f.time_zone) as starts_local,
           (p_ends_at at time zone f.time_zone) as ends_local
    from firms f where f.id = p_appointment.firm_id
  )
  select not exists (
    select 1 from guidance_entries g
    where g.firm_id = p_appointment.firm_id
      and g.status = 'active'
      and g.kind = 'contractor_availability'
      and g.parameters ->> 'appointment_kind' = p_appointment.kind::text
      and p_appointment.contractor_phone is not null
  ) or exists (
    select 1 from contractor_availability w, local_slot s
    where w.firm_id = p_appointment.firm_id
      and w.contractor_phone = p_appointment.contractor_phone
      and s.starts_local::date = s.ends_local::date
      and w.weekday = extract(isodow from s.starts_local)
      and w.starts_at <= s.starts_local::time
      and s.ends_local::time <= w.ends_at
  )
$$;

-- Moves an appointment. The agent's tools check guidance before they call
-- this, and this checks it again, so a caller that skips the tools, or a
-- tool with a bug, still can't book a time the guidance refuses.
create or replace function public.appointment_reschedule(
  p_appointment_id uuid, p_starts_at timestamptz, p_ends_at timestamptz)
returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  target appointments%rowtype;
begin
  select * into target from appointments
  where id = p_appointment_id and is_firm_member(firm_id)
  for update;
  if not found then
    raise exception 'appointment not found' using errcode = 'P0002';
  end if;
  perform require_role(target.firm_id, array['agent', 'supervisor']);
  if target.status not in ('scheduled', 'confirmed') then
    raise exception 'a % appointment cannot be rescheduled', target.status;
  end if;
  if p_starts_at is null or p_ends_at is null or p_ends_at <= p_starts_at
     or p_ends_at > p_starts_at + interval '12 hours' then
    raise exception 'the end time must be after the start time and within 12 hours of it' using errcode = '22023';
  end if;
  if not guidance_allows_slot(target, p_starts_at, p_ends_at) then
    raise exception 'the time does not fit the firm''s guidance'
      using errcode = 'VL010', hint = 'contractor_availability';
  end if;
  if exists (
    select 1 from appointments a
    where a.adjuster_id = target.adjuster_id and a.id <> target.id
      and a.status in ('scheduled', 'confirmed')
      and tstzrange(a.starts_at, a.ends_at) && tstzrange(p_starts_at, p_ends_at)
  ) then
    raise exception 'the adjuster already has an appointment then' using errcode = 'VL002';
  end if;
  update appointments set starts_at = p_starts_at, ends_at = p_ends_at where id = target.id;
end $$;

-- Records a flag from an operator result for one of the firm's own
-- conversations, once per event and rule. The agent calls it under its own
-- session once the Worker has found the firm and a fixed rule fired.
-- Answers 'recorded', or 'duplicate' when this event already raised this rule.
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
  holder       uuid;
  appointment  uuid;
  new_id       uuid;
begin
  perform require_role(p_firm_id, array['agent']);
  select policyholder_id into holder from channel_conversations
  where firm_id = p_firm_id and conversation_id = p_conversation_id;
  if not found then
    raise exception 'conversation not found' using errcode = 'P0002';
  end if;
  if p_severity is null then
    raise exception 'the severity is required';
  end if;

  select min(a.id::text)::uuid into appointment from appointments a
  where a.firm_id = p_firm_id and a.policyholder_id = holder and a.kind = 'inspection'
    and a.status in ('scheduled', 'confirmed')
  having count(*) = 1;

  insert into supervision_flags (
    firm_id, conversation_id, policyholder_id, appointment_id, rule,
    operator_name, operator_result, event_key, severity, raised_by)
  values (
    p_firm_id, p_conversation_id, holder, appointment, p_rule,
    p_operator_name, p_operator_result, p_event_key, p_severity, auth.uid())
  on conflict (firm_id, event_key, rule) do nothing
  returning id into new_id;
  return case when new_id is null then 'duplicate' else 'recorded' end;
end $$;

-- ------------------------------------------------------------ the supervisor's writes

-- A supervisor rules on a flag. A ruling of no_problem takes no guidance. A
-- ruling of problem may publish guidance of one kind for the flag's firm,
-- with parameters checked by guidance_parameters_valid (23514 when they're
-- wrong) and an optional staff note.
--
-- A flag that was already ruled gets a new ruling that supersedes the one in
-- force, and guidance the superseded ruling published is withdrawn in the
-- same transaction. A ruling identical to the one in force (same verdict and
-- no new guidance) is refused with VL008. Returns the new ruling's id.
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
  new_ruling    uuid := gen_random_uuid();
  new_guidance  uuid;
  scope         text;
  next_version  integer;
begin
  select * into flag from supervision_flags
  where id = p_flag_id and is_firm_member(firm_id)
  for update;
  if not found then
    raise exception 'flag not found' using errcode = 'P0002';
  end if;
  perform require_role(flag.firm_id, array['supervisor']);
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
  if current_rule.id is not null then
    update supervision_rulings set superseded_by = new_ruling where id = current_rule.id;
    update guidance_entries set status = 'withdrawn', ended_at = now()
    where ruling_id = current_rule.id and status = 'active';
  end if;

  insert into supervision_rulings (id, firm_id, flag_id, verdict, note, supersedes, decided_by)
  values (new_ruling, flag.firm_id, flag.id, p_verdict, nullif(trim(p_note), ''), current_rule.id, auth.uid());
  update supervision_flags set state = 'ruled' where id = flag.id;

  if p_guidance_kind is not null then
    scope := guidance_scope_key(p_guidance_kind, p_guidance_parameters);
    perform pg_advisory_xact_lock(hashtextextended('guidance:' || flag.firm_id::text || ':' || p_guidance_kind::text || ':' || scope, 0));
    update guidance_entries set status = 'replaced', ended_at = now()
    where firm_id = flag.firm_id and kind = p_guidance_kind and scope_key = scope and status = 'active';
    select coalesce(max(version), 0) + 1 into next_version from guidance_entries
    where firm_id = flag.firm_id and kind = p_guidance_kind and scope_key = scope;
    insert into guidance_entries (firm_id, kind, parameters, scope_key, version, ruling_id, published_by)
    values (flag.firm_id, p_guidance_kind, p_guidance_parameters, scope, next_version, new_ruling, auth.uid())
    returning id into new_guidance;
    if p_guidance_note is not null then
      insert into guidance_notes (guidance_id, firm_id, note) values (new_guidance, flag.firm_id, trim(p_guidance_note));
    end if;
  end if;
  return new_ruling;
end $$;

-- Withdraws active guidance. The assistant stops following it at its next turn.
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
  perform require_role(target.firm_id, array['supervisor']);
  if target.status <> 'active' then
    raise exception 'the guidance is already %', target.status using errcode = '22023';
  end if;
  update guidance_entries set status = 'withdrawn', ended_at = now() where id = target.id;
end $$;

-- ------------------------------------------------------------ grants

-- The default privileges set in the previous migration already keep these
-- from public, anon, and authenticated. The grants below are the only ones.
revoke execute on function public.require_role(uuid, text[]) from public, anon;
revoke execute on function public.guidance_allows_slot(public.appointments, timestamptz, timestamptz) from public, anon;
revoke execute on function public.channel_conversation_record(uuid, text, uuid) from public, anon;
revoke execute on function public.appointment_reschedule(uuid, timestamptz, timestamptz) from public, anon;
revoke execute on function public.supervision_flag_record(uuid, text, text, text, text, jsonb, public.supervision_severity) from public, anon;
revoke execute on function public.supervision_rule(uuid, public.supervision_verdict, text, public.guidance_kind, jsonb, text) from public, anon;
revoke execute on function public.guidance_withdraw(uuid) from public, anon;

grant execute on function public.channel_conversation_record(uuid, text, uuid) to authenticated, service_role;
grant execute on function public.appointment_reschedule(uuid, timestamptz, timestamptz) to authenticated, service_role;
grant execute on function public.supervision_flag_record(uuid, text, text, text, text, jsonb, public.supervision_severity)
  to authenticated, service_role;
grant execute on function public.supervision_rule(uuid, public.supervision_verdict, text, public.guidance_kind, jsonb, text)
  to authenticated, service_role;
grant execute on function public.guidance_withdraw(uuid) to authenticated, service_role;
-- require_role and guidance_allows_slot stay internal. Only the functions
-- above call them, as their owner.
revoke execute on function public.require_role(uuid, text[]) from authenticated;
revoke execute on function public.guidance_allows_slot(public.appointments, timestamptz, timestamptz) from authenticated;
