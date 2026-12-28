-- The approval path: policy rules, rescheduling within policy, filing a
-- proposal, passkey registration, the passkey decision, removal, and
-- expiry. Each function that changes data is SECURITY DEFINER, checks the
-- caller inside, and writes an audit row in the same transaction.
--
-- How a decision reaches the database:
--
-- 1. passkey_decision_begin refuses exactly as a decision would (another
--    business, a role that can't decide, the filer, a closed proposal, a
--    passed deadline) and stores a single-use challenge bound to the
--    proposal, the decision, the business, and the user. It lives 2
--    minutes.
-- 2. The browser signs the challenge with the person's passkey.
-- 3. The Worker verifies the WebAuthn assertion (src/webauthn.ts).
--    Postgres can't check an ECDSA or RSA signature.
-- 4. The Worker calls proposal_decide_signed on the person's own session
--    with an attestation, an HMAC-SHA256 under a key only the Worker and
--    this database hold. A stolen session token can't produce it, so a
--    direct call without a verified assertion is refused here.
-- 5. proposal_decide_signed spends the challenge, checks the passkey is the
--    caller's in that business and not removed, refuses a counter that
--    didn't move forward, and decides.
--
-- There is no decision path without a passkey. The working app keeps an
-- older session-only path behind a switch that is off by default. This
-- blueprint leaves it out, and a CHECK on proposals refuses any decision
-- that doesn't name a passkey.
--
-- Error codes:
--   P0002  the row is missing or belongs to another business
--   42501  the caller may not do this. Hints: own_proposal, passkey_missing,
--          assertion_invalid, attestation_mismatch, reauthentication_required
--   VL001  the change is outside policy and needs approval
--   VL003  the proposal was already decided or is past its deadline
--   VL005  the passkey challenge is missing, used, or expired
--   VL015  the visit changed after the proposal was filed
--   VL006  the passkey's signature counter didn't move forward
--   VL007  too many sign-offs started and not finished
--   55000  the verifier key isn't set in this database

-- ------------------------------------------------------------ internal helpers

create or replace function public.require_role(target uuid, roles public.member_role[])
returns void
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  if auth.uid() is null or not has_role(target, roles) then
    raise exception 'your role in this business does not allow this' using errcode = '42501';
  end if;
end $$;

-- The rules a requested slot triggers, read in the business's time zone.
-- An empty array means the slot is within policy.
create or replace function public.policy_rules_for(p_business uuid, p_starts timestamptz, p_ends timestamptz)
returns public.policy_rule[]
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  policy      business_policies%rowtype;
  zone        text;
  local_start timestamp;
  local_end   timestamp;
  rules       public.policy_rule[] := '{}';
begin
  select * into policy from business_policies where business_id = p_business;
  if not found then
    raise exception 'the business has no scheduling policy';
  end if;
  select time_zone into zone from businesses where id = p_business;
  local_start := p_starts at time zone zone;
  local_end := p_ends at time zone zone;
  if not policy.weekends_allowed
     and (extract(isodow from local_start) in (6, 7) or extract(isodow from local_end) in (6, 7)) then
    rules := rules || 'weekend'::public.policy_rule;
  end if;
  if local_start::date <> local_end::date
     or local_start::time < policy.business_hours_start or local_end::time > policy.business_hours_end then
    rules := rules || 'outside_business_hours'::public.policy_rule;
  end if;
  return rules;
end $$;

-- A visit the caller's business owns, locked, or P0002. Another business's
-- visit reads as missing, the same as one that doesn't exist.
create or replace function public.visit_for_caller(p_visit uuid, p_starts timestamptz, p_ends timestamptz)
returns public.visits
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  found_row visits%rowtype;
begin
  select * into found_row from visits where id = p_visit and is_member(business_id) for update;
  if not found then
    raise exception 'visit not found' using errcode = 'P0002';
  end if;
  if found_row.status = 'cancelled' then
    raise exception 'a cancelled visit cannot change';
  end if;
  if p_starts is null or p_ends is null or p_ends <= p_starts or p_ends > p_starts + interval '12 hours' then
    raise exception 'the end time must be after the start time and within 12 hours of it';
  end if;
  if p_starts <= now() then
    raise exception 'the new time has already passed' using errcode = '22023';
  end if;
  return found_row;
end $$;

