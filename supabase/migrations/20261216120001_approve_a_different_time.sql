-- Approving a different time. A supervisor or an admin can answer a
-- proposal to move an inspection by approving another open time in its
-- place, chosen from the times the assistant would offer for that
-- inspection. docs/approvals.md describes the flow.
--
-- Where each rule is enforced:
--
--   who may decide            proposal_decide_core, as for any decision:
--                             proposals.decide, never the filer, only a
--                             pending proposal before its deadline
--   which time is allowed     alternative_time_refusal: the inspection's own
--                             length and adjuster, a whole minute, at least
--                             2 hours ahead, within the firm's policy
--                             (policy_rules_for finds no rule), inside the
--                             firm's active guidance, no overlap with the
--                             adjuster's other visits, and fewer than the
--                             firm's adjuster_daily_visits booked that day.
--                             A time that breaks one is refused with VL014
--                             and the reason as the hint
--   the passkey               passkey_alternative_begin issues a single-use
--                             challenge bound to the proposal, the person,
--                             the firm, and the exact start and end. The
--                             Worker verifies the assertion and signs an
--                             attestation over the same values, and
--                             proposal_approve_alternative_signed checks it
--                             before anything changes. The time comes from
--                             the challenge row, never from the caller.
--   session sign-off          proposal_approve_alternative goes through the
--                             same core, which refuses it unless the
--                             service operator turned session sign-off on
--   the record                the proposal keeps the requested time and the
--                             approved time, adjuster, who decided, and
--                             which passkey signed, and both audit rows
--                             name the approved time
--
-- No earlier migration is edited. proposal_decide_core is restated in full
-- with two new arguments that default to null, so every existing caller
-- decides exactly as before.
--
-- Two approvals for the same adjuster and day, or an approval and a
-- guidance ruling, could each pass their checks before the other commits.
-- The core takes the guidance rulings' own advisory locks for the scopes
-- that apply to the inspection, then one for the adjuster and the
-- firm-local day, in that fixed order, before it checks the time. The
-- second transaction waits and then reads what the first committed.
--
-- Error codes added here:
--   VL014  the different time breaks a fixed limit. Hints: not_a_move,
--          different_length, not_whole_minute, same_time, too_soon,
--          outside_policy, guidance, slot_taken, daily_limit
--   P0001  the inspection's adjuster is no longer an active adjuster, with
--          the hint adjuster_inactive, the same code the requested time's
--          approval raises for its adjuster

-- ------------------------------------------------------------ the record

-- The time a supervisor approved in place of the requested one. Null on
-- every other decision. The adjuster is the inspection's own adjuster when
-- it was approved, copied from the appointment, whose own foreign key
-- holds it to the firm's memberships. It has no foreign key of its own: a
-- second key from proposals to memberships would make the app's
-- `memberships(display_name)` embed on proposals ambiguous.
alter table public.proposals
  add column approved_starts_at   timestamptz,
  add column approved_ends_at     timestamptz,
  add column approved_adjuster_id uuid,
  add constraint proposals_approved_alternative_shape check (
    (approved_starts_at is null) = (approved_ends_at is null)
    and (approved_starts_at is null) = (approved_adjuster_id is null)
    and (approved_starts_at is null
         or (status = 'approved' and change = 'move' and approved_ends_at > approved_starts_at))
  );

-- ------------------------------------------------------------ challenges

-- A challenge for a different time names the exact start and end it was
-- issued for. Its purpose is its own, so proposal_decide_signed, which
-- reads only purpose 'decide', can never spend it on the requested time.
alter table public.passkey_challenges
  add column alternative_starts_at timestamptz,
  add column alternative_ends_at   timestamptz;

alter table public.passkey_challenges drop constraint passkey_challenges_purpose_check;
alter table public.passkey_challenges add constraint passkey_challenges_purpose_check
  check (purpose in ('register', 'decide', 'decide_alternative'));

