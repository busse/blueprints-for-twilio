-- Synthetic seed data for the local stack. `supabase db reset` runs it after
-- the migrations. Both businesses, every person, and every phone number are
-- fictional, and the numbers fall in the 555-0100 to 555-0199 range.
--
-- The accounts have fixed passwords, and the verifier key has a fixed
-- value, that exist only on this local stack, so `make dev` and the tests
-- work without a secrets file. A deployment creates its own accounts and
-- sets its own key (see the README).
--
-- Agathe Merrow is a supervisor at both businesses on purpose. The claim
-- test uses her to show that a passkey and a challenge stay inside the
-- business they were made for.

insert into public.businesses (id, slug, name, time_zone) values
  ('0a000000-0000-4000-8000-000000000001', 'quillfeather', 'Quillfeather Chimney Sweeps', 'America/New_York'),
  ('0b000000-0000-4000-8000-000000000002', 'brackenford', 'Brackenford Gutter Works', 'America/Chicago');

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
  ('0a000000-0000-4000-8000-0000000000a1'::uuid, 'philippa@quillfeather.example', 'local-only-philippa'),
  ('0a000000-0000-4000-8000-0000000000a2'::uuid, 'leopold@quillfeather.example', 'local-only-leopold'),
  ('0a000000-0000-4000-8000-0000000000a3'::uuid, 'agathe@quillfeather.example', 'local-only-agathe'),
  ('0a000000-0000-4000-8000-0000000000a4'::uuid, 'ione@quillfeather.example', 'local-only-ione'),
  ('0a000000-0000-4000-8000-0000000000a5'::uuid, 'assistant@quillfeather.example', 'local-only-assistant'),
  ('0b000000-0000-4000-8000-0000000000b1'::uuid, 'cosmo@brackenford.example', 'local-only-cosmo')
) as account (id, email, password);

insert into auth.identities (id, user_id, provider_id, identity_data, provider, last_sign_in_at, created_at, updated_at)
select gen_random_uuid(), id, id::text, jsonb_build_object('sub', id::text, 'email', email), 'email', now(), now(), now()
from auth.users
where email like '%@quillfeather.example' or email like '%@brackenford.example';

insert into public.memberships (business_id, user_id, role, display_name) values
  ('0a000000-0000-4000-8000-000000000001', '0a000000-0000-4000-8000-0000000000a1', 'admin', 'Philippa Corrigall'),
  ('0a000000-0000-4000-8000-000000000001', '0a000000-0000-4000-8000-0000000000a2', 'supervisor', 'Leopold Ostrander'),
  ('0a000000-0000-4000-8000-000000000001', '0a000000-0000-4000-8000-0000000000a3', 'supervisor', 'Agathe Merrow'),
  ('0a000000-0000-4000-8000-000000000001', '0a000000-0000-4000-8000-0000000000a4', 'scheduler', 'Ione Petrakis'),
  ('0a000000-0000-4000-8000-000000000001', '0a000000-0000-4000-8000-0000000000a5', 'agent', 'Scheduling assistant'),
  ('0b000000-0000-4000-8000-000000000002', '0b000000-0000-4000-8000-0000000000b1', 'supervisor', 'Cosmo Varga'),
  ('0b000000-0000-4000-8000-000000000002', '0a000000-0000-4000-8000-0000000000a3', 'supervisor', 'Agathe Merrow');

-- The numbers an approval request would go to. Nothing texts them.
insert into public.approval_numbers (business_id, user_id, phone) values
  ('0a000000-0000-4000-8000-000000000001', '0a000000-0000-4000-8000-0000000000a1', '+15555550111'),
  ('0a000000-0000-4000-8000-000000000001', '0a000000-0000-4000-8000-0000000000a2', '+15555550112'),
  ('0a000000-0000-4000-8000-000000000001', '0a000000-0000-4000-8000-0000000000a3', '+15555550113'),
  ('0b000000-0000-4000-8000-000000000002', '0a000000-0000-4000-8000-0000000000a3', '+15555550113'),
  ('0b000000-0000-4000-8000-000000000002', '0b000000-0000-4000-8000-0000000000b1', '+15555550121');

-- Weekdays 8:00am to 5:00pm, no weekends without approval, and 4 hours
-- for a supervisor to decide.
insert into public.business_policies (business_id, weekends_allowed, business_hours_start, business_hours_end, proposal_expiry_minutes) values
  ('0a000000-0000-4000-8000-000000000001', false, '08:00', '17:00', 240),
  ('0b000000-0000-4000-8000-000000000002', false, '07:00', '16:00', 240);

insert into public.customers (id, business_id, full_name, phone) values
  ('0a000000-0000-4000-8000-000000000c01', '0a000000-0000-4000-8000-000000000001', 'Fennimore Hask', '+15555550142'),
  ('0b000000-0000-4000-8000-000000000c01', '0b000000-0000-4000-8000-000000000002', 'Tamsin Ruddle', '+15555550167');

-- Each visit is on Wednesday of next week at 10:00am in the business's own
-- time zone, so it's always upcoming after a reset.
insert into public.visits (id, business_id, customer_id, service, starts_at, ends_at)
select v.id, v.business_id, v.customer_id, v.service,
       (date_trunc('week', now() at time zone b.time_zone) + interval '9 days 10 hours') at time zone b.time_zone,
       (date_trunc('week', now() at time zone b.time_zone) + interval '9 days 11 hours') at time zone b.time_zone
from (values
  ('0a000000-0000-4000-8000-000000000d01'::uuid, '0a000000-0000-4000-8000-000000000001'::uuid, '0a000000-0000-4000-8000-000000000c01'::uuid, 'a chimney inspection'),
  ('0b000000-0000-4000-8000-000000000d01'::uuid, '0b000000-0000-4000-8000-000000000002'::uuid, '0b000000-0000-4000-8000-000000000c01'::uuid, 'a gutter cleaning')
) as v (id, business_id, customer_id, service)
join public.businesses b on b.id = v.business_id;

-- The local verifier key. make dev passes the same value to the Worker.
select public.passkey_verifier_key_set('local-only-passkey-verifier-key-change-me');