-- base64url without padding, as WebAuthn writes it.
create or replace function public.base64url(p_bytes bytea)
returns text
language sql immutable set search_path = public, pg_temp as $$
  select rtrim(translate(replace(encode(p_bytes, 'base64'), E'\n', ''), '+/', '-_'), '=')
$$;

-- The challenge a browser signs, derived from a fresh nonce and the values
-- it's bound to. The TypeScript twin is deriveChallenge in src/webauthn.ts.
create or replace function public.passkey_challenge_for(
  p_purpose text, p_nonce text, p_user uuid, p_business uuid, p_proposal uuid, p_decision public.proposal_decision)
returns text
language sql immutable set search_path = public, pg_temp as $$
  select public.base64url(extensions.digest(convert_to(
    concat_ws('|', 'a2h-approval.passkey.' || p_purpose || '.v1', p_nonce, p_user::text, p_business::text,
              coalesce(p_proposal::text, ''), coalesce(p_decision::text, '')),
    'UTF8'), 'sha256'))
$$;

-- Whether an attestation is the HMAC-SHA256 of the message under the
-- verifier key, in lowercase hex. The two values are compared as SHA-256
-- digests, so the comparison doesn't stop at the first differing
-- character. Raises 55000 when no key is set.
create or replace function public.passkey_attestation_valid(p_message text, p_attestation text)
returns boolean
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  verifier_key bytea;
  expected     text;
begin
  select key into verifier_key from passkey_verifier where singleton;
  if verifier_key is null then
    raise exception 'passkey sign-off is not set up: the verifier key is missing' using errcode = '55000';
  end if;
  expected := encode(extensions.hmac(convert_to(p_message, 'UTF8'), verifier_key, 'sha256'), 'hex');
  return extensions.digest(convert_to(expected, 'UTF8'), 'sha256')
       = extensions.digest(convert_to(lower(coalesce(p_attestation, '')), 'UTF8'), 'sha256');
end $$;

-- A fresh single-use challenge for the caller. The caller's spent and
-- expired challenges are removed first, and a caller with 5 open ones is
-- refused with VL007.
create or replace function public.passkey_challenge_issue(
  p_purpose text, p_business uuid, p_proposal uuid, p_decision public.proposal_decision, p_lifetime interval)
returns public.passkey_challenges
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  open_limit constant integer := 5;
  issued passkey_challenges%rowtype;
  fresh  text := public.base64url(extensions.gen_random_bytes(32));
begin
  -- One at a time for each person, so parallel requests can't pass the limit together.
  perform pg_advisory_xact_lock(hashtextextended('passkey_challenge:' || auth.uid()::text, 0));
  delete from passkey_challenges where user_id = auth.uid() and (expires_at <= now() or used_at is not null);
  if (select count(*) from passkey_challenges where user_id = auth.uid()) >= open_limit then
    raise exception 'too many passkey sign-offs were started and not finished. Wait two minutes and start again'
      using errcode = 'VL007';
  end if;
  insert into passkey_challenges (business_id, user_id, purpose, proposal_id, decision, nonce, challenge, expires_at)
  values (p_business, auth.uid(), p_purpose, p_proposal, p_decision, fresh,
          passkey_challenge_for(p_purpose, fresh, auth.uid(), p_business, p_proposal, p_decision), now() + p_lifetime)
  returning * into issued;
  return issued;
end $$;

-- Loads a proposal the caller may decide now, locked, or raises. Both the
-- start of a sign-off and the decision itself run these same checks, so a
-- refusal reads the same at either step.
create or replace function public.proposal_for_decision(p_proposal uuid)
returns public.proposals
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  proposal proposals%rowtype;
begin
  select * into proposal from proposals where id = p_proposal and is_member(business_id) for update;
  if not found then
    raise exception 'proposal not found' using errcode = 'P0002';
  end if;
  perform require_role(proposal.business_id, array['admin', 'supervisor']::public.member_role[]);
  if proposal.created_by = auth.uid() then
    raise exception 'the person who filed a proposal cannot decide it. Another supervisor or an admin must decide it'
      using errcode = '42501', hint = 'own_proposal';
  end if;
  if proposal.status <> 'pending' then
    raise exception 'the proposal is already %', proposal.status using errcode = 'VL003';
  end if;
  if proposal.expires_at <= now() then
    raise exception 'the proposal passed its deadline at %', proposal.expires_at using errcode = 'VL003';
  end if;
  return proposal;
end $$;

-- ------------------------------------------------------------ scheduling