alter table public.passkey_challenges drop constraint passkey_challenges_shape;
alter table public.passkey_challenges add constraint passkey_challenges_shape check (
  (purpose in ('decide', 'decide_alternative')) = (proposal_id is not null and decision is not null)
  and (purpose = 'decide_alternative') = (alternative_starts_at is not null and alternative_ends_at is not null)
  and (purpose <> 'decide_alternative' or decision = 'approve')
);

-- ------------------------------------------------------------ helpers

-- An instant as JavaScript's Date.toISOString writes it, in UTC with
-- milliseconds. The challenge and the attestation carry times in this
-- form, so the Worker and the database build the same text. Internal.
create or replace function public.iso_instant(p_at timestamptz)
returns text
language sql stable set search_path = public, pg_temp as $$
  select to_char(p_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
$$;

-- The challenge a browser signs to approve a different time: base64url of
-- the SHA-256 of the purpose tag, the database's nonce, the person, the
-- firm, the proposal, the decision, and the start and end. The TypeScript
-- twin is deriveAlternativeChallenge in src/console/alternative-time.ts.
create or replace function public.passkey_alternative_challenge_for(
  p_nonce     text,
  p_user_id   uuid,
  p_firm_id   uuid,
  p_proposal  uuid,
  p_starts_at timestamptz,
  p_ends_at   timestamptz)
returns text
language sql stable set search_path = public, pg_temp as $$
  select public.base64url(extensions.digest(convert_to(
    concat_ws('|', 'visitline.passkey.decide_alternative.v1', p_nonce, p_user_id::text, p_firm_id::text,
              p_proposal::text, 'approve', public.iso_instant(p_starts_at), public.iso_instant(p_ends_at)),
    'UTF8'), 'sha256'))
$$;

-- Which fixed limit a different time for an appointment breaks, or null.
-- The limits are fixed here and no setting widens them:
--
--   adjuster_inactive  the inspection's adjuster is no longer an active
--                      adjuster in the firm
--   different_length   the time isn't the inspection's own length
--   not_whole_minute   the start has seconds
--   same_time          the start is the inspection's current start
--   too_soon           the start is less than 2 hours away, the same lead
--                      time the assistant keeps (src/agent/slots.ts)
--   outside_policy     policy_rules_for finds a rule for the time with the
--                      inspection's own adjuster
--   guidance           the time breaks the firm's active guidance
--   slot_taken         the adjuster has another active visit that overlaps
--   daily_limit        the adjuster already has the firm's
--                      adjuster_daily_visits booked that firm-local day,
--                      counting every visit that isn't cancelled
--
-- Internal.
create or replace function public.alternative_time_refusal(
  target      public.appointments,
  p_starts_at timestamptz,
  p_ends_at   timestamptz)
returns text
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  lead_time constant interval := interval '2 hours';
  daily     integer;
  zone      text;
  day_load  integer;
begin
  if not is_active_adjuster(target.firm_id, target.adjuster_id) then
    return 'adjuster_inactive';
  end if;
  if p_starts_at is null or p_ends_at is null or p_ends_at - p_starts_at <> target.ends_at - target.starts_at then
    return 'different_length';
  end if;
  if date_trunc('minute', p_starts_at) <> p_starts_at then
    return 'not_whole_minute';
  end if;
  if p_starts_at = target.starts_at then
    return 'same_time';
  end if;
  if p_starts_at < now() + lead_time then
    return 'too_soon';
  end if;
  if cardinality(policy_rules_for(target, false, p_starts_at, p_ends_at, target.adjuster_id)) > 0 then
    return 'outside_policy';
  end if;
  if guidance_refusal(target, p_starts_at, p_ends_at) is not null then
    return 'guidance';
  end if;
  if exists (
    select 1 from appointments
    where adjuster_id = target.adjuster_id and id <> target.id
      and status in ('scheduled', 'confirmed')
      and tstzrange(starts_at, ends_at) && tstzrange(p_starts_at, p_ends_at)
  ) then
    return 'slot_taken';
  end if;
  select adjuster_daily_visits into daily from firm_policies where firm_id = target.firm_id;
  select time_zone into zone from firms where id = target.firm_id;
  select count(*) into day_load from appointments
  where adjuster_id = target.adjuster_id and id <> target.id and status <> 'cancelled'
    and (starts_at at time zone zone)::date = (p_starts_at at time zone zone)::date;
  if daily is null or day_load >= daily then
    return 'daily_limit';
  end if;
  return null;
end $$;

-- Raises VL014 with the reason as the hint when a different time breaks a
-- fixed limit. An adjuster who is no longer active raises P0001, as the
-- requested time's approval does, with the hint adjuster_inactive. Internal.
create or replace function public.require_alternative_time(
  target      public.appointments,
  p_starts_at timestamptz,
  p_ends_at   timestamptz)
returns void
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  broken text;
begin
  broken := alternative_time_refusal(target, p_starts_at, p_ends_at);
  if broken = 'adjuster_inactive' then
    raise exception 'the inspection''s adjuster is no longer an active adjuster in this firm. Decline the proposal instead'
      using errcode = 'P0001', hint = 'adjuster_inactive';
  end if;
  if broken is not null then
    raise exception 'the different time breaks a fixed limit (%)', broken using errcode = 'VL014', hint = broken;
  end if;
end $$;

-- Takes the advisory locks that serialize a different time with anything
-- that could change its checks in between, in a fixed order: first the
-- locks supervision_rule takes when it publishes guidance, for the two
-- scopes that can apply to this appointment (contractor availability for
-- its kind, then minimum notice), then one for the adjuster and the
-- firm-local day of the time. Released at commit. Internal.
create or replace function public.lock_alternative_time(target public.appointments, p_starts_at timestamptz)
returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  zone text;
begin
  select time_zone into zone from firms where id = target.firm_id;
  perform pg_advisory_xact_lock(hashtextextended(
    'guidance:' || target.firm_id::text || ':contractor_availability:appointment_kind:' || target.kind::text, 0));
  perform pg_advisory_xact_lock(hashtextextended('guidance:' || target.firm_id::text || ':minimum_notice:firm', 0));
  perform pg_advisory_xact_lock(hashtextextended(
    'daily:' || target.adjuster_id::text || ':' || ((p_starts_at at time zone zone)::date)::text, 0));
end $$;

-- ------------------------------------------------------------ the decision core

drop function public.proposal_decide_core(uuid, public.proposal_decision, uuid, uuid, text, jsonb);

-- The one body every decision goes through, restated from
-- 20261214100001_reminder_visit_a2h_evidence_stuck_sends.sql with two new
-- arguments. With an alternative start and end, an approval moves the
-- inspection to that time with its own adjuster, after the same refusals
-- as any decision and the fixed limits above, and the proposal records the
-- approved time. Without them, it decides exactly as before. Internal.
create or replace function public.proposal_decide_core(
  p_proposal_id           uuid,
  p_decision              public.proposal_decision,
  p_credential            uuid,
  p_actor                 uuid,
  p_signoff               text,
  p_assertion             jsonb default null,
  p_alternative_starts_at timestamptz default null,
  p_alternative_ends_at   timestamptz default null)
returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  proposal    proposals%rowtype;
  target      appointments%rowtype;
  signer      passkey_credentials%rowtype;
  alternative boolean := p_alternative_starts_at is not null;
begin
  if p_signoff not in ('session', 'passkey', 'recorded')
     or (p_signoff = 'passkey') <> (p_credential is not null)
     or (p_signoff = 'passkey') <> (p_assertion is not null)
     or (p_alternative_starts_at is null) <> (p_alternative_ends_at is null)
     or (alternative and p_decision is distinct from 'approve')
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
  if alternative and proposal.change <> 'move' then
    raise exception 'a different time can only answer a request to move the inspection'
      using errcode = 'VL014', hint = 'not_a_move';
  end if;

  if p_decision = 'approve' then
    select * into target from appointments where id = proposal.appointment_id for update;
    if target.status not in ('scheduled', 'confirmed') then
      raise exception 'a % appointment cannot change', target.status;
    end if;
    if alternative then
      perform lock_alternative_time(target, p_alternative_starts_at);
      perform require_alternative_time(target, p_alternative_starts_at, p_alternative_ends_at);
      update appointments
      set starts_at = p_alternative_starts_at,
          ends_at = p_alternative_ends_at,
          updated_at = now()
      where id = target.id;
      insert into audit_log (firm_id, actor_id, action, entity_type, entity_id, detail)
      values (target.firm_id, p_actor, 'appointment.rescheduled', 'appointment', target.id,
              jsonb_build_object(
                'from', jsonb_build_object('starts_at', target.starts_at,
                                           'ends_at', target.ends_at,
                                           'adjuster_id', target.adjuster_id),
                'to', jsonb_build_object('starts_at', p_alternative_starts_at,
                                         'ends_at', p_alternative_ends_at,
                                         'adjuster_id', target.adjuster_id),
                'policy', 'approved_alternative', 'proposal_id', proposal.id));
    elsif proposal.change = 'move' then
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
      decided_credential_created_at = signer.created_at,
      decided_assertion = p_assertion,
      approved_starts_at = p_alternative_starts_at,
      approved_ends_at = p_alternative_ends_at,
      approved_adjuster_id = case when alternative then target.adjuster_id end
  where id = proposal.id;

  insert into audit_log (firm_id, actor_id, action, entity_type, entity_id, detail)
  values (proposal.firm_id, p_actor,
          case p_decision when 'approve' then 'proposal.approved' else 'proposal.declined' end,
          'proposal', proposal.id,
          jsonb_build_object('appointment_id', proposal.appointment_id, 'decision', p_decision,
                             'signoff', p_signoff, 'credential_id', p_credential)
          || case when alternative then jsonb_build_object('alternative', jsonb_build_object(
                    'starts_at', p_alternative_starts_at, 'ends_at', p_alternative_ends_at,
                    'adjuster_id', target.adjuster_id))
                  else '{}'::jsonb end);
end $$;

-- ------------------------------------------------------------ the open times

-- Which of the given starts a person deciding this proposal could approve
-- in place of the requested time. Each start gets the inspection's own
-- length, and the answer names the fixed limit it breaks, or null. The
-- console offers only the starts this answers null for, and the decision
-- checks again. Members who may decide proposals only. At most 24 starts.
create or replace function public.proposal_alternative_check(p_proposal_id uuid, p_starts_at timestamptz[])
returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  most_starts constant integer := 24;
  proposal proposals%rowtype;
  target   appointments%rowtype;
begin
  select * into proposal from proposals where id = p_proposal_id and is_firm_member(firm_id);
  if not found then
    raise exception 'proposal not found' using errcode = 'P0002';
  end if;
  perform require_permission(proposal.firm_id, 'proposals.decide');
  if proposal.change <> 'move' then
    raise exception 'a different time can only answer a request to move the inspection'
      using errcode = 'VL014', hint = 'not_a_move';
  end if;
  if coalesce(cardinality(p_starts_at), 0) > most_starts then
    raise exception 'check at most % times at once', most_starts using errcode = '22023';
  end if;
  select * into target from appointments where id = proposal.appointment_id;
  return coalesce((
    select jsonb_agg(jsonb_build_object(
             'starts_at', iso_instant(candidate),
             'ends_at', iso_instant(candidate + (target.ends_at - target.starts_at)),
             'refusal', alternative_time_refusal(target, candidate, candidate + (target.ends_at - target.starts_at)))
           order by ordinal)
    from unnest(coalesce(p_starts_at, array[]::timestamptz[])) with ordinality as given(candidate, ordinal)
  ), '[]'::jsonb);
end $$;

-- ------------------------------------------------------------ passkey sign-off

-- Starts a passkey approval of a different time. It refuses exactly as
-- passkey_decision_begin does (another firm's proposal, a role that can't
-- decide, the filer, a settled or overdue proposal, no passkey, too many
-- open sign-offs), and also a request that isn't a move or a time that
-- breaks a fixed limit. Otherwise it stores a single-use challenge bound to
-- the proposal, the person, the firm, and the exact start and end, valid
-- for 2 minutes.
create or replace function public.passkey_alternative_begin(p_proposal_id uuid, p_starts_at timestamptz)
returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  proposal proposals%rowtype;
  target   appointments%rowtype;
  issued   passkey_challenges%rowtype;
  allowed  jsonb;
  ends_at  timestamptz;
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
  if proposal.status <> 'pending' or proposal.expires_at <= now() then
    raise exception 'the proposal is already % or past its deadline', proposal.status using errcode = 'VL003';
  end if;
  if proposal.change <> 'move' then
    raise exception 'a different time can only answer a request to move the inspection'
      using errcode = 'VL014', hint = 'not_a_move';
  end if;
  select jsonb_agg(credential_id order by created_at) into allowed
  from passkey_credentials where user_id = auth.uid() and firm_id = proposal.firm_id and removed_at is null;
  if allowed is null then
    raise exception 'register a passkey before deciding proposals' using errcode = '42501', hint = 'passkey_missing';
  end if;
  select * into target from appointments where id = proposal.appointment_id;
  if target.status not in ('scheduled', 'confirmed') then
    raise exception 'a % appointment cannot change', target.status;
  end if;
  ends_at := p_starts_at + (target.ends_at - target.starts_at);
  perform require_alternative_time(target, p_starts_at, ends_at);

  -- The shared issuer applies the cap on open sign-offs. The row then
  -- becomes this purpose, with the time and the challenge bound to it.
  issued := passkey_challenge_issue('decide', proposal.firm_id, proposal.id, 'approve', interval '2 minutes');
  update passkey_challenges
  set purpose = 'decide_alternative',
      alternative_starts_at = p_starts_at,
      alternative_ends_at = ends_at,
      challenge = passkey_alternative_challenge_for(issued.nonce, issued.user_id, issued.firm_id,
                                                    issued.proposal_id, p_starts_at, ends_at)
  where id = issued.id
  returning * into issued;
  return jsonb_build_object(
    'challenge_id', issued.id, 'challenge', issued.challenge, 'nonce', issued.nonce,
    'firm_id', issued.firm_id, 'user_id', issued.user_id, 'proposal_id', issued.proposal_id,
    'decision', issued.decision, 'starts_at', iso_instant(issued.alternative_starts_at),
    'ends_at', iso_instant(issued.alternative_ends_at), 'expires_at', issued.expires_at,
    'credential_ids', allowed);
end $$;

-- Approves a different time with a passkey the Worker verified. The
-- attestation is the HMAC of
--   visitline.passkey.decide_alternative.v1|challenge id|challenge|user|firm|proposal|approve|start|end|credential id|sign count|assertion
-- under the verifier key, with the times as iso_instant writes them. The
-- start and end come from the challenge row, so a caller can't swap in
-- another time. The checks run in the same order as
-- proposal_decide_signed: the challenge row, the challenge value, the
-- passkey, the attestation, the assertion, and the counter.
create or replace function public.proposal_approve_alternative_signed(
  p_challenge_id  uuid,
  p_challenge     text,
  p_credential_id text,
  p_sign_count    bigint,
  p_assertion     text,
  p_attestation   text)
returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  issued     passkey_challenges%rowtype;
  credential passkey_credentials%rowtype;
  assertion  jsonb;
begin
  select * into issued from passkey_challenges
  where id = p_challenge_id and user_id = auth.uid() and purpose = 'decide_alternative'
  for update;
  if not found or issued.used_at is not null or issued.expires_at <= now() then
    raise exception 'the passkey challenge is missing, used, or expired. Start again' using errcode = 'VL005';
  end if;
  if p_challenge is distinct from issued.challenge then
    raise exception 'the signed challenge is not the one issued for this sign-off'
      using errcode = '42501', hint = 'assertion_invalid';
  end if;
  select * into credential from passkey_credentials
  where credential_id = p_credential_id and user_id = auth.uid() and firm_id = issued.firm_id and removed_at is null
  for update;
  if not found then
    raise exception 'that passkey is not registered to you in this firm' using errcode = '42501', hint = 'assertion_invalid';
  end if;
  if not passkey_attestation_valid(
       concat_ws('|', 'visitline.passkey.decide_alternative.v1', issued.id::text, issued.challenge, issued.user_id::text,
                 issued.firm_id::text, issued.proposal_id::text, issued.decision::text,
                 iso_instant(issued.alternative_starts_at), iso_instant(issued.alternative_ends_at),
                 p_credential_id, p_sign_count::text, coalesce(p_assertion, '')),
       p_attestation) then
    raise exception 'the attestation does not match: the Worker and the database may hold different verifier keys'
      using errcode = '42501', hint = 'attestation_mismatch';
  end if;
  begin
    assertion := p_assertion::jsonb;
  exception when others then
    assertion := null;
  end;
  if assertion is null or jsonb_typeof(assertion) <> 'object' or assertion ->> 'credentialId' is distinct from p_credential_id then
    raise exception 'the assertion is not a passkey assertion for that passkey' using errcode = '42501', hint = 'assertion_invalid';
  end if;
  if p_sign_count is null or p_sign_count < 0
     or ((credential.sign_count > 0 or p_sign_count > 0) and p_sign_count <= credential.sign_count) then
    raise exception 'the passkey signature counter did not move forward, which can mean a copied passkey'
      using errcode = 'VL006';
  end if;

  update passkey_challenges set used_at = now() where id = issued.id;
  update passkey_credentials set sign_count = p_sign_count, last_used_at = now() where id = credential.id;
  perform proposal_decide_core(issued.proposal_id, 'approve', credential.id, auth.uid(), 'passkey', assertion,
                               issued.alternative_starts_at, issued.alternative_ends_at);
end $$;

-- ------------------------------------------------------------ session sign-off

-- Approves a different time on the signed-in session alone. The core
-- refuses it with the hint passkey_required unless the service operator
-- turned session sign-off on for the firm, as it refuses proposal_decide.
create or replace function public.proposal_approve_alternative(p_proposal_id uuid, p_starts_at timestamptz)
returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  length_of interval;
begin
  select a.ends_at - a.starts_at into length_of
  from proposals p join appointments a on a.id = p.appointment_id
  where p.id = p_proposal_id and is_firm_member(p.firm_id);
  if not found then
    raise exception 'proposal not found' using errcode = 'P0002';
  end if;
  if p_starts_at is null then
    raise exception 'a start time is required' using errcode = 'VL014', hint = 'different_length';
  end if;
  perform proposal_decide_core(p_proposal_id, 'approve', null, auth.uid(), 'session', null,
                               p_starts_at, p_starts_at + length_of);
end $$;

-- ------------------------------------------------------------ grants

revoke execute on function public.iso_instant(timestamptz) from public, anon, authenticated;
revoke execute on function public.passkey_alternative_challenge_for(text, uuid, uuid, uuid, timestamptz, timestamptz)
  from public, anon, authenticated;
revoke execute on function public.alternative_time_refusal(public.appointments, timestamptz, timestamptz)
  from public, anon, authenticated;
revoke execute on function public.require_alternative_time(public.appointments, timestamptz, timestamptz)
  from public, anon, authenticated;
revoke execute on function public.lock_alternative_time(public.appointments, timestamptz) from public, anon, authenticated;
revoke execute on function public.proposal_decide_core(uuid, public.proposal_decision, uuid, uuid, text, jsonb, timestamptz, timestamptz)
  from public, anon, authenticated;
revoke execute on function public.proposal_alternative_check(uuid, timestamptz[]) from public, anon;
revoke execute on function public.passkey_alternative_begin(uuid, timestamptz) from public, anon;
revoke execute on function public.proposal_approve_alternative_signed(uuid, text, text, bigint, text, text) from public, anon;
revoke execute on function public.proposal_approve_alternative(uuid, timestamptz) from public, anon;

grant execute on function public.proposal_alternative_check(uuid, timestamptz[]) to authenticated, service_role;
grant execute on function public.passkey_alternative_begin(uuid, timestamptz) to authenticated, service_role;
grant execute on function public.proposal_approve_alternative_signed(uuid, text, text, bigint, text, text) to authenticated, service_role;
grant execute on function public.proposal_approve_alternative(uuid, timestamptz) to authenticated, service_role;
