-- Passkey sign-off on approvals, the supervisor's approval text, and the
-- switch that keeps the older session-only decision path.
--
-- How a passkey decision reaches the database:
--
-- 1. The signed-in supervisor or admin asks for a challenge with
--    passkey_decision_begin. It checks the same things proposal_decide
--    checks (the firm, the permission, the filer, the status, the
--    deadline) and stores a single-use challenge bound to the proposal,
--    the decision, the firm, and the user. It lives 2 minutes.
-- 2. The browser signs the challenge with the person's passkey.
-- 3. The Worker verifies the WebAuthn assertion with the stored public key
--    (src/approvals/webauthn.ts). Postgres has no ECDSA or RSA signature
--    check, so the signature itself is checked there.
-- 4. The Worker calls proposal_decide_signed on the person's own session
--    with an attestation: an HMAC-SHA256, under a key only the Worker and
--    this database hold, over the challenge id and value, the user, the firm, the
--    proposal, the decision, the credential, and the new signature
--    counter. A session token alone can't produce it, so a direct call to
--    this function with a stolen session and no verified assertion is
--    refused here, by the database.
-- 5. proposal_decide_signed spends the challenge, checks the credential
--    belongs to the caller in that firm, refuses a signature counter that
--    didn't move forward, and decides through the same core as
--    proposal_decide, recording which credential signed.
--
-- proposal_decide, the session-only path, is refused with 42501 and the
-- hint passkey_required unless the firm's approval_settings row turns it
-- on. No row means off. Only the service role writes that table.
--
-- Error codes added here:
--   VL005  the passkey challenge is missing, already used, or expired
--   VL006  the passkey's signature counter did not move forward
--   55000  the passkey verifier key is not set in this database
--   42501  with the hints passkey_required, passkey_missing,
--          assertion_invalid, or reauthentication_required

-- ------------------------------------------------------------ tables

-- The audit trail's action list, with the two actions this migration adds.
-- The list is restated in full because a CHECK can't be extended in place.
alter table public.audit_log drop constraint audit_log_action_check;
alter table public.audit_log add constraint audit_log_action_check check (action in (
  'policyholder.created', 'claim.created', 'appointment.booked', 'appointment.rescheduled',
  'appointment.confirmed', 'appointment.completed', 'appointment.cancelled', 'proposal.created',
  'proposal.approved', 'proposal.declined', 'proposal.expired', 'receipt.written', 'policy.updated',
  'handoff.recorded', 'handoff.claimed', 'handoff.closed', 'conversation_state.saved',
  'inbound_event.claimed', 'inbound_event.completed', 'channel_conversation.recorded',
  'intelligence_event.recorded', 'passkey.registered', 'approval_texts.updated'
));

-- Lets the database say "this proposal belongs to that firm" in a
-- composite foreign key, like the other firm-scoped tables.
alter table public.proposals add constraint proposals_id_firm_unique unique (id, firm_id);

-- How each decision was signed off. Null while pending, and for expiry.
alter table public.proposals
  add column decided_with text check (decided_with in ('session', 'passkey')),
  add column decided_credential_id uuid;

-- Per-firm switch for the session-only path. Off when there's no row.
create table public.approval_settings (
  firm_id                 uuid primary key references public.firms (id) on delete cascade,
  session_signoff_allowed boolean not null default false,
  updated_at              timestamptz not null default now()
);

-- One row per registered passkey. The public key is the credential's COSE
-- key converted to a JWK by the Worker at registration. It isn't secret,
-- but only its owner reads it.
create table public.passkey_credentials (
  id            uuid primary key default gen_random_uuid(),
  firm_id       uuid not null references public.firms (id) on delete cascade,
  user_id       uuid not null references auth.users (id) on delete cascade,
  credential_id text not null unique check (
    credential_id ~ '^[A-Za-z0-9_-]+$' and length(credential_id) between 16 and 1400
  ),
  public_key    jsonb not null check (jsonb_typeof(public_key) = 'object' and length(public_key::text) <= 2000),
  algorithm     integer not null check (algorithm in (-7, -257)),
  sign_count    bigint not null default 0 check (sign_count >= 0 and sign_count <= 4294967295),
  label         text not null check (length(label) between 1 and 60),
  created_at    timestamptz not null default now(),
  last_used_at  timestamptz,
  unique (id, firm_id)
);