-- Moves a visit, only when the new slot is within policy. Anything else is
-- refused with VL001 and the rules in the detail, and goes through
-- proposal_create instead.
create or replace function public.visit_reschedule(p_visit uuid, p_starts timestamptz, p_ends timestamptz)
returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  target visits%rowtype;
  rules  public.policy_rule[];
begin
  target := visit_for_caller(p_visit, p_starts, p_ends);
  perform require_role(target.business_id, array['admin', 'supervisor', 'scheduler', 'agent']::public.member_role[]);
  rules := policy_rules_for(target.business_id, p_starts, p_ends);
  if cardinality(rules) > 0 then
    raise exception 'the change is outside policy (%) and needs approval', array_to_string(rules, ', ')
      using errcode = 'VL001', detail = array_to_string(rules, ',');
  end if;
  update visits set starts_at = p_starts, ends_at = p_ends, updated_at = now() where id = target.id;
  insert into audit_log (business_id, actor_id, action, entity_id, detail)
  values (target.business_id, auth.uid(), 'visit.rescheduled', target.id,
          jsonb_build_object('from', target.starts_at, 'to', p_starts, 'policy', 'within_policy'));
end $$;

-- Files a change outside policy for a supervisor. The rules are computed
-- here, never taken from the caller. The deadline and the default come
-- from the business's policy, and the default is never approval. The
-- deadline is never after the requested time, so nobody can approve a time
-- that has passed.
create or replace function public.proposal_create(
  p_visit          uuid,
  p_starts         timestamptz,
  p_ends           timestamptz,
  p_recommendation public.proposal_decision,
  p_evidence       jsonb default '{}'::jsonb)
returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  target visits%rowtype;
  policy business_policies%rowtype;
  rules  public.policy_rule[];
  new_id uuid;
begin
  target := visit_for_caller(p_visit, p_starts, p_ends);
  perform require_role(target.business_id, array['admin', 'supervisor', 'scheduler', 'agent']::public.member_role[]);
  if p_recommendation is null or p_evidence is null or jsonb_typeof(p_evidence) <> 'object' then
    raise exception 'a recommendation and evidence as a JSON object are required';
  end if;
  rules := policy_rules_for(target.business_id, p_starts, p_ends);
  if cardinality(rules) = 0 then
    raise exception 'the change is within policy. Reschedule the visit instead';
  end if;
  -- One past its deadline waits for nobody, even if the cron hasn't run yet.
  perform proposals_expire_due(target.id);
  if exists (select 1 from proposals where visit_id = target.id and status = 'pending') then
    raise exception 'the visit already has a proposal waiting for a decision';
  end if;
  select * into policy from business_policies where business_id = target.business_id;
  insert into proposals (business_id, visit_id, requested_starts_at, requested_ends_at, original_starts_at,
                         original_ends_at, rules, evidence, recommendation, expires_at, default_outcome, created_by)
  values (target.business_id, target.id, p_starts, p_ends, target.starts_at, target.ends_at, rules, p_evidence,
          p_recommendation, least(now() + make_interval(mins => policy.proposal_expiry_minutes), p_starts), policy.expiry_outcome, auth.uid())
  returning id into new_id;
  insert into audit_log (business_id, actor_id, action, entity_id, detail)
  values (target.business_id, auth.uid(), 'proposal.created', new_id,
          jsonb_build_object('visit_id', target.id, 'rules', to_jsonb(rules), 'default_outcome', policy.expiry_outcome));
  return new_id;
end $$;

-- ------------------------------------------------------------ passkey registration

-- Starts adding a passkey. Only someone who may decide proposals can add
-- one, and only within 30 minutes of a password sign-in, read from the
-- token's amr claim, so an older stolen session can't add an attacker's
-- passkey.
create or replace function public.passkey_registration_begin(p_business uuid)
returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  signed_in_at timestamptz;
  issued       passkey_challenges%rowtype;
