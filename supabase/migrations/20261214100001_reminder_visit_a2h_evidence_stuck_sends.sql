-- Fixes found while cutting the outbound reminders, human approval, and
-- supervision loop blueprints from this app. Each blueprint already had the
-- better version, and this migration brings the app in line. It's additive:
-- no earlier migration is edited, and every function body that changes is
-- restated here in full.
--
-- 1. A reminder call reads its visit through reminder_visit, which answers
--    only after that call recorded the outcome "answered" (the policyholder
--    confirmed who they are) in the last 15 minutes. Before that, and for
--    any other call, it refuses with VL009. docs/reminders.md.
-- 2. A passkey decision stores the verified WebAuthn assertion on the
--    proposal, and the attestation now covers its exact text. Each proposal
--    keeps the message id of its A2H AUTHORIZE request, and each approval
--    text the message id of its own. New proposal ids and every A2H message
--    id are UUIDv7. proposal_a2h_record returns what a decided proposal's
--    A2H messages are built from, to admins and supervisors only.
--    docs/approvals.md.
-- 3. proposal_decide_signed takes the challenge value the Worker derived
--    and refuses one that isn't the challenge row's own with the hint
--    assertion_invalid, before it checks the attestation. A tampered form
--    no longer reads as a key mismatch.
-- 4. A reminder or an approval text left in `sending` longer than 10
--    minutes, after a Worker stopped partway, is swept by
--    sends_sweep_stuck on the existing cron. One whose send was never
--    started goes back to waiting. One whose send may have started is
--    closed as failed with the reason send_unconfirmed, so nothing is sent
--    twice.
-- 5. Admins set the visits per adjuster per day (1 to 12) through
--    firm_daily_visits_update, with an audit row.
--
-- A correction to an earlier note: the header of
-- 20261212100001_supervision_loop.sql names src/supervision/flag-rules.ts.
-- That file doesn't exist. The fixed rules are in src/supervision/flags.ts.
--
-- Error codes used here:
--   P0002  the row is missing or belongs to another firm
--   42501  the caller may not do this. Hints: assertion_invalid,
--          attestation_mismatch
--   22023  a value is out of its fixed range
--   VL009  the reminder call hasn't confirmed who it reached

-- ------------------------------------------------------------ audit actions

alter table public.audit_log drop constraint audit_log_action_check;
alter table public.audit_log add constraint audit_log_action_check check (action in (
  'policyholder.created', 'claim.created', 'appointment.booked', 'appointment.rescheduled',
  'appointment.confirmed', 'appointment.completed', 'appointment.cancelled', 'proposal.created',
  'proposal.approved', 'proposal.declined', 'proposal.expired', 'receipt.written', 'policy.updated',
  'handoff.recorded', 'handoff.claimed', 'handoff.closed', 'conversation_state.saved',
  'inbound_event.claimed', 'inbound_event.completed', 'channel_conversation.recorded',
  'intelligence_event.recorded', 'passkey.registered', 'approval_texts.updated', 'passkey.removed',
  'supervision_flag.recorded', 'supervision_flag.raised', 'supervision_ruling.recorded',
  'guidance.published', 'guidance.withdrawn',
  'contact_consent.recorded', 'contact_consent.opted_out', 'reminder.cancelled', 'reminder.call_recorded',
  'receipt.direction_recorded',
  'office.saved', 'territory.saved', 'territory.coverage_set', 'membership.updated',
  'policy.reminders_updated',
  'storm_batch.started', 'storm_batch.stopped', 'storm_batch.completed',
  'policy.daily_visits_updated'
));

-- ------------------------------------------------------------ UUIDv7

-- A UUIDv7: 48 bits of Unix time in milliseconds, then random bits. A2H
-- asks for UUIDv7 interaction and message ids, and Postgres 17 has no
-- generator, so this builds one from gen_random_uuid() (version 4) by
-- overwriting the time bits and turning version 4 into 7 (bits 52 and 53
-- of the 16 bytes). The TypeScript twin is uuidV7 in src/approvals/types.ts.
create or replace function public.uuid_v7()
returns uuid
language sql volatile set search_path = public, pg_temp as $$
  select encode(
    set_bit(set_bit(
      overlay(uuid_send(gen_random_uuid())
              placing substring(int8send(floor(extract(epoch from clock_timestamp()) * 1000)::bigint) from 3)
              from 1 for 6),
      52, 1), 53, 1),
    'hex')::uuid
$$;

-- ------------------------------------------------------------ 1. the reminder call's visit