alter table public.proposals
  add constraint proposals_decided_credential_fk
  foreign key (decided_credential_id) references public.passkey_credentials (id) on delete set null;

-- Single-use WebAuthn challenges. Nobody reads them through the API.
create table public.passkey_challenges (
  id          uuid primary key default gen_random_uuid(),
  firm_id     uuid not null references public.firms (id) on delete cascade,
  user_id     uuid not null references auth.users (id) on delete cascade,
  purpose     text not null check (purpose in ('register', 'decide')),
  proposal_id uuid,
  decision    public.proposal_decision,
  nonce       text not null,
  challenge   text not null,
  expires_at  timestamptz not null,
  used_at     timestamptz,
  created_at  timestamptz not null default now(),
  foreign key (proposal_id, firm_id) references public.proposals (id, firm_id) on delete cascade,
  constraint passkey_challenges_shape check (
    (purpose = 'decide') = (proposal_id is not null and decision is not null)
  )
);

create index passkey_challenges_user_idx on public.passkey_challenges (user_id, created_at);

-- The HMAC key the Worker and this database share. One row at most. Set
-- by the service role with passkey_verifier_key_set, never read by an API
-- role.
create table public.passkey_verifier (
  singleton boolean primary key default true check (singleton),
  key       bytea not null check (length(key) >= 32),
  set_at    timestamptz not null default now()
);

-- Each person's choice about approval texts, with the number to text.
-- Personal data, so only its owner reads it.
create table public.approval_text_settings (
  firm_id       uuid not null references public.firms (id) on delete cascade,
  user_id       uuid not null references auth.users (id) on delete cascade,
  phone         text check (phone ~ '^\+[1-9][0-9]{7,14}$'),
  texts_enabled boolean not null default false,
  updated_at    timestamptz not null default now(),
  primary key (firm_id, user_id),
  constraint approval_text_settings_phone_when_enabled check (not texts_enabled or phone is not null)
);

-- Texts prepared when a proposal is filed, one per person who turned
-- texts on. The job plane sends them through the text sender port.
create table public.approval_texts (
  id          uuid primary key default gen_random_uuid(),
  firm_id     uuid not null references public.firms (id) on delete cascade,
  proposal_id uuid not null,
  user_id     uuid not null references auth.users (id) on delete cascade,
  phone       text not null,
  status      text not null default 'prepared' check (status in ('prepared', 'sent', 'failed', 'skipped')),
  detail      text check (length(detail) <= 300),
  created_at  timestamptz not null default now(),
  sent_at     timestamptz,
  unique (proposal_id, user_id),
  foreign key (proposal_id, firm_id) references public.proposals (id, firm_id) on delete cascade
);

-- ------------------------------------------------------------ row-level security

alter table public.approval_settings      enable row level security;
alter table public.passkey_credentials    enable row level security;
alter table public.passkey_challenges     enable row level security;
alter table public.passkey_verifier       enable row level security;
alter table public.approval_text_settings enable row level security;
alter table public.approval_texts         enable row level security;

create policy approval_settings_read on public.approval_settings
  for select using (is_firm_member(firm_id));

create policy passkey_credentials_read_own on public.passkey_credentials
  for select using (user_id = auth.uid() and is_firm_member(firm_id));

create policy approval_text_settings_read_own on public.approval_text_settings
  for select using (user_id = auth.uid() and is_firm_member(firm_id));

-- passkey_challenges, passkey_verifier, and approval_texts have no policy,
-- so no API role reads a row of them.

-- ------------------------------------------------------------ internal helpers

-- base64url without padding, as WebAuthn writes it.
create or replace function public.base64url(p_bytes bytea)
returns text
language sql immutable set search_path = public, pg_temp as $$
  select rtrim(translate(replace(encode(p_bytes, 'base64'), E'\n', ''), '+/', '-_'), '=')
$$;

-- The challenge a browser signs, derived from a fresh nonce and the values
-- it's bound to. The TypeScript twin is deriveChallenge in
-- src/approvals/webauthn.ts.
create or replace function public.passkey_challenge_for(
  p_purpose  text,
  p_nonce    text,
  p_user_id  uuid,
  p_firm_id  uuid,
  p_proposal uuid,
  p_decision public.proposal_decision)