begin
  perform require_role(p_business, array['admin', 'supervisor']::public.member_role[]);
  select max(to_timestamp((method ->> 'timestamp')::double precision)) into signed_in_at
  from jsonb_array_elements(coalesce(auth.jwt() -> 'amr', '[]'::jsonb)) as method
  where method ->> 'method' = 'password' and (method ->> 'timestamp') ~ '^[0-9]+$';
  if signed_in_at is null or signed_in_at < now() - interval '30 minutes' then
    raise exception 'adding a passkey needs a password sign-in in the last 30 minutes'
      using errcode = '42501', hint = 'reauthentication_required';
  end if;
  issued := passkey_challenge_issue('register', p_business, null, null, interval '5 minutes');
  return jsonb_build_object(
    'challenge_id', issued.id, 'challenge', issued.challenge, 'nonce', issued.nonce,
    'business_id', issued.business_id, 'user_id', issued.user_id, 'expires_at', issued.expires_at,
    'credential_ids', coalesce((select jsonb_agg(credential_id order by created_at) from passkey_credentials
                                where user_id = auth.uid() and business_id = p_business and removed_at is null), '[]'::jsonb));
end $$;

-- Stores a passkey the Worker verified. The attestation is the HMAC of
--   a2h-approval.passkey.register.v1|challenge id|challenge|user|business|credential id|algorithm|sign count|public key
create or replace function public.passkey_registration_finish(
  p_challenge_id uuid, p_credential_id text, p_public_key text, p_algorithm integer,
  p_sign_count bigint, p_label text, p_attestation text)
returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  issued passkey_challenges%rowtype;
  new_id uuid;
begin
  select * into issued from passkey_challenges
  where id = p_challenge_id and user_id = auth.uid() and purpose = 'register' for update;
  if not found or issued.used_at is not null or issued.expires_at <= now() then
    raise exception 'the passkey challenge is missing, used, or expired. Start again' using errcode = 'VL005';
  end if;
  perform require_role(issued.business_id, array['admin', 'supervisor']::public.member_role[]);
  if not passkey_attestation_valid(
       concat_ws('|', 'a2h-approval.passkey.register.v1', issued.id::text, issued.challenge, issued.user_id::text,
                 issued.business_id::text, p_credential_id, p_algorithm::text, p_sign_count::text, p_public_key),
       p_attestation) then
    raise exception 'the attestation does not match: the Worker and the database may hold different verifier keys'
      using errcode = '42501', hint = 'attestation_mismatch';
  end if;
  if (select count(*) from passkey_credentials
      where user_id = auth.uid() and business_id = issued.business_id and removed_at is null) >= 10 then
    raise exception 'a person can register at most 10 passkeys in a business';
  end if;
  update passkey_challenges set used_at = now() where id = issued.id;
  insert into passkey_credentials (business_id, user_id, credential_id, public_key, algorithm, sign_count, label)
  values (issued.business_id, auth.uid(), p_credential_id, p_public_key::jsonb, p_algorithm, p_sign_count,
          coalesce(nullif(btrim(p_label), ''), 'Passkey'))
  returning id into new_id;
  insert into audit_log (business_id, actor_id, action, entity_id, detail)
  values (issued.business_id, auth.uid(), 'passkey.registered', new_id, jsonb_build_object('credential_id', p_credential_id));
  return new_id;
end $$;

-- Removes a passkey. Its owner can, and so can an admin of its business.
-- The row stays, marked removed, so its decisions still name it.
create or replace function public.passkey_credential_remove(p_credential uuid)
returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  credential passkey_credentials%rowtype;
begin
  select * into credential from passkey_credentials where id = p_credential and is_member(business_id) for update;
  if not found then
    raise exception 'passkey not found' using errcode = 'P0002';
  end if;
  if credential.user_id <> auth.uid() and not has_role(credential.business_id, array['admin']::public.member_role[]) then
    raise exception 'only the passkey''s owner or an admin of the business can remove it' using errcode = '42501';
  end if;
  if credential.removed_at is not null then
    raise exception 'the passkey is already removed' using errcode = 'VL003';
  end if;
  update passkey_credentials set removed_at = now(), removed_by = auth.uid() where id = credential.id;
  insert into audit_log (business_id, actor_id, action, entity_id, detail)
  values (credential.business_id, auth.uid(), 'passkey.removed', credential.id, jsonb_build_object('owner_id', credential.user_id));
end $$;

-- ------------------------------------------------------------ the passkey decision

-- Starts a decision: the same refusals as the decision, then a caller with
-- no passkey in the business is refused (hint passkey_missing).
create or replace function public.passkey_decision_begin(p_proposal uuid, p_decision public.proposal_decision)
returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  proposal proposals%rowtype;
  issued   passkey_challenges%rowtype;
  allowed  jsonb;
