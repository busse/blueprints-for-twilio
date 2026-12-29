-- Someone told the call that the customer has died. The attempt's outcome
-- is customer_died, and the reminder is skipped with that reason, so staff
-- can find both. Nothing else is changed: the visit stays booked, and the
-- customer's other visits keep their reminders until a person sees to them.
alter table public.reminder_attempts drop constraint if exists reminder_attempts_outcome_check;
alter table public.reminder_attempts add constraint reminder_attempts_outcome_check check (outcome in (
  'sent', 'answered', 'voicemail', 'no_answer', 'busy', 'failed', 'send_failed',
  'wrong_person', 'unconfirmed', 'opted_out', 'hung_up', 'customer_died'
));

create or replace function public.reminder_after_attempt(p_reminder_id uuid, p_outcome text)
returns void
language plpgsql set search_path = public, pg_temp as $$
declare
  target   reminders%rowtype;
  settings business_settings%rowtype;
begin
  select * into target from reminders where id = p_reminder_id for update;
  select * into settings from business_settings;
  if p_outcome = 'customer_died' then
    -- A text about the same visit doesn't go out either.
    update reminders set status = 'skipped', reason = p_outcome, updated_at = now()
    where id = target.id or (appointment_id = target.appointment_id and status = 'pending');
  elsif p_outcome in ('answered', 'sent') then
    update reminders set status = 'completed', reason = null, updated_at = now() where id = target.id;
  elsif p_outcome in ('opted_out', 'wrong_person') then
    update reminders set status = 'skipped', reason = p_outcome, updated_at = now() where id = target.id;
  elsif target.attempts >= settings.reminder_max_attempts then
    update reminders set status = 'exhausted', reason = p_outcome, updated_at = now() where id = target.id;
  else
    update reminders
    set status = 'pending', reason = p_outcome, due_at = now() + make_interval(mins => settings.reminder_retry_minutes), updated_at = now()
    where id = target.id;
  end if;
end $$;

-- The first outcome of a call stands, except that customer_died replaces it.
-- People may say it after "yes", or over a goodbye.
create or replace function public.reminder_call_outcome(p_reminder_id uuid, p_call_sid text, p_outcome text)
returns text
language plpgsql set search_path = public, pg_temp as $$
declare
  target      reminders%rowtype;
  attempt_row reminder_attempts%rowtype;
begin
  select * into target from reminders where id = p_reminder_id for update;
  if not found then
    raise exception 'reminder not found' using errcode = 'P0002';
  end if;
  if p_outcome is null or p_outcome not in ('answered', 'voicemail', 'no_answer', 'busy', 'failed',
                                            'wrong_person', 'unconfirmed', 'opted_out', 'hung_up', 'customer_died') then
    raise exception 'unknown call outcome' using errcode = '22023';
  end if;
  select * into attempt_row from reminder_attempts
  where reminder_id = target.id and (call_sid = p_call_sid or (call_sid is null and outcome is null))
  order by attempt desc limit 1 for update;
  if not found then
    raise exception 'this reminder has no attempt on that call' using errcode = 'VL009';
  end if;
  if attempt_row.outcome is not null and (p_outcome <> 'customer_died' or attempt_row.outcome = 'customer_died') then
    return 'already';
  end if;
  update reminder_attempts set outcome = p_outcome, finished_at = now(), call_sid = coalesce(call_sid, p_call_sid)
  where id = attempt_row.id;
  perform reminder_after_attempt(target.id, p_outcome);
  return 'recorded';
end $$;

-- A visit that's moved gets a reminder for its new time, but not after this.
create or replace function public.reminders_schedule()
returns integer
language plpgsql set search_path = public, pg_temp as $$
declare
  made integer;
begin
  insert into reminders (appointment_id, customer_id, channel, appointment_starts_at, due_at)
  select a.id, a.customer_id, picked.channel, a.starts_at, greatest(now(), a.starts_at - make_interval(hours => s.reminder_lead_hours))
  from appointments a
  cross join business_settings s
  cross join lateral unnest(s.reminder_channels) as picked(channel)
  where s.reminders_enabled
    and a.status in ('scheduled', 'confirmed')
    and a.starts_at > now() + make_interval(hours => s.reminder_min_lead_hours)
    and a.starts_at <= now() + make_interval(hours => s.reminder_lead_hours)
    and not exists (
      select 1 from reminders done
      where done.appointment_id = a.id and done.channel = picked.channel and done.status = 'completed'
        and done.updated_at > now() - make_interval(hours => s.reminder_lead_hours)
    )
    and not exists (select 1 from reminders told where told.appointment_id = a.id and told.reason = 'customer_died')
  on conflict (appointment_id, channel, appointment_starts_at) do nothing;
  get diagnostics made = row_count;
  return made;
end $$;