returns text
language sql immutable set search_path = public, pg_temp as $$
  select public.base64url(extensions.digest(convert_to(
    concat_ws('|', 'visitline.passkey.' || p_purpose || '.v1', p_nonce, p_user_id::text, p_firm_id::text,
              coalesce(p_proposal::text, ''), coalesce(p_decision::text, '')),
    'UTF8'), 'sha256'))
$$;

-- Whether an attestation is the HMAC-SHA256 of the message under the
-- verifier key, in lowercase hex. Raises 55000 when no key is set.
create or replace function public.passkey_attestation_valid(p_message text, p_attestation text)
returns boolean
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  verifier_key bytea;
begin
  select key into verifier_key from passkey_verifier where singleton;
  if verifier_key is null then
    raise exception 'passkey sign-off is not set up: the verifier key is missing' using errcode = '55000';
  end if;
  return p_attestation is not null
    and encode(extensions.hmac(convert_to(p_message, 'UTF8'), verifier_key, 'sha256'), 'hex') = lower(p_attestation);
end $$;

-- A fresh single-use challenge for the caller. Old ones of theirs that
-- have expired are removed first.
create or replace function public.passkey_challenge_issue(
  p_purpose  text,
  p_firm_id  uuid,
  p_proposal uuid,
  p_decision public.proposal_decision,
  p_lifetime interval)
returns passkey_challenges
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  issued passkey_challenges%rowtype;
  fresh  text := public.base64url(extensions.gen_random_bytes(32));
begin
  delete from passkey_challenges where user_id = auth.uid() and expires_at < now() - interval '1 hour';
  insert into passkey_challenges (firm_id, user_id, purpose, proposal_id, decision, nonce, challenge, expires_at)
  values (p_firm_id, auth.uid(), p_purpose, p_proposal, p_decision, fresh,
          passkey_challenge_for(p_purpose, fresh, auth.uid(), p_firm_id, p_proposal, p_decision),
          now() + p_lifetime)
  returning * into issued;
  return issued;
end $$;

-- ------------------------------------------------------------ the decision core

-- The body proposal_decide had before this migration, with two changes:
-- a decision with no credential (the session-only path) is refused unless
-- the firm's approval_settings row allows it, and the proposal records how
-- it was signed off. The session check comes after every other refusal, so
-- a refusal for the role, the filer, or a closed proposal reads as before.
-- Internal.
create or replace function public.proposal_decide_core(
  p_proposal_id uuid,
  p_decision    public.proposal_decision,
  p_credential  uuid)
returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  proposal proposals%rowtype;
  target   appointments%rowtype;
