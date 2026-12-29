-- An appointment can't be moved to a time that has passed, whoever asks.
--
-- appointment_reschedule checked the guidance and the adjuster's other
-- appointments, and never whether the new time is still ahead. It now
-- refuses a start of now or earlier, for the agent and the supervisor.
--
-- Error code:
--   VL016  the start time has already passed
--
-- No earlier migration is edited. The function is restated in full from
-- 20261212300004_functions.sql, and that check is the only change. Replacing
-- a function keeps its grants.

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
  if p_starts_at <= now() then
    raise exception 'the start time has already passed' using errcode = 'VL016';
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
