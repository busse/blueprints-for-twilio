-- Synthetic seed data for the local stack. `supabase db reset` runs it after
-- the migrations. Both firms, every client, and every phone number are
-- fictional, and the numbers fall in the 555-0100 to 555-0199 range.
--
-- The two agent accounts have fixed passwords that exist only on this local
-- stack, so `make dev` and the tests can sign in without a secrets file. A
-- deployment creates its own agent accounts with generated passwords and
-- keeps them in Worker secrets.
--
-- One number, +15555550150, is a client of both firms on purpose. The tests
-- use it to show that the same person texting each firm sees only that
-- firm's appointment.

insert into public.firms (id, slug, name, time_zone) values
  ('a1000000-0000-4000-8000-000000000001', 'juniper-row', 'Juniper Row Dental', 'America/Chicago'),
  ('b2000000-0000-4000-8000-000000000002', 'ashgrove', 'Ashgrove Animal Clinic', 'America/Denver');

-- Agent accounts. Supabase Auth reads these columns, so the empty strings
-- matter: a null token column fails sign-in.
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
  ('a1000000-0000-4000-8000-0000000000a1'::uuid, 'assistant@juniper-row.example', 'local-only-juniper-row-agent'),
  ('b2000000-0000-4000-8000-0000000000b2'::uuid, 'assistant@ashgrove.example', 'local-only-ashgrove-agent')
) as account (id, email, password);

insert into auth.identities (id, user_id, provider_id, identity_data, provider, last_sign_in_at, created_at, updated_at)
select gen_random_uuid(), id, id::text, jsonb_build_object('sub', id::text, 'email', email), 'email', now(), now(), now()
from auth.users
where email in ('assistant@juniper-row.example', 'assistant@ashgrove.example');

insert into public.memberships (user_id, firm_id, role) values
  ('a1000000-0000-4000-8000-0000000000a1', 'a1000000-0000-4000-8000-000000000001', 'agent'),
  ('b2000000-0000-4000-8000-0000000000b2', 'b2000000-0000-4000-8000-000000000002', 'agent');

insert into public.clients (id, firm_id, name, phone) values
  ('a1000000-0000-4000-8000-000000000c01', 'a1000000-0000-4000-8000-000000000001', 'Odette Fairweather', '+15555550121'),
  ('a1000000-0000-4000-8000-000000000c02', 'a1000000-0000-4000-8000-000000000001', 'Wren Hollis', '+15555550150'),
  ('b2000000-0000-4000-8000-000000000c01', 'b2000000-0000-4000-8000-000000000002', 'Lucan Pemberly', '+15555550131'),
  ('b2000000-0000-4000-8000-000000000c02', 'b2000000-0000-4000-8000-000000000002', 'Wren Hollis', '+15555550150');

-- Appointments a few days ahead of whenever the stack was reset, in each
-- firm's morning, so the assistant always has an upcoming one to read.
insert into public.appointments (firm_id, client_id, service, starts_at) values
  ('a1000000-0000-4000-8000-000000000001', 'a1000000-0000-4000-8000-000000000c01', 'a cleaning', date_trunc('day', now()) + interval '3 days 15 hours'),
  ('a1000000-0000-4000-8000-000000000001', 'a1000000-0000-4000-8000-000000000c02', 'a crown fitting', date_trunc('day', now()) + interval '4 days 16 hours 30 minutes'),
  ('b2000000-0000-4000-8000-000000000002', 'b2000000-0000-4000-8000-000000000c01', 'a vaccination visit', date_trunc('day', now()) + interval '2 days 16 hours'),
  ('b2000000-0000-4000-8000-000000000002', 'b2000000-0000-4000-8000-000000000c02', 'a dental check for Biscuit', date_trunc('day', now()) + interval '5 days 18 hours');