begin
  select * into proposal from proposals
  where id = p_proposal_id and is_firm_member(firm_id)
  for update;
  if not found then
    raise exception 'proposal not found' using errcode = 'P0002';
  end if;
  perform require_permission(proposal.firm_id, 'proposals.decide');
  if proposal.created_by = auth.uid() then
    raise exception 'the person who filed a proposal cannot decide it. Another supervisor or an admin must decide it'
      using errcode = '42501', hint = 'own_proposal';
  end if;
  if p_decision is null then
    raise exception 'a decision is required';
  end if;
  if proposal.status <> 'pending' then
    raise exception 'the proposal is already %', proposal.status using errcode = 'VL003';
  end if;
  if proposal.expires_at <= now() then
    raise exception 'the proposal expired at %', proposal.expires_at using errcode = 'VL003';
  end if;
  if p_credential is null and not coalesce(
       (select session_signoff_allowed from approval_settings where firm_id = proposal.firm_id), false) then
    raise exception 'this firm decides proposals with a passkey. Use the passkey sign-off on the Approvals page'
      using errcode = '42501', hint = 'passkey_required';
  end if;

  if p_decision = 'approve' then
    select * into target from appointments where id = proposal.appointment_id for update;
    if target.status not in ('scheduled', 'confirmed') then
      raise exception 'a % appointment cannot change', target.status;
    end if;
    if proposal.change = 'move' then
      if not is_active_adjuster(proposal.firm_id, proposal.requested_adjuster_id) then
        raise exception 'the requested adjuster is no longer an active adjuster in this firm. Decline the proposal instead';
      end if;
      perform require_open_slot(proposal.requested_adjuster_id, proposal.requested_starts_at,
                                proposal.requested_ends_at, target.id);
      update appointments
      set starts_at = proposal.requested_starts_at,
          ends_at = proposal.requested_ends_at,
          adjuster_id = proposal.requested_adjuster_id,
          updated_at = now()
      where id = target.id;
      insert into audit_log (firm_id, actor_id, action, entity_type, entity_id, detail)
      values (target.firm_id, auth.uid(), 'appointment.rescheduled', 'appointment', target.id,
              jsonb_build_object(
                'from', jsonb_build_object('starts_at', target.starts_at,
                                           'ends_at', target.ends_at,
                                           'adjuster_id', target.adjuster_id),
                'to', jsonb_build_object('starts_at', proposal.requested_starts_at,
                                         'ends_at', proposal.requested_ends_at,
                                         'adjuster_id', proposal.requested_adjuster_id),
                'policy', 'approved', 'proposal_id', proposal.id));
    else
      update appointments set status = 'cancelled', updated_at = now() where id = target.id;
      insert into audit_log (firm_id, actor_id, action, entity_type, entity_id, detail)
      values (target.firm_id, auth.uid(), 'appointment.cancelled', 'appointment', target.id,
              jsonb_build_object('from', target.status, 'to', 'cancelled',
                                 'proposal_id', proposal.id));
    end if;
  end if;

  update proposals
  set status = case p_decision when 'approve' then 'approved'::public.proposal_status
                               else 'declined'::public.proposal_status end,
      decided_by = auth.uid(),
      decided_at = now(),
      decided_with = case when p_credential is null then 'session' else 'passkey' end,
      decided_credential_id = p_credential
  where id = proposal.id;

  insert into audit_log (firm_id, actor_id, action, entity_type, entity_id, detail)
  values (proposal.firm_id, auth.uid(),
          case p_decision when 'approve' then 'proposal.approved' else 'proposal.declined' end,
          'proposal', proposal.id,
          jsonb_build_object('appointment_id', proposal.appointment_id, 'decision', p_decision,
                             'signoff', case when p_credential is null then 'session' else 'passkey' end,
                             'credential_id', p_credential));
end $$;

-- The session-only path. Same signature and refusals as before, plus the
-- passkey_required refusal when the firm hasn't turned this path on.
create or replace function public.proposal_decide(
  p_proposal_id uuid,
  p_decision    public.proposal_decision)
returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform proposal_decide_core(p_proposal_id, p_decision, null);
end $$;

-- ------------------------------------------------------------ registration

-- Starts adding a passkey. Only a person who may decide proposals in the
-- firm can add one, and only within 30 minutes of signing in with their
-- password, so a stolen session cookie that's older than that can't add an
-- attacker's passkey.
create or replace function public.passkey_registration_begin(p_firm_id uuid)
returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  fresh_sign_in_window constant interval := interval '30 minutes';
  signed_in_at timestamptz;
  issued       passkey_challenges%rowtype;
begin
  perform require_permission(p_firm_id, 'proposals.decide');
  select max(to_timestamp((method ->> 'timestamp')::double precision)) into signed_in_at
  from jsonb_array_elements(coalesce(auth.jwt() -> 'amr', '[]'::jsonb)) as method
  where method ->> 'method' = 'password' and (method ->> 'timestamp') ~ '^[0-9]+$';
  if signed_in_at is null or signed_in_at < now() - fresh_sign_in_window then
    raise exception 'adding a passkey needs a password sign-in in the last 30 minutes'
      using errcode = '42501', hint = 'reauthentication_required';
  end if;
  issued := passkey_challenge_issue('register', p_firm_id, null, null, interval '5 minutes');
  return jsonb_build_object(
    'challenge_id', issued.id, 'challenge', issued.challenge, 'nonce', issued.nonce,
    'firm_id', issued.firm_id, 'user_id', issued.user_id, 'expires_at', issued.expires_at,
    'credential_ids', coalesce((select jsonb_agg(credential_id order by created_at) from passkey_credentials
                                where user_id = auth.uid() and firm_id = p_firm_id), '[]'::jsonb));
end $$;

