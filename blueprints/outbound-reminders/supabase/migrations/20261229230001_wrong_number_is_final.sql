-- A reminder that reached someone else isn't tried again. The person who
-- answered isn't the customer, and a second call would only bother them.
create or replace function public.reminder_after_attempt(p_reminder_id uuid, p_outcome text)
returns void
language plpgsql set search_path = public, pg_temp as $$
declare
  target   reminders%rowtype;
  settings business_settings%rowtype;
begin
  select * into target from reminders where id = p_reminder_id for update;
  select * into settings from business_settings;
  if p_outcome in ('answered', 'sent') then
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