-- The visit a reminder call is about, for that call only, and only once
-- the call recorded that the policyholder confirmed who they are: the
-- reminder's attempt on this CallSid ended 'answered' in the last 15
-- minutes. Before that, or for another call, it refuses with VL009, so the
-- call's code can't read the visit early even if it were wrong. Returns
-- null when the visit is no longer upcoming. The agent.
create or replace function public.reminder_visit(p_reminder_id uuid, p_call_sid text)
returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  confirmed_window constant interval := interval '15 minutes';
  target reminders%rowtype;
begin
  select * into target from reminders where id = p_reminder_id and is_firm_member(firm_id);
  if not found then
    raise exception 'reminder not found' using errcode = 'P0002';
  end if;
  perform require_permission(target.firm_id, 'reminders.record');
  if p_call_sid is null or p_call_sid !~ '^CA[0-9a-f]{32}$' or not exists (
       select 1 from reminder_attempts
       where reminder_id = target.id and call_sid = p_call_sid and outcome = 'answered'
         and finished_at > now() - confirmed_window) then
    raise exception 'the policyholder has not confirmed who they are on this call' using errcode = 'VL009';
  end if;
  return (
    select jsonb_build_object('appointment_id', a.id, 'starts_at', a.starts_at, 'ends_at', a.ends_at,
                              'adjuster_name', m.display_name, 'time_zone', f.time_zone)
    from appointments a
    join memberships m on m.id = a.adjuster_id
    join firms f on f.id = a.firm_id
    where a.id = target.appointment_id and a.status in ('scheduled', 'confirmed') and a.starts_at > now());
end $$;

-- ------------------------------------------------------------ 2. A2H evidence

alter table public.proposals alter column id set default public.uuid_v7();

-- The message id of the proposal's AUTHORIZE request, as the console's
-- sign-off page shows it, so a RESPONSE can name the request it answers.
-- The verified assertion that signed a passkey decision, as the exact JSON
-- the attestation covered.
alter table public.proposals
  add column a2h_request_message_id uuid not null default public.uuid_v7(),
  add column decided_assertion jsonb check (
    decided_assertion is null
    or (jsonb_typeof(decided_assertion) = 'object' and length(decided_assertion::text) <= 12000)
  );

-- A passkey decision carries its assertion. NOT VALID, so a database that
-- holds passkey decisions from before this migration keeps them, and
-- every new or changed row is checked.
alter table public.proposals add constraint proposals_passkey_assertion
  check (decided_with is distinct from 'passkey' or decided_assertion is not null) not valid;

-- Each approval text is its own AUTHORIZE message, so each has its own id.
alter table public.approval_texts
  add column a2h_message_id uuid not null default public.uuid_v7();

-- The decision core, restated from 20261211200002_approval_signoff_fixes.sql
-- with one change: a passkey decision stores its assertion in the same
-- update that decides, so the CHECK above holds at every statement.
-- Internal.
drop function public.proposal_decide_core(uuid, public.proposal_decision, uuid, uuid, text);

create or replace function public.proposal_decide_core(
  p_proposal_id uuid,
  p_decision    public.proposal_decision,
  p_credential  uuid,
  p_actor       uuid,
  p_signoff     text,
  p_assertion   jsonb default null)
returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  proposal proposals%rowtype;
  target   appointments%rowtype;
  signer   passkey_credentials%rowtype;
begin
  if p_signoff not in ('session', 'passkey', 'recorded')
     or (p_signoff = 'passkey') <> (p_credential is not null)
     or (p_signoff = 'passkey') <> (p_assertion is not null)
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
      decided_credential_created_at = signer.created_at,
      decided_assertion = p_assertion
  where id = proposal.id;

  insert into audit_log (firm_id, actor_id, action, entity_type, entity_id, detail)
  values (proposal.firm_id, p_actor,
          case p_decision when 'approve' then 'proposal.approved' else 'proposal.declined' end,
          'proposal', proposal.id,
          jsonb_build_object('appointment_id', proposal.appointment_id, 'decision', p_decision,
                             'signoff', p_signoff, 'credential_id', p_credential));
end $$;

-- ------------------------------------------------------------ 3. the signed decision

-- The four-argument version neither checked the challenge value nor stored
-- the assertion. It goes, so no caller can decide without both.
drop function public.proposal_decide_signed(uuid, text, bigint, text);