-- Stores a passkey the Worker verified. The attestation is the HMAC of
--   visitline.passkey.register.v1|challenge id|challenge|user id|firm id|credential id|algorithm|sign count|public key
-- where the public key is the exact JSON text passed in p_public_key.
create or replace function public.passkey_registration_finish(
  p_challenge_id  uuid,
  p_credential_id text,
  p_public_key    text,
  p_algorithm     integer,
  p_sign_count    bigint,
  p_label         text,
  p_attestation   text)
returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  credential_limit constant integer := 10;
  issued passkey_challenges%rowtype;
  new_id uuid;
begin
  select * into issued from passkey_challenges
  where id = p_challenge_id and user_id = auth.uid() and purpose = 'register'
  for update;
  if not found or issued.used_at is not null or issued.expires_at <= now() then
    raise exception 'the passkey challenge is missing, used, or expired. Start again' using errcode = 'VL005';
  end if;
  perform require_permission(issued.firm_id, 'proposals.decide');
  if not passkey_attestation_valid(
       concat_ws('|', 'visitline.passkey.register.v1', issued.id::text, issued.challenge, issued.user_id::text,
                 issued.firm_id::text, p_credential_id, p_algorithm::text, p_sign_count::text, p_public_key),
       p_attestation) then
    raise exception 'the passkey registration was not verified' using errcode = '42501', hint = 'assertion_invalid';
  end if;
  if (select count(*) from passkey_credentials where user_id = auth.uid() and firm_id = issued.firm_id)
     >= credential_limit then
    raise exception 'a person can register at most % passkeys in a firm', credential_limit;
  end if;

  update passkey_challenges set used_at = now() where id = issued.id;
  insert into passkey_credentials (firm_id, user_id, credential_id, public_key, algorithm, sign_count, label)
  values (issued.firm_id, auth.uid(), p_credential_id, p_public_key::jsonb, p_algorithm, p_sign_count,
          coalesce(nullif(btrim(p_label), ''), 'Passkey'))
  returning id into new_id;

  insert into audit_log (firm_id, actor_id, action, entity_type, entity_id, detail)
  values (issued.firm_id, auth.uid(), 'passkey.registered', 'passkey_credential', new_id,
          jsonb_build_object('credential_id', p_credential_id, 'algorithm', p_algorithm));
  return new_id;
end $$;

-- ------------------------------------------------------------ passkey decisions

-- Starts a passkey decision. Refuses exactly as proposal_decide would for
-- the firm, the role, the filer, and a closed proposal, and refuses a
-- caller with no passkey in the firm (42501, hint passkey_missing).
create or replace function public.passkey_decision_begin(
  p_proposal_id uuid,
  p_decision    public.proposal_decision)
returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  proposal proposals%rowtype;
  issued   passkey_challenges%rowtype;
  allowed  jsonb;
begin
  select * into proposal from proposals where id = p_proposal_id and is_firm_member(firm_id);
  if not found then
    raise exception 'proposal not found' using errcode = 'P0002';
  end if;
  perform require_permission(proposal.firm_id, 'proposals.decide');
  if proposal.created_by = auth.uid() then
    raise exception 'the person who filed a proposal cannot decide it. Another supervisor or an admin must decide it'
      using errcode = '42501', hint = 'own_proposal';
  end if;
  if p_decision is null then
    raise exception 'a decision is required';
  end if;
  if proposal.status <> 'pending' or proposal.expires_at <= now() then
    raise exception 'the proposal is already % or past its deadline', proposal.status using errcode = 'VL003';
  end if;
  select jsonb_agg(credential_id order by created_at) into allowed
  from passkey_credentials where user_id = auth.uid() and firm_id = proposal.firm_id;
  if allowed is null then
    raise exception 'register a passkey before deciding proposals' using errcode = '42501', hint = 'passkey_missing';
  end if;
  issued := passkey_challenge_issue('decide', proposal.firm_id, proposal.id, p_decision, interval '2 minutes');
  return jsonb_build_object(
    'challenge_id', issued.id, 'challenge', issued.challenge, 'nonce', issued.nonce,
    'firm_id', issued.firm_id, 'user_id', issued.user_id, 'proposal_id', issued.proposal_id,
    'decision', issued.decision, 'expires_at', issued.expires_at, 'credential_ids', allowed);
