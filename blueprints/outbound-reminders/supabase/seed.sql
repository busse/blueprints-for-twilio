-- Local seed for one fictional business. Every name and number is
-- fictional, and every phone number is in the 555-0100 to 555-0199 range.
-- Never run this on a hosted project: demo_seed deletes every row first.
--
-- The visits are set from the time of the seed, a day and a bit ahead, so
-- each is inside the 48 hour lead time and a reminder is due at once. The
-- tests and make conversation call demo_seed again to start from the same
-- state.
--
-- Customer           Number        Consent on record
-- Perpetua Vane      +15555550174  calls and texts
-- Lysander Quist     +15555550175  agreed to calls, then said stop
-- Odile Marchetti    +15555550176  none
-- Cosima Thrale      +15555550177  calls

create or replace function public.demo_seed()
returns void
language plpgsql set search_path = public, pg_temp as $$
declare
  first_visit timestamptz := date_trunc('hour', now()) + interval '26 hours';
  perpetua uuid := 'a0000000-0000-4000-8000-000000000174';
  lysander uuid := 'a0000000-0000-4000-8000-000000000175';
  odile    uuid := 'a0000000-0000-4000-8000-000000000176';
  cosima   uuid := 'a0000000-0000-4000-8000-000000000177';
begin
  truncate reminder_attempts, reminders, contact_consents, appointments, customers, business_settings;
  insert into business_settings (name, phone, time_zone, quiet_hours_start, quiet_hours_end)
  values ('Ottersby Boiler Service', '+15555550107', 'America/Chicago', '20:00', '09:00');
  insert into customers (id, full_name, phone) values
    (perpetua, 'Perpetua Vane', '+15555550174'),
    (lysander, 'Lysander Quist', '+15555550175'),
    (odile, 'Odile Marchetti', '+15555550176'),
    (cosima, 'Cosima Thrale', '+15555550177');
  insert into appointments (id, customer_id, service, engineer_name, starts_at, ends_at) values
    ('b0000000-0000-4000-8000-000000000174', perpetua, 'annual boiler service', 'Ignatius Fairlie', first_visit, first_visit + interval '1 hour'),
    ('b0000000-0000-4000-8000-000000000175', lysander, 'annual boiler service', 'Ignatius Fairlie', first_visit + interval '1 hour', first_visit + interval '2 hours'),
    ('b0000000-0000-4000-8000-000000000176', odile, 'boiler repair visit', 'Ignatius Fairlie', first_visit + interval '2 hours', first_visit + interval '3 hours'),
    ('b0000000-0000-4000-8000-000000000177', cosima, 'annual boiler service', 'Ignatius Fairlie', first_visit + interval '3 hours', first_visit + interval '4 hours');
  insert into contact_consents (customer_id, channel, status, source) values
    (perpetua, 'voice', 'consented', 'booking'),
    (perpetua, 'sms', 'consented', 'booking'),
    (lysander, 'voice', 'opted_out', 'stop_request'),
    (cosima, 'voice', 'consented', 'phone_call');
end $$;

-- In a DO block, because the Supabase CLI prepares every statement in this
-- file before it runs the first one, and the function doesn't exist yet.
do $$
begin
  execute 'revoke execute on function public.demo_seed() from public, anon, authenticated';
  execute 'grant execute on function public.demo_seed() to service_role';
  perform public.demo_seed();
end $$;
