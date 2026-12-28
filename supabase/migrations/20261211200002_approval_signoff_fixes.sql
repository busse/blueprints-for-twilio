-- Fixes to passkey sign-off after its security review.
--
-- 1. The seed records its historical decisions through a service-role
--    function, proposal_decide_recorded, so it never turns the firm's
--    session sign-off switch on.
-- 2. Passkeys can be removed by their owner or by an admin of the firm,
--    with an audit row, and a removed passkey can never decide.
-- 3. Approval texts gain a `sending` state, so a run claims a text before
--    sending it, and their detail holds a reason code only.
-- 4. The attestation is compared as fixed-length digests, a mismatch has
--    its own hint (attestation_mismatch) so an operator can tell a key
--    mismatch from a passkey that isn't the caller's, the API roles lose
--    SELECT on the three private tables, and a person can hold at most 5
--    open challenges.
-- 5. A proposal keeps the inspection's time when it was filed, and the
--    name and registration time of the passkey that signed it, so the
--    console reads correctly after a decision.
--
-- Error code added here:
--   VL007  too many passkey sign-offs started and not finished

-- ------------------------------------------------------------ audit actions

alter table public.audit_log drop constraint audit_log_action_check;
alter table public.audit_log add constraint audit_log_action_check check (action in (
  'policyholder.created', 'claim.created', 'appointment.booked', 'appointment.rescheduled',
  'appointment.confirmed', 'appointment.completed', 'appointment.cancelled', 'proposal.created',
  'proposal.approved', 'proposal.declined', 'proposal.expired', 'receipt.written', 'policy.updated',
  'handoff.recorded', 'handoff.claimed', 'handoff.closed', 'conversation_state.saved',
  'inbound_event.claimed', 'inbound_event.completed', 'channel_conversation.recorded',
  'intelligence_event.recorded', 'passkey.registered', 'approval_texts.updated', 'passkey.removed'
));

-- ------------------------------------------------------------ proposals

alter table public.proposals drop constraint proposals_decided_with_check;
alter table public.proposals add constraint proposals_decided_with_check
  check (decided_with in ('session', 'passkey', 'recorded'));

alter table public.proposals
  add column original_starts_at timestamptz,
  add column original_ends_at timestamptz,
  add column original_adjuster_id uuid,
  add column decided_credential_label text,
  add column decided_credential_created_at timestamptz;

-- Keeps the inspection's time and adjuster as they were when the
-- proposal was filed. Internal, run by the trigger below.
create or replace function public.proposal_record_original()
returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  select starts_at, ends_at, adjuster_id
  into new.original_starts_at, new.original_ends_at, new.original_adjuster_id
  from appointments where id = new.appointment_id;
  return new;
end $$;

create trigger proposals_record_original
  before insert on public.proposals
  for each row execute function public.proposal_record_original();

-- ------------------------------------------------------------ passkeys

alter table public.passkey_credentials
  add column removed_at timestamptz,
  add column removed_by uuid references auth.users (id);

-- Admins read every passkey in their firm, so they can remove one.
create policy passkey_credentials_read_admin on public.passkey_credentials
  for select using (has_firm_role(firm_id, array['admin']::public.member_role[]));

-- ------------------------------------------------------------ approval texts

alter table public.approval_texts drop constraint approval_texts_status_check;
alter table public.approval_texts add constraint approval_texts_status_check
  check (status in ('prepared', 'sending', 'sent', 'failed', 'skipped'));
alter table public.approval_texts drop constraint approval_texts_detail_check;
alter table public.approval_texts add constraint approval_texts_detail_check
  check (detail is null or detail ~ '^[a-z_]{1,40}$');

-- ------------------------------------------------------------ private tables

revoke select on table public.passkey_verifier, public.passkey_challenges, public.approval_texts from anon, authenticated;

-- ------------------------------------------------------------ helpers

-- Whether a user holds a permission in a firm through an active
-- membership. Internal.
create or replace function public.member_holds_permission(target_firm uuid, member uuid, wanted text)
returns boolean
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  return exists (
    select 1
    from memberships m
    join role_permissions p on p.role = m.role
    where m.firm_id = target_firm and m.user_id = member and m.active and p.permission = wanted
  );
end $$;

-- The attestation check, comparing SHA-256 digests of the expected and
-- presented values, so the comparison takes the same time whatever the
-- input. Raises 55000 when no key is set.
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

-- A fresh single-use challenge for the caller. The caller's expired
-- challenges are removed first, and a caller with 5 open ones is refused
-- with VL007.
create or replace function public.passkey_challenge_issue(
  p_purpose  text,
  p_firm_id  uuid,
  p_proposal uuid,
  p_decision public.proposal_decision,
  p_lifetime interval)
returns passkey_challenges
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  open_limit constant integer := 5;
  issued passkey_challenges%rowtype;
  fresh  text := public.base64url(extensions.gen_random_bytes(32));
