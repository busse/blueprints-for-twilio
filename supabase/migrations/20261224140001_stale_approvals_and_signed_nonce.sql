-- Three fixes to how a proposal is decided.
--
-- 1. An approval is refused with VL015 when the inspection's time or
--    adjuster changed after the proposal was filed. Before this, approving
--    an old proposal overwrote the newer change with no warning. It covers
--    a move, a different time, and a cancellation. Declining still works.
-- 2. A proposal past its deadline no longer blocks a new one for the same
--    inspection until the cron settles it. proposal_create settles it first.
-- 3. A passkey decision keeps the nonce behind the challenge that was
--    signed, in proposals.decided_nonce. The challenge row is deleted later,
--    so without the nonce nobody could rebuild the challenge and check
--    which decision the stored assertion signed. A decision from before
--    this migration has no nonce, so only its signature can be checked.
--    The nonce is single use, so it is not a secret once it was used.
--
-- No earlier migration is edited. proposal_decide_core is restated in full
-- from 20261216120001_approve_a_different_time.sql, and proposal_create from
-- 20261210120003_audited_functions.sql.

alter table public.proposals add column decided_nonce text;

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
  signed_nonce text;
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
    -- The filer asked about the inspection as it was then. Proposals from
    -- before 20261211200002 kept no original, so there is nothing to compare.
    if proposal.original_starts_at is not null
       and (target.starts_at, target.ends_at, target.adjuster_id)
           is distinct from (proposal.original_starts_at, proposal.original_ends_at, proposal.original_adjuster_id) then
      raise exception 'the inspection changed after this proposal was filed. Decline the proposal, and file a new one if the change is still wanted'
        using errcode = 'VL015';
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

  -- The nonce behind the challenge the passkey signed. The sign-off marked
  -- its challenge row used in this transaction, so used_at is now() exactly.
  if p_signoff = 'passkey' then
    select nonce into signed_nonce from passkey_challenges
    where proposal_id = proposal.id and user_id = p_actor and used_at = now();
    if not found then
      raise exception 'an internal decision call was malformed';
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
      decided_nonce = signed_nonce,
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

create or replace function public.proposal_create(
  p_appointment_id uuid,
  p_change         public.proposal_change,
  p_recommendation public.proposal_decision,
  p_starts_at      timestamptz default null,
  p_ends_at        timestamptz default null,
  p_adjuster_id    uuid default null,
  p_evidence       jsonb default '{}'::jsonb)
returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  target   appointments%rowtype;
  policy   firm_policies%rowtype;
  adjuster uuid;
  rules    public.policy_rule[];
  new_id   uuid;
  overdue  proposals%rowtype;
begin
  target := appointment_for_caller(p_appointment_id);
  perform require_permission(target.firm_id, 'proposals.create');
  if target.status not in ('scheduled', 'confirmed') then
    raise exception 'a % appointment cannot change', target.status;
  end if;
  if p_change is null or p_recommendation is null then
    raise exception 'the change and a recommendation are required';
  end if;
  if p_evidence is null or jsonb_typeof(p_evidence) <> 'object' then
    raise exception 'evidence must be a JSON object';
  end if;

  if p_change = 'move' then
    perform require_valid_slot(p_starts_at, p_ends_at);
    adjuster := coalesce(p_adjuster_id, target.adjuster_id);
    perform require_active_adjuster(target.firm_id, adjuster);
    rules := policy_rules_for(target, false, p_starts_at, p_ends_at, adjuster);
    if cardinality(rules) = 0 then
      raise exception 'the change is within policy. Reschedule the appointment instead';
    end if;
  else
    if p_starts_at is not null or p_ends_at is not null or p_adjuster_id is not null then
      raise exception 'a cancellation takes no slot or adjuster';
    end if;
    rules := policy_rules_for(target, true, null, null, null);
  end if;

  -- A proposal past its deadline no longer waits for anyone. The cron may
  -- not have settled it yet, so it is settled here, as the cron would.
  for overdue in
    select * from proposals
    where appointment_id = target.id and status = 'pending' and expires_at <= now()
    for update
  loop
    update proposals set status = 'expired', decided_at = now() where id = overdue.id;
    insert into audit_log (firm_id, actor_id, action, entity_type, entity_id, detail)
    values (overdue.firm_id, null, 'proposal.expired', 'proposal', overdue.id,
            jsonb_build_object('appointment_id', overdue.appointment_id,
                               'default_outcome', overdue.default_outcome,
                               'expires_at', overdue.expires_at));
  end loop;
  if exists (select 1 from proposals where appointment_id = target.id and status = 'pending') then
    raise exception 'the appointment already has a pending proposal';
  end if;

  select * into policy from firm_policies where firm_id = target.firm_id;
  if not found then
    raise exception 'the firm has no scheduling policy';
  end if;

  insert into proposals (
    firm_id, appointment_id, change, requested_starts_at, requested_ends_at,
    requested_adjuster_id, rules, evidence, recommendation, status, expires_at,
    default_outcome, created_by)
  values (
    target.firm_id, target.id, p_change,
    case when p_change = 'move' then p_starts_at end,
    case when p_change = 'move' then p_ends_at end,
    adjuster, rules, p_evidence, p_recommendation, 'pending',
    now() + make_interval(mins => policy.proposal_expiry_minutes),
    policy.expiry_outcome, auth.uid())
  returning id into new_id;

  insert into audit_log (firm_id, actor_id, action, entity_type, entity_id, detail)
  values (target.firm_id, auth.uid(), 'proposal.created', 'proposal', new_id,
          jsonb_build_object('appointment_id', target.id, 'change', p_change,
                             'rules', to_jsonb(rules), 'recommendation', p_recommendation,
                             'default_outcome', policy.expiry_outcome));
  return new_id;
end $$;
