-- Local seed for one fictional business. Every name and number is
-- fictional, and every phone number is in the 555-0100 to 555-0199 range.
-- Never run this on a hosted project: demo_seed deletes every row first.
--
-- The visits are set from the time of the seed, a day and a bit ahead, so
-- each is inside the 48 hour lead time and a reminder is due at once. The
-- tests and make conversation call demo_seed again to start from the same
-- state.
--
-- Customer      Number        Consent on record
-- Becky Turner  +15555550174  calls and texts
-- Doug Palmer   +15555550175  agreed to calls, then said stop
-- Patty Duncan  +15555550176  none
-- Tara Bennett  +15555550177  calls

create or replace function public.demo_seed()
returns void
language plpgsql set search_path = public, pg_temp as $$
declare
  first_visit timestamptz := date_trunc('hour', now()) + interval '26 hours';
  becky uuid := 'a0000000-0000-4000-8000-000000000174';
  doug  uuid := 'a0000000-0000-4000-8000-000000000175';
  patty uuid := 'a0000000-0000-4000-8000-000000000176';
  tara  uuid := 'a0000000-0000-4000-8000-000000000177';
begin
  truncate reminder_attempts, reminders, contact_consents, appointments, customers, business_settings;
  insert into business_settings (name, phone, time_zone, quiet_hours_start, quiet_hours_end)
  values ('Ottersby Boiler Service', '+15555550107', 'America/Chicago', '20:00', '09:00');
  insert into customers (id, full_name, phone) values
    (becky, 'Becky Turner', '+15555550174'),
    (doug, 'Doug Palmer', '+15555550175'),
    (patty, 'Patty Duncan', '+15555550176'),
    (tara, 'Tara Bennett', '+15555550177');
  insert into appointments (id, customer_id, service, engineer_name, starts_at, ends_at) values
    ('b0000000-0000-4000-8000-000000000174', becky, 'annual boiler service', 'Rick Dawson', first_visit, first_visit + interval '1 hour'),
    ('b0000000-0000-4000-8000-000000000175', doug, 'annual boiler service', 'Rick Dawson', first_visit + interval '1 hour', first_visit + interval '2 hours'),
    ('b0000000-0000-4000-8000-000000000176', patty, 'boiler repair visit', 'Rick Dawson', first_visit + interval '2 hours', first_visit + interval '3 hours'),
    ('b0000000-0000-4000-8000-000000000177', tara, 'annual boiler service', 'Rick Dawson', first_visit + interval '3 hours', first_visit + interval '4 hours');
  insert into contact_consents (customer_id, channel, status, source) values
    (becky, 'voice', 'consented', 'booking'),
    (becky, 'sms', 'consented', 'booking'),
    (doug, 'voice', 'opted_out', 'stop_request'),
    (tara, 'voice', 'consented', 'phone_call');
end $$;

-- In a DO block, because the Supabase CLI prepares every statement in this
-- file before it runs the first one, and the function doesn't exist yet.
do $$
begin
  execute 'revoke execute on function public.demo_seed() from public, anon, authenticated';
  execute 'grant execute on function public.demo_seed() to service_role';
  perform public.demo_seed();
end $$;