end $$;

-- Decides with a passkey the Worker verified. The attestation is the HMAC of
--   visitline.passkey.decide.v1|challenge id|challenge|user id|firm id|proposal id|decision|credential id|sign count
-- Naming the challenge itself means an old assertion replayed against a
-- fresh challenge id fails, even for a passkey whose counter stays at 0.
-- The challenge is spent in the same transaction as the decision.
create or replace function public.proposal_decide_signed(
  p_challenge_id  uuid,
  p_credential_id text,
  p_sign_count    bigint,
  p_attestation   text)
returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  issued     passkey_challenges%rowtype;
  credential passkey_credentials%rowtype;
begin
  select * into issued from passkey_challenges
  where id = p_challenge_id and user_id = auth.uid() and purpose = 'decide'
  for update;
  if not found or issued.used_at is not null or issued.expires_at <= now() then
    raise exception 'the passkey challenge is missing, used, or expired. Start again' using errcode = 'VL005';
  end if;
  select * into credential from passkey_credentials
  where credential_id = p_credential_id and user_id = auth.uid() and firm_id = issued.firm_id
  for update;
  if not found then
    raise exception 'that passkey is not registered to you in this firm' using errcode = '42501', hint = 'assertion_invalid';
  end if;
  if not passkey_attestation_valid(
       concat_ws('|', 'visitline.passkey.decide.v1', issued.id::text, issued.challenge, issued.user_id::text, issued.firm_id::text,
                 issued.proposal_id::text, issued.decision::text, p_credential_id, p_sign_count::text),
       p_attestation) then
    raise exception 'the passkey assertion was not verified' using errcode = '42501', hint = 'assertion_invalid';
  end if;
  if p_sign_count is null or p_sign_count < 0
     or ((credential.sign_count > 0 or p_sign_count > 0) and p_sign_count <= credential.sign_count) then
    raise exception 'the passkey signature counter did not move forward, which can mean a copied passkey'
      using errcode = 'VL006';
  end if;

  update passkey_challenges set used_at = now() where id = issued.id;
  update passkey_credentials set sign_count = p_sign_count, last_used_at = now() where id = credential.id;
  perform proposal_decide_core(issued.proposal_id, issued.decision, credential.id);
end $$;

-- ------------------------------------------------------------ approval texts

-- Saves the caller's own choice about approval texts. Only people who may
-- decide proposals get them. The number isn't written to the audit trail.
create or replace function public.approval_text_setting_save(
  p_firm_id uuid,
  p_phone   text,
  p_enabled boolean)
returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform require_permission(p_firm_id, 'proposals.decide');
  insert into approval_text_settings (firm_id, user_id, phone, texts_enabled, updated_at)
  values (p_firm_id, auth.uid(), nullif(btrim(p_phone), ''), coalesce(p_enabled, false), now())
  on conflict (firm_id, user_id) do update
  set phone = excluded.phone, texts_enabled = excluded.texts_enabled, updated_at = excluded.updated_at;
  insert into audit_log (firm_id, actor_id, action, entity_type, entity_id, detail)
  values (p_firm_id, auth.uid(), 'approval_texts.updated', 'membership',
          (select id from memberships where firm_id = p_firm_id and user_id = auth.uid() and active limit 1),
          jsonb_build_object('texts_enabled', coalesce(p_enabled, false)));
end $$;

-- When a proposal is filed, prepares one text for each active member of
-- the firm who may decide it, turned texts on, and didn't file it.
-- Internal, run by the trigger below.
create or replace function public.approval_texts_prepare()
returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  insert into approval_texts (firm_id, proposal_id, user_id, phone)
  select new.firm_id, new.id, setting.user_id, setting.phone
  from approval_text_settings setting
  join memberships member on member.firm_id = setting.firm_id and member.user_id = setting.user_id and member.active
  join role_permissions permission on permission.role = member.role and permission.permission = 'proposals.decide'
  where setting.firm_id = new.firm_id and setting.texts_enabled and setting.phone is not null
    and setting.user_id is distinct from new.created_by
  on conflict (proposal_id, user_id) do nothing;
  return null;
end $$;

