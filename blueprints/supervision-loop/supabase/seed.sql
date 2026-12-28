-- Synthetic seed data for the local stack. `supabase db reset` runs it after
-- the migrations. Both firms, every person, and every phone number are
-- fictional, and the numbers fall in the 555-0100 to 555-0199 range. The
-- fixed ids match fakes/values.ts.
--
-- The four accounts have fixed passwords that exist only on this local
-- stack, so the scripts and the tests can sign in without a secrets file. A
-- deployment creates its own accounts with generated passwords.
--
-- Each firm has one policyholder with one inspection, and a roofing
-- contractor who must attend it. Both contractors work weekday afternoons
-- only, from 1pm to 5pm in the firm's time zone.

insert into public.firms (id, slug, name, time_zone, opens_at, closes_at) values
  ('c3000000-0000-4000-8000-000000000001', 'quarrystone', 'Quarrystone Adjusting', 'America/New_York', '08:00', '17:00'),
  ('d4000000-0000-4000-8000-000000000002', 'cobalt-fen', 'Cobalt Fen Claims', 'America/Chicago', '08:00', '17:00');

-- Supabase Auth reads these columns, so the empty strings matter: a null
-- token column fails sign-in.
insert into auth.users (
  instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
  confirmation_token, recovery_token, email_change_token_new, email_change,
  email_change_token_current, phone_change, phone_change_token, reauthentication_token
)
select
  '00000000-0000-0000-0000-000000000000', account.id, 'authenticated', 'authenticated', account.email,
  extensions.crypt(account.password, extensions.gen_salt('bf')), now(),
  '{"provider":"email","providers":["email"]}', '{}', now(), now(),
  '', '', '', '', '', '', '', ''
from (values
  ('c3000000-0000-4000-8000-0000000000a1'::uuid, 'assistant@quarrystone.example', 'local-only-quarrystone-agent'),
  ('c3000000-0000-4000-8000-0000000000b1'::uuid, 'hester.galloway@quarrystone.example', 'local-only-quarrystone-supervisor'),
  ('d4000000-0000-4000-8000-0000000000a2'::uuid, 'assistant@cobalt-fen.example', 'local-only-cobalt-fen-agent'),
  ('d4000000-0000-4000-8000-0000000000b2'::uuid, 'linnet.osric@cobalt-fen.example', 'local-only-cobalt-fen-supervisor')
) as account (id, email, password);

insert into auth.identities (id, user_id, provider_id, identity_data, provider, last_sign_in_at, created_at, updated_at)
select gen_random_uuid(), id, id::text, jsonb_build_object('sub', id::text, 'email', email), 'email', now(), now(), now()
from auth.users
where email like '%@quarrystone.example' or email like '%@cobalt-fen.example';

insert into public.memberships (user_id, firm_id, role) values
  ('c3000000-0000-4000-8000-0000000000a1', 'c3000000-0000-4000-8000-000000000001', 'agent'),
  ('c3000000-0000-4000-8000-0000000000b1', 'c3000000-0000-4000-8000-000000000001', 'supervisor'),
  ('d4000000-0000-4000-8000-0000000000a2', 'd4000000-0000-4000-8000-000000000002', 'agent'),
  ('d4000000-0000-4000-8000-0000000000b2', 'd4000000-0000-4000-8000-000000000002', 'supervisor');

insert into public.adjusters (id, firm_id, name) values
  ('c3000000-0000-4000-8000-0000000000d1', 'c3000000-0000-4000-8000-000000000001', 'Mireille Danvers'),
  ('d4000000-0000-4000-8000-0000000000d2', 'd4000000-0000-4000-8000-000000000002', 'Osric Penhale');

insert into public.policyholders (id, firm_id, name, phone) values
  ('c3000000-0000-4000-8000-0000000000c1', 'c3000000-0000-4000-8000-000000000001', 'Ilsabet Thackeray', '+15555550142'),
  ('d4000000-0000-4000-8000-0000000000c2', 'd4000000-0000-4000-8000-000000000002', 'Tobiah Wrenshaw', '+15555550143');

-- Each inspection is booked 5 days after the stack was reset, at 2pm in the
-- firm's time zone, for two hours.
insert into public.appointments (id, firm_id, policyholder_id, adjuster_id, kind, starts_at, ends_at, contractor_phone)
select appointment.id, appointment.firm_id, appointment.policyholder_id, appointment.adjuster_id, 'inspection',
       (date_trunc('day', now() at time zone firm.time_zone) + interval '5 days 14 hours') at time zone firm.time_zone,
       (date_trunc('day', now() at time zone firm.time_zone) + interval '5 days 16 hours') at time zone firm.time_zone,
       appointment.contractor_phone
from (values
  ('c3000000-0000-4000-8000-0000000000e1'::uuid, 'c3000000-0000-4000-8000-000000000001'::uuid,
   'c3000000-0000-4000-8000-0000000000c1'::uuid, 'c3000000-0000-4000-8000-0000000000d1'::uuid, '+15555550170'),
  ('d4000000-0000-4000-8000-0000000000e2'::uuid, 'd4000000-0000-4000-8000-000000000002'::uuid,
   'd4000000-0000-4000-8000-0000000000c2'::uuid, 'd4000000-0000-4000-8000-0000000000d2'::uuid, '+15555550171')
) as appointment (id, firm_id, policyholder_id, adjuster_id, contractor_phone)
join public.firms firm on firm.id = appointment.firm_id;

-- Fernwhistle Roofing (+15555550170) works for Quarrystone's policyholder, and
-- Heronsgate Roofing (+15555550171) for Cobalt Fen's. Both work weekday
-- afternoons only.
insert into public.contractor_availability (firm_id, contractor_phone, weekday, starts_at, ends_at)
select firm_id, contractor_phone, weekday, '13:00', '17:00'
from (values
  ('c3000000-0000-4000-8000-000000000001'::uuid, '+15555550170'),
  ('d4000000-0000-4000-8000-000000000002'::uuid, '+15555550171')
) as contractor (firm_id, contractor_phone),
generate_series(1, 5) as weekday;