begin
  if p_decision is null then
    raise exception 'a decision is required';
  end if;
  proposal := proposal_for_decision(p_proposal);
  select jsonb_agg(credential_id order by created_at) into allowed from passkey_credentials
  where user_id = auth.uid() and business_id = proposal.business_id and removed_at is null;
  if allowed is null then
    raise exception 'add a passkey before deciding proposals' using errcode = '42501', hint = 'passkey_missing';
  end if;
  issued := passkey_challenge_issue('decide', proposal.business_id, proposal.id, p_decision, interval '2 minutes');
  return jsonb_build_object(
    'challenge_id', issued.id, 'challenge', issued.challenge, 'nonce', issued.nonce,
    'business_id', issued.business_id, 'user_id', issued.user_id, 'proposal_id', issued.proposal_id,
    'decision', issued.decision, 'expires_at', issued.expires_at, 'credential_ids', allowed);
end $$;

-- Decides with a passkey the Worker verified. The attestation is the HMAC of
--   a2h-approval.passkey.decide.v1|challenge id|challenge|user|business|proposal|decision|credential id|sign count|assertion
-- where the assertion is the exact JSON text of the WebAuthn assertion the
-- Worker verified. It's stored on the proposal as the A2H RESPONSE's
-- evidence, so anyone with the passkey's public key can check it later.
-- The challenge row decides the proposal and the decision, so a caller
-- can't point a signature at anything else. The challenge is locked and
-- spent in the same transaction as the decision, so two requests with one
-- assertion decide once.
create or replace function public.proposal_decide_signed(
  p_challenge_id uuid, p_challenge text, p_credential_id text, p_sign_count bigint, p_assertion text, p_attestation text)
returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  issued     passkey_challenges%rowtype;
  credential passkey_credentials%rowtype;
  proposal   proposals%rowtype;
  target     visits%rowtype;
begin
  select * into issued from passkey_challenges
  where id = p_challenge_id and user_id = auth.uid() and purpose = 'decide' for update;
  if not found or issued.used_at is not null or issued.expires_at <= now() then
    raise exception 'the passkey challenge is missing, used, or expired. Start again' using errcode = 'VL005';
  end if;
  -- A challenge value that isn't this row's is a form that was tampered
  -- with or mixed up, never a key problem, so it isn't reported as one.
  if p_challenge is distinct from issued.challenge then
    raise exception 'the signed challenge is not the one issued for this sign-off' using errcode = '42501', hint = 'assertion_invalid';
  end if;
  select * into credential from passkey_credentials
  where credential_id = p_credential_id and user_id = auth.uid() and business_id = issued.business_id and removed_at is null
  for update;
  if not found then
    raise exception 'that passkey is not registered to you in this business' using errcode = '42501', hint = 'assertion_invalid';
  end if;
  if not passkey_attestation_valid(
       concat_ws('|', 'a2h-approval.passkey.decide.v1', issued.id::text, issued.challenge, issued.user_id::text,
                 issued.business_id::text, issued.proposal_id::text, issued.decision::text, p_credential_id, p_sign_count::text,
                 p_assertion),
       p_attestation) then
    raise exception 'the attestation does not match: the Worker and the database may hold different verifier keys'
      using errcode = '42501', hint = 'attestation_mismatch';
  end if;
  if p_sign_count is null or p_sign_count < 0
     or ((credential.sign_count > 0 or p_sign_count > 0) and p_sign_count <= credential.sign_count) then
    raise exception 'the passkey signature counter did not move forward, which can mean a copied passkey' using errcode = 'VL006';
  end if;

  proposal := proposal_for_decision(issued.proposal_id);
  update passkey_challenges set used_at = now() where id = issued.id;
  update passkey_credentials set sign_count = p_sign_count, last_used_at = now() where id = credential.id;

  if issued.decision = 'approve' then
    select * into target from visits where id = proposal.visit_id and status <> 'cancelled' for update;
    if not found then
      raise exception 'a cancelled visit cannot change';
    end if;
    -- The request was about the visit as it was then. A newer change wins.
    if (target.starts_at, target.ends_at) is distinct from (proposal.original_starts_at, proposal.original_ends_at) then
      raise exception 'the visit changed after this proposal was filed. Decline the proposal, and file a new one if the change is still wanted'
        using errcode = 'VL015';
    end if;
    update visits set starts_at = proposal.requested_starts_at, ends_at = proposal.requested_ends_at, updated_at = now()
    where id = proposal.visit_id;
    insert into audit_log (business_id, actor_id, action, entity_id, detail)
    values (proposal.business_id, auth.uid(), 'visit.rescheduled', proposal.visit_id,
            jsonb_build_object('from', target.starts_at, 'to', proposal.requested_starts_at,
                               'policy', 'approved', 'proposal_id', proposal.id));
  end if;
  update proposals
  set status = case issued.decision when 'approve' then 'approved'::public.proposal_status else 'declined'::public.proposal_status end,
      decided_by = auth.uid(), decided_at = now(),
      decided_credential_id = credential.id, decided_credential_label = credential.label,
      decided_assertion = p_assertion::jsonb, decided_nonce = issued.nonce
  where id = proposal.id;
  insert into audit_log (business_id, actor_id, action, entity_id, detail)
  values (proposal.business_id, auth.uid(),
          case issued.decision when 'approve' then 'proposal.approved' else 'proposal.declined' end, proposal.id,
          jsonb_build_object('decision', issued.decision, 'credential_id', credential.id));