create trigger proposals_prepare_approval_texts
  after insert on public.proposals
  for each row execute function public.approval_texts_prepare();

-- ------------------------------------------------------------ service role

-- Sets the verifier key the Worker holds as PASSKEY_VERIFIER_KEY. Service
-- role only.
create or replace function public.passkey_verifier_key_set(p_key text)
returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if p_key is null or length(p_key) < 32 then
    raise exception 'the verifier key must be at least 32 characters' using errcode = '23514';
  end if;
  insert into passkey_verifier (singleton, key, set_at) values (true, convert_to(p_key, 'UTF8'), now())
  on conflict (singleton) do update set key = excluded.key, set_at = excluded.set_at;
end $$;

-- The reset primitive, now also clearing what this migration added. The
-- verifier key isn't firm data, so it stays.
create or replace function public.firm_wipe()
returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  delete from approval_texts         where id is not null;
  delete from passkey_challenges     where id is not null;
  delete from approval_text_settings where firm_id is not null;
  delete from approval_settings      where firm_id is not null;
  delete from receipts            where id is not null;
  delete from intelligence_events where id is not null;
  delete from channel_conversations where firm_id is not null;
  delete from handoffs            where id is not null;
  delete from conversation_states where firm_id is not null;
  delete from inbound_events      where firm_id is not null;
  delete from proposals           where id is not null;
  delete from passkey_credentials where id is not null;
  delete from appointments        where id is not null;
  delete from claims              where id is not null;
  delete from policyholders       where id is not null;
  delete from territory_adjusters where firm_id is not null;
  delete from territories         where id is not null;
  delete from firm_policies       where firm_id is not null;
  delete from audit_log           where id is not null;
  delete from memberships         where id is not null;
  delete from offices             where id is not null;
end $$;

-- ------------------------------------------------------------ grants

revoke all on table public.approval_settings, public.passkey_credentials, public.passkey_challenges,
  public.passkey_verifier, public.approval_text_settings, public.approval_texts from anon, authenticated;
grant select on table public.approval_settings, public.passkey_credentials, public.passkey_challenges,
  public.passkey_verifier, public.approval_text_settings, public.approval_texts to anon, authenticated;
grant all on table public.approval_settings, public.passkey_credentials, public.passkey_challenges,
  public.passkey_verifier, public.approval_text_settings, public.approval_texts to service_role;

revoke execute on function public.base64url(bytea) from public, anon, authenticated;
revoke execute on function public.passkey_challenge_for(text, text, uuid, uuid, uuid, public.proposal_decision)
  from public, anon, authenticated;
revoke execute on function public.passkey_attestation_valid(text, text) from public, anon, authenticated;
revoke execute on function public.passkey_challenge_issue(text, uuid, uuid, public.proposal_decision, interval)
  from public, anon, authenticated;
revoke execute on function public.proposal_decide_core(uuid, public.proposal_decision, uuid) from public, anon, authenticated;
revoke execute on function public.approval_texts_prepare() from public, anon, authenticated;
revoke execute on function public.passkey_verifier_key_set(text) from public, anon, authenticated;
revoke execute on function public.passkey_registration_begin(uuid) from public, anon;
revoke execute on function public.passkey_registration_finish(uuid, text, text, integer, bigint, text, text) from public, anon;
revoke execute on function public.passkey_decision_begin(uuid, public.proposal_decision) from public, anon;
revoke execute on function public.proposal_decide_signed(uuid, text, bigint, text) from public, anon;
revoke execute on function public.approval_text_setting_save(uuid, text, boolean) from public, anon;
revoke execute on function public.firm_wipe() from public, anon, authenticated;

grant execute on function public.passkey_registration_begin(uuid) to authenticated, service_role;
grant execute on function public.passkey_registration_finish(uuid, text, text, integer, bigint, text, text)
  to authenticated, service_role;
grant execute on function public.passkey_decision_begin(uuid, public.proposal_decision) to authenticated, service_role;
grant execute on function public.proposal_decide_signed(uuid, text, bigint, text) to authenticated, service_role;
grant execute on function public.approval_text_setting_save(uuid, text, boolean) to authenticated, service_role;
grant execute on function public.passkey_verifier_key_set(text) to service_role;
grant execute on function public.firm_wipe() to service_role;