begin
  delete from passkey_challenges where user_id = auth.uid() and (expires_at <= now() or used_at is not null);
  if (select count(*) from passkey_challenges where user_id = auth.uid()) >= open_limit then
    raise exception 'too many passkey sign-offs were started and not finished. Wait two minutes and start again'
      using errcode = 'VL007';
  end if;
  insert into passkey_challenges (firm_id, user_id, purpose, proposal_id, decision, nonce, challenge, expires_at)
  values (p_firm_id, auth.uid(), p_purpose, p_proposal, p_decision, fresh,
          passkey_challenge_for(p_purpose, fresh, auth.uid(), p_firm_id, p_proposal, p_decision),
          now() + p_lifetime)
  returning * into issued;
  return issued;
end $$;

-- ------------------------------------------------------------ the decision core

drop function public.proposal_decide_core(uuid, public.proposal_decision, uuid);

-- The one body every decision goes through. `actor` is who decides, and
-- `signoff` is how: 'session' and 'passkey' are the caller's own session,
-- and 'recorded' is the seed's history through proposal_decide_recorded.
-- The session check refuses 'session' unless the firm allows it, and it
-- comes after every other refusal, so a refusal for the role, the filer,
-- or a closed proposal reads as before. Internal.
create or replace function public.proposal_decide_core(
  p_proposal_id uuid,
  p_decision    public.proposal_decision,
  p_credential  uuid,
  p_actor       uuid,
  p_signoff     text)
returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  proposal proposals%rowtype;
  target   appointments%rowtype;
  signer   passkey_credentials%rowtype;
begin
  if p_signoff not in ('session', 'passkey', 'recorded')
     or (p_signoff = 'passkey') <> (p_credential is not null)
     or p_actor is null then
    raise exception 'an internal decision call was malformed';
  end if;
  select * into proposal from proposals
  where id = p_proposal_id
    and (p_signoff = 'recorded' or is_firm_member(firm_id))
  for update;
  if not found then
    raise exception 'proposal not found' using errcode = 'P0002';
  end if;
  if not member_holds_permission(proposal.firm_id, p_actor, 'proposals.decide') then
    raise exception 'requires permission proposals.decide in this firm' using errcode = '42501';
  end if;
  if proposal.created_by = p_actor then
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
  if p_signoff = 'session' and not coalesce(
       (select session_signoff_allowed from approval_settings where firm_id = proposal.firm_id), false) then
    raise exception 'this firm decides proposals with a passkey. Use the passkey sign-off on the Approvals page'
      using errcode = '42501', hint = 'passkey_required';
  end if;
  if p_credential is not null then
    select * into signer from passkey_credentials
    where id = p_credential and firm_id = proposal.firm_id and user_id = p_actor and removed_at is null;
    if not found then
      raise exception 'that passkey is not registered to you in this firm' using errcode = '42501', hint = 'assertion_invalid';
    end if;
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
      values (target.firm_id, p_actor, 'appointment.rescheduled', 'appointment', target.id,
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
      values (target.firm_id, p_actor, 'appointment.cancelled', 'appointment', target.id,
              jsonb_build_object('from', target.status, 'to', 'cancelled',
                                 'proposal_id', proposal.id));
    end if;
  end if;

  update proposals
  set status = case p_decision when 'approve' then 'approved'::public.proposal_status
                               else 'declined'::public.proposal_status end,
      decided_by = p_actor,
      decided_at = now(),
      decided_with = p_signoff,
      decided_credential_id = p_credential,
      decided_credential_label = signer.label,
      decided_credential_created_at = signer.created_at
  where id = proposal.id;

  insert into audit_log (firm_id, actor_id, action, entity_type, entity_id, detail)
  values (proposal.firm_id, p_actor,
          case p_decision when 'approve' then 'proposal.approved' else 'proposal.declined' end,
          'proposal', proposal.id,
          jsonb_build_object('appointment_id', proposal.appointment_id, 'decision', p_decision,
                             'signoff', p_signoff, 'credential_id', p_credential));
end $$;

create or replace function public.proposal_decide(
  p_proposal_id uuid,
  p_decision    public.proposal_decision)
returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if auth.uid() is null then
    raise exception 'authentication required' using errcode = '42501';
  end if;
  perform proposal_decide_core(p_proposal_id, p_decision, null, auth.uid(), 'session');
end $$;

-- Records a historical decision for the seed, as the named person, with
-- the same checks and audit rows as a live decision except the sign-off
-- switch. Service role only, so no signed-in person can call it.
create or replace function public.proposal_decide_recorded(
  p_proposal_id uuid,
  p_decision    public.proposal_decision,
  p_decided_by  uuid)
returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform proposal_decide_core(p_proposal_id, p_decision, null, p_decided_by, 'recorded');
end $$;

-- ------------------------------------------------------------ passkey decisions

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
  from passkey_credentials where user_id = auth.uid() and firm_id = proposal.firm_id and removed_at is null;
  if allowed is null then
    raise exception 'register a passkey before deciding proposals' using errcode = '42501', hint = 'passkey_missing';
  end if;
  issued := passkey_challenge_issue('decide', proposal.firm_id, proposal.id, p_decision, interval '2 minutes');
  return jsonb_build_object(
    'challenge_id', issued.id, 'challenge', issued.challenge, 'nonce', issued.nonce,
    'firm_id', issued.firm_id, 'user_id', issued.user_id, 'proposal_id', issued.proposal_id,
    'decision', issued.decision, 'expires_at', issued.expires_at, 'credential_ids', allowed);
end $$;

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
  where credential_id = p_credential_id and user_id = auth.uid() and firm_id = issued.firm_id and removed_at is null
  for update;
  if not found then
    raise exception 'that passkey is not registered to you in this firm' using errcode = '42501', hint = 'assertion_invalid';
  end if;
  if not passkey_attestation_valid(
       concat_ws('|', 'visitline.passkey.decide.v1', issued.id::text, issued.challenge, issued.user_id::text, issued.firm_id::text,
                 issued.proposal_id::text, issued.decision::text, p_credential_id, p_sign_count::text),
       p_attestation) then
    raise exception 'the attestation does not match: the Worker and the database may hold different verifier keys'
      using errcode = '42501', hint = 'attestation_mismatch';
  end if;
  if p_sign_count is null or p_sign_count < 0
     or ((credential.sign_count > 0 or p_sign_count > 0) and p_sign_count <= credential.sign_count) then
    raise exception 'the passkey signature counter did not move forward, which can mean a copied passkey'
      using errcode = 'VL006';
  end if;

  update passkey_challenges set used_at = now() where id = issued.id;
  update passkey_credentials set sign_count = p_sign_count, last_used_at = now() where id = credential.id;
  perform proposal_decide_core(issued.proposal_id, issued.decision, credential.id, auth.uid(), 'passkey');
end $$;

-- ------------------------------------------------------------ registration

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
                                where user_id = auth.uid() and firm_id = p_firm_id and removed_at is null), '[]'::jsonb));