end $$;

-- ------------------------------------------------------------ service role

-- Expires every pending proposal past its deadline with its default, which
-- can only be decline, so the visit stays as booked. Run by the Worker's
-- cron, and for one visit when a new proposal is filed. Returns how many
-- expired.
create or replace function public.proposals_expire_due(p_visit uuid default null)
returns integer
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  due     proposals%rowtype;
  expired integer := 0;
begin
  for due in
    select * from proposals
    where status = 'pending' and expires_at <= now() and (p_visit is null or visit_id = p_visit)
    order by expires_at for update skip locked
  loop
    update proposals set status = 'expired', decided_at = now() where id = due.id;
    insert into audit_log (business_id, actor_id, action, entity_id, detail)
    values (due.business_id, null, 'proposal.expired', due.id,
            jsonb_build_object('default_outcome', due.default_outcome, 'expires_at', due.expires_at));
    expired := expired + 1;
  end loop;
  return expired;
end $$;

-- Sets the key the Worker holds as PASSKEY_VERIFIER_KEY.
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

-- Which tables have row-level security, and which privileges beyond
-- SELECT the API roles hold. The database test reads it.
create or replace function public.table_security_report()
returns table (table_name text, rls_enabled boolean, api_privileges text[])
language sql stable security definer set search_path = public, pg_temp as $$
  select c.relname::text, c.relrowsecurity,
    array(
      select api_role || ':' || privilege
      from unnest(array['anon', 'authenticated']) as api_role,
           unnest(array['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN']) as privilege
      where case when privilege in ('INSERT', 'UPDATE', 'REFERENCES')
                 then has_any_column_privilege(api_role, c.oid, privilege)
                 else has_table_privilege(api_role, c.oid, privilege) end
      order by 1)
  from pg_class c
  where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p')
  order by c.relname
$$;

-- ------------------------------------------------------------ grants

-- The local stack's default ACL grants EXECUTE on every new function to the
-- API roles, so everything is revoked first and each grant is written out.
-- Without this, a signed-in person could call passkey_verifier_key_set and
-- choose the key that vouches for passkeys. test/database.test.ts checks
-- every internal function. Signed-in people may call the audited
-- functions, and each one refuses the wrong caller itself.
revoke execute on all functions in schema public from public, anon, authenticated;
grant execute on function public.is_member(uuid) to anon, authenticated, service_role;
grant execute on function public.has_role(uuid, public.member_role[]) to anon, authenticated, service_role;
grant execute on function public.visit_reschedule(uuid, timestamptz, timestamptz) to authenticated, service_role;
grant execute on function public.proposal_create(uuid, timestamptz, timestamptz, public.proposal_decision, jsonb) to authenticated, service_role;
grant execute on function public.passkey_registration_begin(uuid) to authenticated, service_role;
grant execute on function public.passkey_registration_finish(uuid, text, text, integer, bigint, text, text) to authenticated, service_role;
grant execute on function public.passkey_credential_remove(uuid) to authenticated, service_role;
grant execute on function public.passkey_decision_begin(uuid, public.proposal_decision) to authenticated, service_role;
grant execute on function public.proposal_decide_signed(uuid, text, text, bigint, text, text) to authenticated, service_role;
grant execute on function public.proposals_expire_due(uuid) to service_role;
grant execute on function public.passkey_verifier_key_set(text) to service_role;
grant execute on function public.table_security_report() to service_role;