-- Decides with a passkey the Worker verified. The attestation is the HMAC of
--   visitline.passkey.decide.v2|challenge id|challenge|user|firm|proposal|decision|credential id|sign count|assertion
-- where the assertion is the exact JSON text of the WebAuthn assertion the
-- Worker verified. It's stored on the proposal as the A2H RESPONSE's
-- evidence, so anyone with the passkey's public key can check it later.
--
-- The order matters for what an operator reads in the logs. The challenge
-- value the Worker derived is compared with the row's before the
-- attestation, so a form that mixed one sign-off's challenge id with
-- another's nonce is refused as assertion_invalid. Only an attestation
-- that fails over the right challenge is attestation_mismatch, which the
-- Worker logs as a key mismatch.
create or replace function public.proposal_decide_signed(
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
  where id = p_challenge_id and user_id = auth.uid() and purpose = 'decide'
  for update;
  if not found or issued.used_at is not null or issued.expires_at <= now() then
    raise exception 'the passkey challenge is missing, used, or expired. Start again' using errcode = 'VL005';
  end if;
  -- A challenge value that isn't this row's is a form that was tampered
  -- with or mixed up, never a key problem, so it isn't reported as one.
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
       concat_ws('|', 'visitline.passkey.decide.v2', issued.id::text, issued.challenge, issued.user_id::text, issued.firm_id::text,
                 issued.proposal_id::text, issued.decision::text, p_credential_id, p_sign_count::text, coalesce(p_assertion, '')),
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
  perform proposal_decide_core(issued.proposal_id, issued.decision, credential.id, auth.uid(), 'passkey', assertion);
end $$;

-- What a proposal's A2H messages are built from: the proposal, its firm's
-- name and time zone, the request's message id, and for a passkey
-- decision the stored assertion and the passkey's public key, so a reader
-- can check the signature again. Admins and supervisors of the proposal's
-- firm only. Anyone else in the firm is refused with 42501, and a proposal
-- in another firm reads as missing.
create or replace function public.proposal_a2h_record(p_proposal_id uuid)
returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  proposal proposals%rowtype;
begin
  select * into proposal from proposals where id = p_proposal_id and is_firm_member(firm_id);
  if not found then
    raise exception 'proposal not found' using errcode = 'P0002';
  end if;
  if not has_firm_role(proposal.firm_id, array['admin', 'supervisor']::public.member_role[]) then
    raise exception 'only admins and supervisors read a proposal''s A2H messages' using errcode = '42501';
  end if;
  return (
    select jsonb_build_object(
      'id', proposal.id, 'firm_id', proposal.firm_id, 'firm_name', f.name, 'time_zone', f.time_zone,
      'change', proposal.change, 'requested_starts_at', proposal.requested_starts_at,
      'rules', to_jsonb(proposal.rules), 'evidence', proposal.evidence,
      'recommendation', proposal.recommendation, 'status', proposal.status,
      'expires_at', proposal.expires_at, 'default_outcome', proposal.default_outcome,
      'created_at', proposal.created_at, 'decided_at', proposal.decided_at,
      'decided_by', proposal.decided_by, 'decided_with', proposal.decided_with,
      'a2h_request_message_id', proposal.a2h_request_message_id,
      'decided_assertion', proposal.decided_assertion,
      'credential', (select jsonb_build_object('credential_id', c.credential_id, 'public_key', c.public_key,
                                               'algorithm', c.algorithm)
                     from passkey_credentials c where c.id = proposal.decided_credential_id))
    from firms f where f.id = proposal.firm_id);
end $$;

-- ------------------------------------------------------------ 4. stuck sends

-- When a run started the send itself: set right before the job hands the
-- reminder to its port, or the text to its sender. Null means nothing
-- could have gone out.
alter table public.reminder_attempts add column placing_at timestamptz;
alter table public.approval_texts
  add column claimed_at      timestamptz,
  add column send_started_at timestamptz;

-- A reminder closed by the sweep because its send may have gone out.
alter table public.reminders drop constraint reminders_status_check;
alter table public.reminders add constraint reminders_status_check check (
  status in ('pending', 'sending', 'calling', 'completed', 'skipped', 'exhausted', 'cancelled', 'failed')
);

-- The job is about to hand this attempt to its port. Service role only.
create or replace function public.reminder_attempt_placing(p_attempt_id uuid)
returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  update reminder_attempts set placing_at = now()
  where id = p_attempt_id and outcome is null and placing_at is null;
  if not found then
    raise exception 'reminder attempt not found, already finished, or already placing' using errcode = 'P0002';
  end if;
end $$;

-- Sweeps reminders and approval texts a run took and never finished, for
-- example because the Worker stopped between taking one and recording how
-- it went. Only rows in `sending` for longer than the fixed 10 minutes are
-- touched, and each is locked, skipping rows another run holds.
--
--   never started   back to waiting, due now, with the reason
--                   run_interrupted. A reminder's unstarted attempt is
--                   removed and its count given back.
--   may have gone   closed as failed with the reason send_unconfirmed,
--                   and never retried, so nothing is sent twice. A
--                   reminder's attempt is finished as failed.
--
-- Returns the four counts. Service role only, run by the cron.
create or replace function public.sends_sweep_stuck()
returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  stuck_after constant interval := interval '10 minutes';
  candidate   reminders%rowtype;
  attempt_row reminder_attempts%rowtype;
  has_attempt boolean;
  requeued    integer := 0;
  closed      integer := 0;
  texts_requeued integer;
  texts_closed   integer;
begin
  for candidate in
    select * from reminders where status = 'sending' and updated_at < now() - stuck_after
    for update skip locked
  loop
    select * into attempt_row from reminder_attempts
    where reminder_id = candidate.id and outcome is null
    order by attempt desc limit 1
    for update;
    has_attempt := found;
    if not has_attempt or attempt_row.placing_at is null then
      if has_attempt then
        delete from reminder_attempts where id = attempt_row.id;
      end if;
      update reminders
      set status = 'pending', reason = 'run_interrupted', due_at = now(), updated_at = now(),
          attempts = greatest(attempts - (case when has_attempt then 1 else 0 end), 0)
      where id = candidate.id;
      requeued := requeued + 1;
    else
      update reminder_attempts set outcome = 'failed', detail = 'send_unconfirmed', finished_at = now()
      where id = attempt_row.id;
      update reminders set status = 'failed', reason = 'send_unconfirmed', updated_at = now()
      where id = candidate.id;
      closed := closed + 1;
    end if;
  end loop;

  with stuck as (
    select id from approval_texts
    where status = 'sending' and send_started_at is null and coalesce(claimed_at, created_at) < now() - stuck_after
    for update skip locked
  )
  update approval_texts t set status = 'prepared', claimed_at = null
  from stuck where t.id = stuck.id;
  get diagnostics texts_requeued = row_count;

  with stuck as (
    select id from approval_texts
    where status = 'sending' and send_started_at is not null and coalesce(claimed_at, created_at) < now() - stuck_after
    for update skip locked
  )
  update approval_texts t set status = 'failed', detail = 'send_unconfirmed'
  from stuck where t.id = stuck.id;
  get diagnostics texts_closed = row_count;

  return jsonb_build_object('reminders_requeued', requeued, 'reminders_closed', closed,
                            'texts_requeued', texts_requeued, 'texts_closed', texts_closed);
end $$;

-- ------------------------------------------------------------ 5. visits per adjuster per day

-- Sets how many visits one adjuster takes in a day, which storm
-- rescheduling keeps to. Admins only (firm.administer). The range, 1 to
-- 12, is fixed here and in the column's CHECK, and no setting widens it.
create or replace function public.firm_daily_visits_update(p_firm_id uuid, p_visits integer)
returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  lowest  constant integer := 1;
  highest constant integer := 12;
  before_row firm_policies%rowtype;
begin
  perform require_permission(p_firm_id, 'firm.administer');
  if p_visits is null or p_visits < lowest or p_visits > highest then
    raise exception 'choose from % to % visits per adjuster per day', lowest, highest
      using errcode = '22023', hint = 'daily_visits_range';
  end if;
  select * into before_row from firm_policies where firm_id = p_firm_id for update;
  if not found then
    raise exception 'policy not found' using errcode = 'P0002';
  end if;
  update firm_policies set adjuster_daily_visits = p_visits, updated_at = now() where firm_id = p_firm_id;
  insert into audit_log (firm_id, actor_id, action, entity_type, entity_id, detail)
  values (p_firm_id, auth.uid(), 'policy.daily_visits_updated', 'firm_policy', p_firm_id,
          jsonb_build_object('before', before_row.adjuster_daily_visits, 'after', p_visits));
end $$;

-- ------------------------------------------------------------ grants

revoke execute on function public.uuid_v7() from public, anon;
revoke execute on function public.reminder_visit(uuid, text) from public, anon;
revoke execute on function public.proposal_decide_core(uuid, public.proposal_decision, uuid, uuid, text, jsonb)
  from public, anon, authenticated;
revoke execute on function public.proposal_decide_signed(uuid, text, text, bigint, text, text) from public, anon;
revoke execute on function public.proposal_a2h_record(uuid) from public, anon;
revoke execute on function public.reminder_attempt_placing(uuid) from public, anon, authenticated;
revoke execute on function public.sends_sweep_stuck() from public, anon, authenticated;
revoke execute on function public.firm_daily_visits_update(uuid, integer) from public, anon;

grant execute on function public.uuid_v7() to authenticated, service_role;
grant execute on function public.reminder_visit(uuid, text) to authenticated, service_role;
grant execute on function public.proposal_decide_signed(uuid, text, text, bigint, text, text) to authenticated, service_role;
grant execute on function public.proposal_a2h_record(uuid) to authenticated, service_role;
grant execute on function public.reminder_attempt_placing(uuid) to service_role;
grant execute on function public.sends_sweep_stuck() to service_role;
grant execute on function public.firm_daily_visits_update(uuid, integer) to authenticated, service_role;