end $$;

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
    raise exception 'the attestation does not match: the Worker and the database may hold different verifier keys'
      using errcode = '42501', hint = 'attestation_mismatch';
  end if;
  if (select count(*) from passkey_credentials
      where user_id = auth.uid() and firm_id = issued.firm_id and removed_at is null) >= credential_limit then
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

-- ------------------------------------------------------------ removal

-- Removes a passkey. Its owner can remove it, and so can an admin of its
-- firm. Anyone else in the firm is refused with 42501, and a passkey in
-- another firm reads as missing. The row stays, marked removed, so the
-- decisions it signed still name it, and a removed passkey never decides.
create or replace function public.passkey_credential_remove(p_credential uuid)
returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  credential passkey_credentials%rowtype;
begin
  if auth.uid() is null then
    raise exception 'authentication required' using errcode = '42501';
  end if;
  select * into credential from passkey_credentials
  where id = p_credential and is_firm_member(firm_id)
  for update;
  if not found then
    raise exception 'passkey not found' using errcode = 'P0002';
  end if;
  if credential.user_id <> auth.uid()
     and not has_firm_role(credential.firm_id, array['admin']::public.member_role[]) then
    raise exception 'only the passkey''s owner or an admin of the firm can remove it' using errcode = '42501';
  end if;
  if credential.removed_at is not null then
    raise exception 'the passkey is already removed' using errcode = 'VL003';
  end if;
  update passkey_credentials set removed_at = now(), removed_by = auth.uid() where id = credential.id;
  insert into audit_log (firm_id, actor_id, action, entity_type, entity_id, detail)
  values (credential.firm_id, auth.uid(), 'passkey.removed', 'passkey_credential', credential.id,
          jsonb_build_object('credential_id', credential.credential_id, 'owner_id', credential.user_id));
end $$;

-- ------------------------------------------------------------ grants

revoke execute on function public.proposal_record_original() from public, anon, authenticated;
revoke execute on function public.member_holds_permission(uuid, uuid, text) from public, anon, authenticated;
revoke execute on function public.passkey_attestation_valid(text, text) from public, anon, authenticated;
revoke execute on function public.passkey_challenge_issue(text, uuid, uuid, public.proposal_decision, interval)
  from public, anon, authenticated;
revoke execute on function public.proposal_decide_core(uuid, public.proposal_decision, uuid, uuid, text)
  from public, anon, authenticated;
revoke execute on function public.proposal_decide_recorded(uuid, public.proposal_decision, uuid) from public, anon, authenticated;
revoke execute on function public.passkey_credential_remove(uuid) from public, anon;

grant execute on function public.proposal_decide_recorded(uuid, public.proposal_decision, uuid) to service_role;
grant execute on function public.passkey_credential_remove(uuid) to authenticated, service_role;
