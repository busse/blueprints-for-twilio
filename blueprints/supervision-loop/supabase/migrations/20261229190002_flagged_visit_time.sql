-- A flag keeps the time its visit had when the flag was raised.
--
-- A flag points at the appointment, which can move before anybody rules. The
-- page then showed a time that fits, and the flag looked like a false alarm.
-- The time is read when the operators' results arrive, soon after the
-- conversation, so it's the time the assistant booked unless somebody moved
-- the visit in between. Flags from before this migration have no time here.
--
-- No earlier migration is edited. supervision_flag_record is restated in full
-- from 20261212300004_functions.sql, and the two columns are the only change.
-- Replacing a function keeps its grants.

alter table public.supervision_flags
  add column flagged_starts_at timestamptz,
  add column flagged_ends_at   timestamptz,
  add constraint supervision_flags_flagged_time check ((flagged_starts_at is null) = (flagged_ends_at is null));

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
  booked_start timestamptz;
  booked_end   timestamptz;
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
  select starts_at, ends_at into booked_start, booked_end from appointments where id = appointment;

  insert into supervision_flags (
    firm_id, conversation_id, policyholder_id, appointment_id, rule,
    operator_name, operator_result, event_key, severity, raised_by, flagged_starts_at, flagged_ends_at)
  values (
    p_firm_id, p_conversation_id, holder, appointment, p_rule,
    p_operator_name, p_operator_result, p_event_key, p_severity, auth.uid(), booked_start, booked_end)
  on conflict (firm_id, event_key, rule) do nothing
  returning id into new_id;
  return case when new_id is null then 'duplicate' else 'recorded' end;
end $$;
