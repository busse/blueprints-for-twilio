-- Audited database functions. Each one that changes data is SECURITY
-- DEFINER, checks the caller's permission inside, and writes an audit row
-- in the same transaction as the change. These functions are the only
-- write path for firm data.
--
-- Error codes are chosen so the app can tell refusals apart without
-- parsing messages:
--   P0002 (no_data_found)          the row is missing or belongs to another firm
--   42501 (insufficient_privilege) the caller lacks the permission
--   P0001 (raise_exception)        the change breaks a rule, such as an illegal transition
--   VL001                          the change is outside the firm's policy and needs approval
--   VL002                          the adjuster already has an appointment in that slot
--   VL003                          the proposal was already decided or has expired
-- A CHECK violation (23514) means a fixed limit was asked to change.
--
-- A row in another firm is always looked up with is_firm_member in the
-- WHERE clause, so it reads as missing with the same error as a row that
-- does not exist. These functions cannot be used to probe for other
-- firms' rows.
--
-- require_permission reads public.role_permissions, which the permissions
-- migration creates. PL/pgSQL resolves table names when a function runs,
-- so nothing calls it before that table exists.
--
-- Functions named in the "internal" section are granted to no API role.
-- Only the audited functions (which run as their owner) call them.

-- ------------------------------------------------------------ permission checks

create or replace function public.require_permission(target_firm uuid, wanted text)
returns void
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  if auth.uid() is null then
    raise exception 'authentication required' using errcode = '42501';
  end if;
  if not exists (
    select 1
    from memberships m
    join role_permissions p on p.role = m.role
    where m.firm_id = target_firm and m.user_id = auth.uid() and m.active
      and p.permission = wanted
  ) then
    raise exception 'requires permission % in this firm', wanted using errcode = '42501';
  end if;
end $$;

-- ------------------------------------------------------------ internal

-- Whether the caller holds a permission, without raising. PL/pgSQL so
-- that role_permissions is resolved at call time, like require_permission.
create or replace function public.caller_holds_permission(target_firm uuid, wanted text)
returns boolean
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  return exists (
    select 1
    from memberships m
    join role_permissions p on p.role = m.role
    where m.firm_id = target_firm and m.user_id = auth.uid() and m.active
      and p.permission = wanted
  );
end $$;

-- Loads an appointment the caller's firm owns, locked for update, or
-- raises P0002.
create or replace function public.appointment_for_caller(p_appointment_id uuid)
returns public.appointments
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  found_row appointments%rowtype;
begin
  select * into found_row from appointments
  where id = p_appointment_id and is_firm_member(firm_id)
  for update;
  if not found then
    raise exception 'appointment not found' using errcode = 'P0002';
  end if;
  return found_row;
end $$;

-- Whether the membership is an active adjuster in the firm.
create or replace function public.is_active_adjuster(p_firm_id uuid, p_adjuster_id uuid)
returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select exists (
    select 1 from memberships
    where id = p_adjuster_id and firm_id = p_firm_id and role = 'adjuster' and active
  )
$$;

-- Raises P0002 unless the membership is an active adjuster in the firm.
create or replace function public.require_active_adjuster(p_firm_id uuid, p_adjuster_id uuid)
returns void
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  if not is_active_adjuster(p_firm_id, p_adjuster_id) then
    raise exception 'adjuster not found' using errcode = 'P0002';
  end if;
end $$;

-- Raises P0001 unless the slot is well formed.
create or replace function public.require_valid_slot(p_starts_at timestamptz, p_ends_at timestamptz)
returns void
language plpgsql immutable security definer set search_path = public, pg_temp as $$
begin
  if p_starts_at is null or p_ends_at is null then
    raise exception 'a start and an end time are required';
  end if;
  if p_ends_at <= p_starts_at or p_ends_at > p_starts_at + interval '12 hours' then
    raise exception 'the end time must be after the start time and within 12 hours of it';
  end if;
end $$;

-- Raises VL002 when the adjuster has another active appointment that
-- overlaps the slot. The appointments_no_overlap constraint backs this up.
create or replace function public.require_open_slot(
  p_adjuster_id uuid, p_starts_at timestamptz, p_ends_at timestamptz, p_ignore_id uuid)
returns void
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  if exists (
    select 1 from appointments
    where adjuster_id = p_adjuster_id
      and id is distinct from p_ignore_id
      and status in ('scheduled', 'confirmed')
      and tstzrange(starts_at, ends_at) && tstzrange(p_starts_at, p_ends_at)
  ) then
    raise exception 'the adjuster already has an appointment in that slot' using errcode = 'VL002';
  end if;
end $$;

-- The rules a requested change triggers, in the order of the policy_rule
-- enum. An empty array means the change is within policy. The TypeScript
-- twin is checkPolicy in src/domain/policy.ts, and the isolation suite
-- compares the two on seeded appointments.
--
--   past_deadline           the new end is after the inspection deadline
--   weekend                 the slot starts or ends on a Saturday or Sunday
--                           in the firm's time zone, and the firm does not
--                           allow weekends without approval
--   outside_business_hours  the slot crosses midnight or falls outside the
--                           firm's business hours, in the firm's time zone
--   different_adjuster      the adjuster changes, and the firm does not
--                           allow that without approval
--   out_of_territory        the new adjuster covers no territory that holds
--                           the policyholder's postal code
--   cancellation            the request is a cancellation (always alone)
create or replace function public.policy_rules_for(
  target       public.appointments,
  p_cancel     boolean,
  p_starts_at  timestamptz,
  p_ends_at    timestamptz,
  p_adjuster_id uuid)
returns public.policy_rule[]
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  policy        firm_policies%rowtype;
  zone          text;
  local_start   timestamp;
  local_end     timestamp;
  holder_postal text;
  rules         public.policy_rule[] := '{}';
begin
  if p_cancel then
    return array['cancellation']::public.policy_rule[];
  end if;

  select * into policy from firm_policies where firm_id = target.firm_id;
  if not found then
    raise exception 'the firm has no scheduling policy';
  end if;
  select time_zone into zone from firms where id = target.firm_id;
  select ph.postal_code into holder_postal
  from claims c join policyholders ph on ph.id = c.policyholder_id
  where c.id = target.claim_id;

  local_start := p_starts_at at time zone zone;
  local_end := p_ends_at at time zone zone;

  if target.inspection_deadline is not null and p_ends_at > target.inspection_deadline then
    rules := rules || 'past_deadline'::public.policy_rule;
  end if;
  if not policy.weekends_allowed
     and (extract(isodow from local_start) in (6, 7) or extract(isodow from local_end) in (6, 7)) then
    rules := rules || 'weekend'::public.policy_rule;
  end if;
  if local_start::date <> local_end::date
     or local_start::time < policy.business_hours_start
     or local_end::time > policy.business_hours_end then
    rules := rules || 'outside_business_hours'::public.policy_rule;
  end if;
  if p_adjuster_id <> target.adjuster_id and not policy.adjuster_change_allowed then
    rules := rules || 'different_adjuster'::public.policy_rule;
  end if;
  if not exists (
    select 1
    from territory_adjusters ta
    join territories t on t.id = ta.territory_id
    where ta.adjuster_id = p_adjuster_id and holder_postal = any (t.postal_codes)
  ) then
    rules := rules || 'out_of_territory'::public.policy_rule;
  end if;
  return rules;
end $$;

-- Moves an appointment's status after the permission and transition
-- checks, and writes the audit row.
create or replace function public.appointment_move_status(
  p_appointment_id uuid,
  p_to             public.appointment_status,
  p_permission     text,
  p_action         text,
  p_detail         jsonb)
returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  target appointments%rowtype;
begin
  target := appointment_for_caller(p_appointment_id);
  perform require_permission(target.firm_id, p_permission);
  if not appointment_transition_allowed(target.status, p_to) then
    raise exception 'illegal status transition % -> %', target.status, p_to;
  end if;

  update appointments set status = p_to, updated_at = now() where id = target.id;

  insert into audit_log (firm_id, actor_id, action, entity_type, entity_id, detail)
  values (target.firm_id, auth.uid(), p_action, 'appointment', target.id,
          jsonb_build_object('from', target.status, 'to', p_to) || p_detail);
end $$;

-- ------------------------------------------------------------ policyholder_create

create or replace function public.policyholder_create(
  p_firm_id            uuid,
  p_full_name          text,
  p_phone              text,
  p_postal_code        text,
  p_messaging_consent  boolean,
  p_consent_source     public.consent_source,
  p_preferred_language text default null)
returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  new_id uuid;
begin
  perform require_permission(p_firm_id, 'claims.create');
  if p_messaging_consent is null or p_consent_source is null then
    raise exception 'consent and its source are required';
  end if;

  insert into policyholders (
    firm_id, full_name, phone, postal_code, messaging_consent,
    consent_recorded_at, consent_source, preferred_language)
  values (
    p_firm_id, p_full_name, p_phone, p_postal_code, p_messaging_consent,
    now(), p_consent_source, p_preferred_language)
  returning id into new_id;

  insert into audit_log (firm_id, actor_id, action, entity_type, entity_id, detail)
  values (p_firm_id, auth.uid(), 'policyholder.created', 'policyholder', new_id,
          jsonb_build_object('messaging_consent', p_messaging_consent,
                             'consent_source', p_consent_source));
  return new_id;
end $$;

-- ------------------------------------------------------------ claim_create

-- The filing time may be in the past (a claim entered after the fact) but
-- not in the future, and the loss cannot come after the filing.
create or replace function public.claim_create(
  p_firm_id              uuid,
  p_claim_number         text,
  p_policyholder_id      uuid,
  p_line_of_business     public.line_of_business,
  p_loss_date            date,
  p_filed_at             timestamptz,
  p_assigned_adjuster_id uuid)
returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  new_id uuid;
  zone   text;
begin
  perform require_permission(p_firm_id, 'claims.create');
  if not exists (select 1 from policyholders where id = p_policyholder_id and firm_id = p_firm_id) then
    raise exception 'policyholder not found' using errcode = 'P0002';
  end if;
  perform require_active_adjuster(p_firm_id, p_assigned_adjuster_id);
  if p_filed_at is null or p_filed_at > now() + interval '5 minutes' then
    raise exception 'the filing time is required and cannot be in the future';
  end if;
  select time_zone into zone from firms where id = p_firm_id;
  if p_loss_date is null or p_loss_date > (p_filed_at at time zone zone)::date then
    raise exception 'the loss date is required and cannot be after the filing date';
  end if;
  if exists (select 1 from claims where firm_id = p_firm_id and claim_number = p_claim_number) then
    raise exception 'claim number % is already in use in this firm', p_claim_number;
  end if;

  insert into claims (
    firm_id, claim_number, policyholder_id, line_of_business, loss_date,
    filed_at, assigned_adjuster_id, status, created_by)
  values (
    p_firm_id, p_claim_number, p_policyholder_id, p_line_of_business, p_loss_date,
    p_filed_at, p_assigned_adjuster_id, 'open', auth.uid())
  returning id into new_id;

  insert into audit_log (firm_id, actor_id, action, entity_type, entity_id, detail)
  values (p_firm_id, auth.uid(), 'claim.created', 'claim', new_id,
          jsonb_build_object('claim_number', p_claim_number,
                             'line_of_business', p_line_of_business));
  return new_id;
end $$;

-- ------------------------------------------------------------ appointment_book

-- Books an appointment for an open claim, by default with the claim's
-- assigned adjuster. An inspection's deadline is the claim's filing time
-- plus the firm's inspection deadline in days. Booking is a staff action
-- and is not held to the agent's policy, but the slot must be open.
create or replace function public.appointment_book(
  p_claim_id         uuid,
  p_kind             public.appointment_kind,
  p_starts_at        timestamptz,
  p_ends_at          timestamptz,
  p_adjuster_id      uuid default null,
  p_contractor_name  text default null,
  p_contractor_phone text default null)
returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  claim    claims%rowtype;
  adjuster uuid;
  deadline timestamptz;
  new_id   uuid;
begin
  select * into claim from claims where id = p_claim_id and is_firm_member(firm_id);
  if not found then
    raise exception 'claim not found' using errcode = 'P0002';
  end if;
  perform require_permission(claim.firm_id, 'appointments.book');
  if claim.status <> 'open' then
    raise exception 'the claim is closed';
  end if;
  if p_kind is null then
    raise exception 'the appointment kind is required';
  end if;
  perform require_valid_slot(p_starts_at, p_ends_at);
  adjuster := coalesce(p_adjuster_id, claim.assigned_adjuster_id);
  if adjuster is null then
    raise exception 'the claim has no assigned adjuster, so one must be named';
  end if;
  perform require_active_adjuster(claim.firm_id, adjuster);
  perform require_open_slot(adjuster, p_starts_at, p_ends_at, null);

  if p_kind = 'inspection' then
    select claim.filed_at + make_interval(days => inspection_deadline_days) into deadline
    from firm_policies where firm_id = claim.firm_id;
    if deadline is null then
      raise exception 'the firm has no scheduling policy';
    end if;
  end if;

  insert into appointments (
    firm_id, claim_id, adjuster_id, kind, status, starts_at, ends_at,
    inspection_deadline, contractor_name, contractor_phone, created_by)
  values (
    claim.firm_id, claim.id, adjuster, p_kind, 'scheduled', p_starts_at, p_ends_at,
    deadline, p_contractor_name, p_contractor_phone, auth.uid())
  returning id into new_id;

  insert into audit_log (firm_id, actor_id, action, entity_type, entity_id, detail)
  values (claim.firm_id, auth.uid(), 'appointment.booked', 'appointment', new_id,
          jsonb_build_object('claim_id', claim.id, 'kind', p_kind,
                             'starts_at', p_starts_at, 'adjuster_id', adjuster));
  return new_id;
end $$;

-- ------------------------------------------------------------ policy_check

-- Answers whether a requested change is within the firm's policy, and
-- which rules it triggers. It changes nothing and writes no audit row.
-- The functions that act on the answer (appointment_reschedule and
-- proposal_create) record it in their own audit rows.
--
-- Pass a new slot (and optionally a new adjuster), or p_cancel = true.
create or replace function public.policy_check(
  p_appointment_id uuid,
  p_starts_at      timestamptz default null,
  p_ends_at        timestamptz default null,
  p_adjuster_id    uuid default null,
  p_cancel         boolean default false)
returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  target   appointments%rowtype;
  adjuster uuid;
  rules    public.policy_rule[];
begin
  select * into target from appointments
  where id = p_appointment_id and is_firm_member(firm_id);
  if not found then
    raise exception 'appointment not found' using errcode = 'P0002';
  end if;
  if not coalesce(p_cancel, false) then
    perform require_valid_slot(p_starts_at, p_ends_at);
    adjuster := coalesce(p_adjuster_id, target.adjuster_id);
    perform require_active_adjuster(target.firm_id, adjuster);
  end if;
  rules := policy_rules_for(target, coalesce(p_cancel, false), p_starts_at, p_ends_at, adjuster);
  return jsonb_build_object(
    'decision', case when cardinality(rules) = 0 then 'within_policy' else 'needs_approval' end,
    'rules', to_jsonb(rules));
end $$;

-- ------------------------------------------------------------ appointment_reschedule

-- Moves an active appointment to a new slot, optionally with a new
-- adjuster, only when policy_check would say within_policy and only into
-- a slot where that adjuster is free. Anything outside policy is refused
-- with VL001 and goes through proposal_create instead.
create or replace function public.appointment_reschedule(
  p_appointment_id uuid,
  p_starts_at      timestamptz,
  p_ends_at        timestamptz,
  p_adjuster_id    uuid default null)
returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  target   appointments%rowtype;
  adjuster uuid;
  rules    public.policy_rule[];
begin
  target := appointment_for_caller(p_appointment_id);
  perform require_permission(target.firm_id, 'appointments.reschedule');
  if target.status not in ('scheduled', 'confirmed') then
    raise exception 'a % appointment cannot be rescheduled', target.status;
  end if;
  perform require_valid_slot(p_starts_at, p_ends_at);
  adjuster := coalesce(p_adjuster_id, target.adjuster_id);
  perform require_active_adjuster(target.firm_id, adjuster);

  rules := policy_rules_for(target, false, p_starts_at, p_ends_at, adjuster);
  if cardinality(rules) > 0 then
    raise exception 'the change is outside policy (%) and needs approval', array_to_string(rules, ', ')
      using errcode = 'VL001', detail = array_to_string(rules, ',');
  end if;
  perform require_open_slot(adjuster, p_starts_at, p_ends_at, target.id);

  update appointments
  set starts_at = p_starts_at, ends_at = p_ends_at, adjuster_id = adjuster, updated_at = now()
  where id = target.id;

  insert into audit_log (firm_id, actor_id, action, entity_type, entity_id, detail)
  values (target.firm_id, auth.uid(), 'appointment.rescheduled', 'appointment', target.id,
          jsonb_build_object(
            'from', jsonb_build_object('starts_at', target.starts_at, 'ends_at', target.ends_at,
                                       'adjuster_id', target.adjuster_id),
            'to', jsonb_build_object('starts_at', p_starts_at, 'ends_at', p_ends_at,
                                     'adjuster_id', adjuster),
            'policy', 'within_policy'));
end $$;

-- ------------------------------------------------------------ confirm, complete, cancel

create or replace function public.appointment_confirm(p_appointment_id uuid)
returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform appointment_move_status(p_appointment_id, 'confirmed', 'appointments.confirm',
                                  'appointment.confirmed', '{}'::jsonb);
end $$;

create or replace function public.appointment_complete(p_appointment_id uuid)
returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform appointment_move_status(p_appointment_id, 'completed', 'appointments.complete',
                                  'appointment.completed', '{}'::jsonb);
end $$;

-- Supervisors and admins cancel directly (appointments.cancel). A caller
-- who may only propose changes is refused with VL001, since a
-- cancellation from them needs approval through proposal_create. Anyone
-- else is refused with 42501.
create or replace function public.appointment_cancel(p_appointment_id uuid)
returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  target appointments%rowtype;
begin
  target := appointment_for_caller(p_appointment_id);
  if not caller_holds_permission(target.firm_id, 'appointments.cancel')
     and caller_holds_permission(target.firm_id, 'proposals.create') then
    raise exception 'a cancellation from this role needs approval. Create a proposal instead'
      using errcode = 'VL001', detail = 'cancellation';
  end if;
  perform appointment_move_status(p_appointment_id, 'cancelled', 'appointments.cancel',
                                  'appointment.cancelled', '{}'::jsonb);
end $$;

-- ------------------------------------------------------------ proposal_create

-- Records a change outside policy for a supervisor to decide. The rules
-- are computed here, never taken from the caller. A move that is within
-- policy is refused, because it can be rescheduled directly. The expiry
-- and default outcome come from the firm's policy.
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

-- ------------------------------------------------------------ proposal_decide

-- Approves or declines a pending proposal. Supervisors and admins of the
-- proposal's firm only (proposals.decide), and never the person who filed
-- it: that is refused with 42501 and the hint own_proposal, so the app can
-- say why. Approval applies the change in the same transaction and writes
-- a second audit row for the appointment. A decided proposal, or one past
-- its expiry time, is refused with VL003 even before the expiry job has
-- run. Approving a move re-checks that the requested adjuster is still an
-- active adjuster of the firm. If not, it is refused with P0001 and the
-- proposal stays pending, so it can still be declined. (P0001 instead of
-- require_active_adjuster's P0002, because the proposal itself exists and
-- the app would otherwise answer with a not-found page.)
create or replace function public.proposal_decide(
  p_proposal_id uuid,
  p_decision    public.proposal_decision)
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
      decided_at = now()
  where id = proposal.id;

  insert into audit_log (firm_id, actor_id, action, entity_type, entity_id, detail)
  values (proposal.firm_id, auth.uid(),
          case p_decision when 'approve' then 'proposal.approved' else 'proposal.declined' end,
          'proposal', proposal.id,
          jsonb_build_object('appointment_id', proposal.appointment_id, 'decision', p_decision));
end $$;

-- ------------------------------------------------------------ proposals_expire_due

-- Expires every pending proposal past its expiry time and applies its
-- default outcome. The default can only be decline (a CHECK on proposals
-- and on firm_policies), so the appointment stays as it was. Each one gets
-- an audit row with no actor. Service role only. Returns how many expired.
create or replace function public.proposals_expire_due()
returns integer
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  due     proposals%rowtype;
  expired integer := 0;
begin
  for due in
    select * from proposals
    where status = 'pending' and expires_at <= now()
    order by expires_at
    for update skip locked
  loop
    update proposals set status = 'expired', decided_at = now() where id = due.id;
    insert into audit_log (firm_id, actor_id, action, entity_type, entity_id, detail)
    values (due.firm_id, null, 'proposal.expired', 'proposal', due.id,
            jsonb_build_object('appointment_id', due.appointment_id,
                               'default_outcome', due.default_outcome,
                               'expires_at', due.expires_at));
    expired := expired + 1;
  end loop;
  return expired;
end $$;

-- ------------------------------------------------------------ costs

-- The price list version in effect at a time: the one with the latest
-- effective date on or before the time's UTC date, or null before the
-- first version. The TypeScript twin is priceListVersionAt in
-- src/domain/prices.ts.
create or replace function public.price_list_version_at(p_at timestamptz)
returns text
language sql stable security definer set search_path = public, pg_temp as $$
  select version from price_list_versions
  where effective_from <= (p_at at time zone 'UTC')::date
  order by effective_from desc
  limit 1
$$;

-- quantity × price ÷ unit, rounded half up to a whole micro-dollar, in
-- integers. Every input is 0 or more. The TypeScript twin is
-- roundedLineCost in src/domain/costs.ts.
create or replace function public.cost_round(p_quantity bigint, p_price bigint, p_unit bigint)
returns bigint
language sql immutable as $$
  select (p_quantity * p_price * 2 + p_unit) / (2 * p_unit)
$$;

-- What a receipt's usage costs under a price list version, line by line.
-- The TypeScript twin is computeReceiptCost in src/domain/costs.ts, and
-- the costs stack suite checks that the two agree on a table of cases.
--
-- One line per price item, in the order of the price_item enum. Voice
-- seconds become whole minutes, rounded up, for the voice minute and the
-- Conversation Relay minute. Transcription is counted in seconds and its
-- price covers 60 of them. Input tokens include the prompt cache's reads
-- and writes, so the input line prices what's left after the two cache
-- lines take theirs, and a cache figure that is null stays in the input
-- line. A line costs quantity × price ÷ unit, rounded half up, and the
-- total is the sum of the lines. A line's status is one of these:
--   priced        the version prices it
--   not_measured  the figure is null, so the receipt is partial
--   no_price      the figure is above 0 and the version has no price for
--                 it (a model the list doesn't price), so the receipt is
--                 partial
--   not_used      the figure is 0 and the version has no price for it
-- A null version prices nothing.
create or replace function public.receipt_cost(
  p_version                          text,
  p_model_name                       text,
  p_input_tokens                     integer,
  p_output_tokens                    integer,
  p_outbound_segments                integer,
  p_inbound_segments                 integer,
  p_voice_seconds                    integer,
  p_orchestrator_characters          integer,
  p_memory_generation_characters     integer,
  p_memory_recalls                   integer,
  p_cache_read_input_tokens          integer,
  p_cache_write_input_tokens         integer,
  p_transcription_seconds            integer,
  p_intelligence_operator_characters integer)
returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  usage_row  record;
  price      price_lines%rowtype;
  has_price  boolean;
  line_cost  bigint;
  status     text;
  lines      jsonb := '[]'::jsonb;
  total      bigint := 0;
  partial    boolean := false;
  minutes    integer;
begin
  if p_input_tokens is null or p_output_tokens is null or p_outbound_segments is null
     or p_voice_seconds is null or p_model_name is null then
    raise exception 'the model, tokens, outbound segments, and voice seconds are required';
  end if;
  if least(p_input_tokens, p_output_tokens, p_outbound_segments, p_voice_seconds,
           coalesce(p_inbound_segments, 0), coalesce(p_orchestrator_characters, 0),
           coalesce(p_memory_generation_characters, 0), coalesce(p_memory_recalls, 0),
           coalesce(p_cache_read_input_tokens, 0), coalesce(p_cache_write_input_tokens, 0),
           coalesce(p_transcription_seconds, 0), coalesce(p_intelligence_operator_characters, 0)) < 0 then
    raise exception 'usage figures cannot be negative' using errcode = '23514';
  end if;
  if coalesce(p_cache_read_input_tokens, 0) + coalesce(p_cache_write_input_tokens, 0) > p_input_tokens then
    raise exception 'cached input tokens cannot be more than the input tokens' using errcode = '23514';
  end if;
  minutes := (p_voice_seconds + 59) / 60;

  for usage_row in
    select item, line_group, quantity from (values
      (1,  'model_input_tokens'::price_item,                'model',
           p_input_tokens - coalesce(p_cache_read_input_tokens, 0) - coalesce(p_cache_write_input_tokens, 0)),
      (2,  'model_cache_read_tokens'::price_item,           'model',         p_cache_read_input_tokens),
      (3,  'model_cache_write_tokens'::price_item,          'model',         p_cache_write_input_tokens),
      (4,  'model_output_tokens'::price_item,               'model',         p_output_tokens),
      (5,  'sms_outbound_segment'::price_item,              'messaging',     p_outbound_segments),
      (6,  'sms_inbound_segment'::price_item,               'messaging',     p_inbound_segments),
      (7,  'voice_inbound_local_minute'::price_item,        'voice',         minutes),
      (8,  'conversation_relay_minute'::price_item,         'conversations', minutes),
      (9,  'voice_transcription_minute'::price_item,        'conversations', p_transcription_seconds),
      (10, 'orchestrator_ingestion_characters'::price_item, 'conversations', p_orchestrator_characters),
      (11, 'memory_generation_characters'::price_item,      'conversations', p_memory_generation_characters),
      (12, 'memory_recall'::price_item,                     'conversations', p_memory_recalls),
      (13, 'intelligence_operator_characters'::price_item,  'conversations', p_intelligence_operator_characters)
    ) as usage_figures (position, item, line_group, quantity)
    order by position
  loop
    select * into price from price_lines pl
    where pl.version = p_version and pl.item = usage_row.item
      and pl.model_id is not distinct from (
        case when usage_row.item in ('model_input_tokens', 'model_cache_read_tokens',
                                     'model_cache_write_tokens', 'model_output_tokens')
             then p_model_name end);
    has_price := found;
    line_cost := 0;
    if usage_row.quantity is null then
      status := 'not_measured';
      partial := true;
    elsif not has_price then
      if usage_row.quantity = 0 then
        status := 'not_used';
      else
        status := 'no_price';
        partial := true;
      end if;
    else
      status := 'priced';
      line_cost := cost_round(usage_row.quantity, price.price_micro_usd, price.unit_quantity);
    end if;
    total := total + line_cost;
    lines := lines || jsonb_build_array(jsonb_build_object(
      'item', usage_row.item,
      'group', usage_row.line_group,
      'quantity', usage_row.quantity,
      'unit_quantity', case when has_price then price.unit_quantity end,
      'price_micro_usd', case when has_price then price.price_micro_usd end,
      'cost_micro_usd', line_cost,
      'status', status));
  end loop;

  return jsonb_build_object('version', p_version, 'total_micro_usd', total, 'partial', partial, 'lines', lines);
end $$;

-- Writes one receipt with the cost computed here, and its audit row. The
-- firm, appointment, and claim are already checked by the caller. The
-- usage figures and the timing arrive as one jsonb object, built by
-- receipt_write and receipt_record from their own arguments, so the two
-- stay in step. Internal.
create or replace function public.receipt_insert(
  p_firm_id        uuid,
  p_appointment_id uuid,
  p_claim_id       uuid,
  p_channel        public.receipt_channel,
  p_model_name     text,
  p_outcome        public.receipt_outcome,
  p_figures        jsonb,
  p_recorded_by    uuid)
returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  version text;
  cost    jsonb;
  new_id  uuid;
  figure  constant text[] := array[
    'input_tokens', 'output_tokens', 'message_segments', 'inbound_message_segments', 'voice_seconds',
    'orchestrator_characters', 'memory_generation_characters', 'memory_recalls',
    'cache_read_input_tokens', 'cache_write_input_tokens', 'transcription_seconds',
    'intelligence_operator_characters', 'latency_ms', 'tool_calls', 'model_calls', 'classifier_ms',
    'model_ms', 'tool_ms', 'first_token_ms'];
begin
  if p_channel is null or p_outcome is null or p_model_name is null then
    raise exception 'the channel, the model, and the outcome are required';
  end if;
  if p_figures is null or jsonb_typeof(p_figures) <> 'object' or (p_figures - figure) <> '{}'::jsonb then
    raise exception 'the receipt figures are malformed';
  end if;
  version := price_list_version_at(now());
  cost := receipt_cost(version, p_model_name,
                       (p_figures ->> 'input_tokens')::integer,
                       (p_figures ->> 'output_tokens')::integer,
                       (p_figures ->> 'message_segments')::integer,
                       (p_figures ->> 'inbound_message_segments')::integer,
                       (p_figures ->> 'voice_seconds')::integer,
                       (p_figures ->> 'orchestrator_characters')::integer,
                       (p_figures ->> 'memory_generation_characters')::integer,
                       (p_figures ->> 'memory_recalls')::integer,
                       (p_figures ->> 'cache_read_input_tokens')::integer,
                       (p_figures ->> 'cache_write_input_tokens')::integer,
                       (p_figures ->> 'transcription_seconds')::integer,
                       (p_figures ->> 'intelligence_operator_characters')::integer);

  insert into receipts (
    firm_id, appointment_id, claim_id, channel, model_name, input_tokens,
    output_tokens, message_segments, voice_seconds, latency_ms, tool_calls, outcome,
    estimated_cost_micro_usd, inbound_message_segments, orchestrator_characters,
    memory_generation_characters, memory_recalls, cache_read_input_tokens,
    cache_write_input_tokens, transcription_seconds, intelligence_operator_characters,
    model_calls, classifier_ms, model_ms, tool_ms, first_token_ms,
    price_list_version, cost_breakdown, cost_partial, recorded_by)
  values (
    p_firm_id, p_appointment_id, p_claim_id, p_channel, p_model_name,
    (p_figures ->> 'input_tokens')::integer,
    (p_figures ->> 'output_tokens')::integer,
    (p_figures ->> 'message_segments')::integer,
    (p_figures ->> 'voice_seconds')::integer,
    (p_figures ->> 'latency_ms')::integer,
    coalesce((p_figures ->> 'tool_calls')::integer, 0),
    p_outcome,
    (cost ->> 'total_micro_usd')::bigint,
    (p_figures ->> 'inbound_message_segments')::integer,
    (p_figures ->> 'orchestrator_characters')::integer,
    (p_figures ->> 'memory_generation_characters')::integer,
    (p_figures ->> 'memory_recalls')::integer,
    (p_figures ->> 'cache_read_input_tokens')::integer,
    (p_figures ->> 'cache_write_input_tokens')::integer,
    (p_figures ->> 'transcription_seconds')::integer,
    (p_figures ->> 'intelligence_operator_characters')::integer,
    (p_figures ->> 'model_calls')::integer,
    (p_figures ->> 'classifier_ms')::integer,
    (p_figures ->> 'model_ms')::integer,
    (p_figures ->> 'tool_ms')::integer,
    (p_figures ->> 'first_token_ms')::integer,
    version, cost, (cost ->> 'partial')::boolean, p_recorded_by)
  returning id into new_id;

  insert into audit_log (firm_id, actor_id, action, entity_type, entity_id, detail)
  values (p_firm_id, p_recorded_by, 'receipt.written', 'receipt', new_id,
          jsonb_build_object('channel', p_channel, 'outcome', p_outcome,
                             'tool_calls', coalesce((p_figures ->> 'tool_calls')::integer, 0),
                             'price_list_version', version,
                             'estimated_cost_micro_usd', (cost ->> 'total_micro_usd')::bigint,
                             'cost_partial', (cost ->> 'partial')::boolean));
  return new_id;
end $$;

-- ------------------------------------------------------------ receipt_write

-- Records one conversation turn or exchange with its usage. Service role
-- only. The seed uses it. The agent records its own turns through
-- receipt_record, under its own session. The appointment and claim must
-- belong to the named firm, and must agree with each other when both are
-- given. The cost is computed from the usage. No caller can set it.
create or replace function public.receipt_write(
  p_firm_id                      uuid,
  p_appointment_id               uuid,
  p_claim_id                     uuid,
  p_channel                      public.receipt_channel,
  p_model_name                   text,
  p_input_tokens                 integer,
  p_output_tokens                integer,
  p_message_segments             integer,
  p_voice_seconds                integer,
  p_latency_ms                   integer,
  p_outcome                      public.receipt_outcome,
  p_inbound_message_segments     integer default null,
  p_orchestrator_characters      integer default null,
  p_memory_generation_characters integer default null,
  p_memory_recalls               integer default null,
  p_tool_calls                   integer default 0,
  p_cache_read_input_tokens      integer default null,
  p_cache_write_input_tokens     integer default null,
  p_transcription_seconds        integer default null,
  p_intelligence_operator_characters integer default null,
  p_model_calls                  integer default null,
  p_classifier_ms                integer default null,
  p_model_ms                     integer default null,
  p_tool_ms                      integer default null,
  p_first_token_ms               integer default null)
returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  appointment_claim uuid;
begin
  if p_appointment_id is null and p_claim_id is null then
    raise exception 'a receipt needs an appointment or a claim';
  end if;
  if p_appointment_id is not null then
    select claim_id into appointment_claim from appointments
    where id = p_appointment_id and firm_id = p_firm_id;
    if not found then
      raise exception 'appointment not found' using errcode = 'P0002';
    end if;
  end if;
  if p_claim_id is not null then
    if not exists (select 1 from claims where id = p_claim_id and firm_id = p_firm_id) then
      raise exception 'claim not found' using errcode = 'P0002';
    end if;
    if appointment_claim is not null and appointment_claim <> p_claim_id then
      raise exception 'the appointment belongs to a different claim';
    end if;
  end if;

  return receipt_insert(
    p_firm_id, p_appointment_id, coalesce(p_claim_id, appointment_claim), p_channel, p_model_name, p_outcome,
    jsonb_build_object(
      'input_tokens', p_input_tokens, 'output_tokens', p_output_tokens,
      'message_segments', p_message_segments, 'inbound_message_segments', p_inbound_message_segments,
      'voice_seconds', p_voice_seconds, 'orchestrator_characters', p_orchestrator_characters,
      'memory_generation_characters', p_memory_generation_characters, 'memory_recalls', p_memory_recalls,
      'cache_read_input_tokens', p_cache_read_input_tokens, 'cache_write_input_tokens', p_cache_write_input_tokens,
      'transcription_seconds', p_transcription_seconds,
      'intelligence_operator_characters', p_intelligence_operator_characters,
      'latency_ms', p_latency_ms, 'tool_calls', p_tool_calls, 'model_calls', p_model_calls,
      'classifier_ms', p_classifier_ms, 'model_ms', p_model_ms, 'tool_ms', p_tool_ms,
      'first_token_ms', p_first_token_ms),
    null);
end $$;

-- ------------------------------------------------------------ receipt_record

-- The agent's own receipt for one turn, written under its own session.
-- The firm is the one that owns the appointment or claim, read through
-- is_firm_member, so the agent can only record a receipt in its own firm.
-- The caller passes the usage it measured, with null for a figure it
-- didn't measure. The cost is computed here from that usage. There is no
-- parameter for it, so the agent can't set its own cost. The timing
-- figures (model calls, classifier, model, tool, and first-token times)
-- are stored as given and never priced.
create or replace function public.receipt_record(
  p_appointment_id               uuid,
  p_claim_id                     uuid,
  p_channel                      public.receipt_channel,
  p_model_name                   text,
  p_input_tokens                 integer,
  p_output_tokens                integer,
  p_message_segments             integer,
  p_latency_ms                   integer,
  p_tool_calls                   integer,
  p_outcome                      public.receipt_outcome,
  p_inbound_message_segments     integer default null,
  p_voice_seconds                integer default 0,
  p_orchestrator_characters      integer default null,
  p_memory_generation_characters integer default null,
  p_memory_recalls               integer default null,
  p_cache_read_input_tokens      integer default null,
  p_cache_write_input_tokens     integer default null,
  p_transcription_seconds        integer default null,
  p_intelligence_operator_characters integer default null,
  p_model_calls                  integer default null,
  p_classifier_ms                integer default null,
  p_model_ms                     integer default null,
  p_tool_ms                      integer default null,
  p_first_token_ms               integer default null)
returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  target_firm       uuid;
  appointment_claim uuid;
  claim_firm        uuid;
begin
  if p_appointment_id is null and p_claim_id is null then
    raise exception 'a receipt needs an appointment or a claim';
  end if;
  if p_appointment_id is not null then
    select firm_id, claim_id into target_firm, appointment_claim from appointments
    where id = p_appointment_id and is_firm_member(firm_id);
    if not found then
      raise exception 'appointment not found' using errcode = 'P0002';
    end if;
  end if;
  if p_claim_id is not null then
    select firm_id into claim_firm from claims
    where id = p_claim_id and is_firm_member(firm_id);
    if not found or (target_firm is not null and claim_firm <> target_firm) then
      raise exception 'claim not found' using errcode = 'P0002';
    end if;
    if appointment_claim is not null and appointment_claim <> p_claim_id then
      raise exception 'the appointment belongs to a different claim';
    end if;
    target_firm := coalesce(target_firm, claim_firm);
  end if;
  perform require_permission(target_firm, 'receipts.create');

  return receipt_insert(
    target_firm, p_appointment_id, coalesce(p_claim_id, appointment_claim), p_channel, p_model_name, p_outcome,
    jsonb_build_object(
      'input_tokens', p_input_tokens, 'output_tokens', p_output_tokens,
      'message_segments', p_message_segments, 'inbound_message_segments', p_inbound_message_segments,
      'voice_seconds', coalesce(p_voice_seconds, 0), 'orchestrator_characters', p_orchestrator_characters,
      'memory_generation_characters', p_memory_generation_characters, 'memory_recalls', p_memory_recalls,
      'cache_read_input_tokens', p_cache_read_input_tokens, 'cache_write_input_tokens', p_cache_write_input_tokens,
      'transcription_seconds', p_transcription_seconds,
      'intelligence_operator_characters', p_intelligence_operator_characters,
      'latency_ms', p_latency_ms, 'tool_calls', p_tool_calls, 'model_calls', p_model_calls,
      'classifier_ms', p_classifier_ms, 'model_ms', p_model_ms, 'tool_ms', p_tool_ms,
      'first_token_ms', p_first_token_ms),
    auth.uid());
end $$;

-- ------------------------------------------------------------ saved inspections

-- Whether one receipt kept an inspection from being missed. The inputs are
-- the receipt's outcome, its appointment's kind and status today, and the
-- latest proposal on the appointment filed no later than the receipt. The
-- TypeScript twin is savesInspection in src/domain/outcomes.ts, which has
-- the full rule.
create or replace function public.receipt_saves_inspection(
  p_outcome            public.receipt_outcome,
  p_appointment_kind   public.appointment_kind,
  p_appointment_status public.appointment_status,
  p_proposal_change    public.proposal_change,
  p_proposal_status    public.proposal_status)
returns boolean
language sql immutable as $$
  select coalesce(
    p_appointment_kind = 'inspection'
    and p_appointment_status <> 'cancelled'
    and case p_outcome
      when 'confirmed' then p_appointment_status in ('confirmed', 'completed')
      when 'rescheduled' then true
      when 'proposal_created' then p_proposal_change = 'move' and p_proposal_status = 'approved'
      else false
    end,
    false)
$$;

-- ------------------------------------------------------------ cost_report

-- Cost totals for one firm, for the conversations that started between
-- p_from and p_to (inclusive dates in the firm's time zone). The TypeScript
-- twin is summarizeCosts in src/domain/outcomes.ts, which states the
-- grouping rule. Every figure is an estimate at list prices. Cost per saved
-- inspection comes two ways: the cost of the conversations that saved one
-- divided by the inspections saved, and fully loaded, the cost of every
-- conversation in the period divided by the inspections saved.
--
-- It runs as the caller (no SECURITY DEFINER), so row-level security
-- scopes every row it reads to the caller's firm. A signed-in caller must
-- be an admin or supervisor of p_firm_id, or it is refused with 42501. The
-- service role may read any firm, which is how cost_report_all_firms
-- uses it.
create or replace function public.cost_report(p_firm_id uuid, p_from date, p_to date)
returns jsonb
language plpgsql stable as $$
declare
  zone   text;
  result jsonb;
begin
  if current_user <> 'service_role'
     and not public.has_firm_role(p_firm_id, array['admin', 'supervisor']::public.member_role[]) then
    raise exception 'the cost report needs an admin or a supervisor of this firm' using errcode = '42501';
  end if;
  if p_from is null or p_to is null or p_to < p_from or p_to - p_from > 366 then
    raise exception 'the date range must run forward and cover at most 367 days';
  end if;
  select time_zone into zone from public.firms where id = p_firm_id;
  if not found then
    raise exception 'firm not found' using errcode = 'P0002';
  end if;

  with receipt_rows as (
    select r.id, r.firm_id, c.policyholder_id, r.channel, r.created_at, r.outcome,
           r.appointment_id, r.estimated_cost_micro_usd as cost, r.cost_partial,
           r.price_list_version,
           public.receipt_saves_inspection(r.outcome, a.kind, a.status, latest.change, latest.status) as saves
    from public.receipts r
    join public.claims c on c.id = r.claim_id
    left join public.appointments a on a.id = r.appointment_id
    left join lateral (
      select p.change, p.status from public.proposals p
      where p.appointment_id = r.appointment_id and p.created_at <= r.created_at
      order by p.created_at desc, p.id desc
      limit 1
    ) latest on true
    where r.firm_id = p_firm_id
  ),
  marked as (
    select *,
      case when lag(created_at) over stream is null
             or created_at - lag(created_at) over stream > interval '24 hours'
           then 1 else 0 end as starts_conversation
    from receipt_rows
    window stream as (partition by firm_id, policyholder_id, channel order by created_at, id)
  ),
  numbered as (
    select *,
      sum(starts_conversation) over (
        partition by firm_id, policyholder_id, channel order by created_at, id) as conversation_number
    from marked
  ),
  conversations as (
    select policyholder_id, channel, conversation_number,
           (min(created_at) at time zone zone)::date as started_on,
           sum(cost) as cost,
           bool_or(saves) as saves
    from numbered
    group by policyholder_id, channel, conversation_number
  ),
  chosen as (
    select * from conversations where started_on between p_from and p_to
  ),
  included as (
    select n.*, ch.saves as conversation_saves
    from numbered n
    join chosen ch using (policyholder_id, channel, conversation_number)
  ),
  totals as (
    select
      (select count(*) from chosen) as conversations,
      count(*) as receipts,
      coalesce(sum(cost), 0)::bigint as total_cost,
      count(*) filter (where cost_partial) as partial_receipts,
      (select count(*) from chosen where saves) as saving_conversations,
      coalesce(sum(cost) filter (where conversation_saves), 0)::bigint as saving_cost,
      count(*) filter (where conversation_saves and cost_partial) as saving_partial_receipts,
      count(distinct appointment_id) filter (where saves) as saved_inspections
    from included
  )
  select jsonb_build_object(
    'firm_id', p_firm_id,
    'from', p_from,
    'to', p_to,
    'time_zone', zone,
    'conversations', t.conversations,
    'receipts', t.receipts,
    'total_cost_micro_usd', t.total_cost,
    'partial_receipts', t.partial_receipts,
    'by_outcome', (
      select jsonb_object_agg(o.outcome, jsonb_build_object(
        'receipts', (select count(*) from included i where i.outcome = o.outcome),
        'cost_micro_usd', (select coalesce(sum(i.cost), 0)::bigint from included i where i.outcome = o.outcome)))
      from unnest(enum_range(null::public.receipt_outcome)) as o (outcome)),
    'saving_conversations', t.saving_conversations,
    'saving_cost_micro_usd', t.saving_cost,
    'saving_partial_receipts', t.saving_partial_receipts,
    'saved_inspections', t.saved_inspections,
    'cost_per_conversation_micro_usd',
      case when t.conversations = 0 then null else public.cost_round(t.total_cost, 1, t.conversations) end,
    'cost_per_saved_inspection_micro_usd',
      case when t.saved_inspections = 0 then null else public.cost_round(t.saving_cost, 1, t.saved_inspections) end,
    'fully_loaded_cost_per_saved_inspection_micro_usd',
      case when t.saved_inspections = 0 then null else public.cost_round(t.total_cost, 1, t.saved_inspections) end,
    'price_list_versions', (
      select coalesce(jsonb_agg(jsonb_build_object(
               'version', v.version,
               'effective_from', v.effective_from,
               'read_on_first', (select min(read_on) from public.price_lines l where l.version = v.version),
               'read_on_last', (select max(read_on) from public.price_lines l where l.version = v.version))
             order by v.version), '[]'::jsonb)
      from public.price_list_versions v
      where v.version in (select price_list_version from included)))
  into result
  from totals t;
  return result;
end $$;

-- The operator's total across every firm. Service role only: no page in
-- the web app calls it, and no API role can. Each firm's conversations are
-- chosen by dates in that firm's own time zone.
create or replace function public.cost_report_all_firms(p_from date, p_to date)
returns jsonb
language plpgsql stable as $$
declare
  firm_row record;
  report   jsonb;
  reports  jsonb := '[]'::jsonb;
  conversations bigint := 0;
  receipts      bigint := 0;
  total_cost    bigint := 0;
  partial       bigint := 0;
  saved         bigint := 0;
  saving_cost   bigint := 0;
begin
  for firm_row in select id, slug from public.firms order by slug loop
    report := public.cost_report(firm_row.id, p_from, p_to);
    reports := reports || jsonb_build_array(report || jsonb_build_object('slug', firm_row.slug));
    conversations := conversations + (report ->> 'conversations')::bigint;
    receipts := receipts + (report ->> 'receipts')::bigint;
    total_cost := total_cost + (report ->> 'total_cost_micro_usd')::bigint;
    partial := partial + (report ->> 'partial_receipts')::bigint;
    saved := saved + (report ->> 'saved_inspections')::bigint;
    saving_cost := saving_cost + (report ->> 'saving_cost_micro_usd')::bigint;
  end loop;
  return jsonb_build_object(
    'from', p_from,
    'to', p_to,
    'firms', reports,
    'conversations', conversations,
    'receipts', receipts,
    'total_cost_micro_usd', total_cost,
    'partial_receipts', partial,
    'saved_inspections', saved,
    'saving_cost_micro_usd', saving_cost,
    'cost_per_saved_inspection_micro_usd',
      case when saved = 0 then null else public.cost_round(saving_cost, 1, saved) end,
    'fully_loaded_cost_per_saved_inspection_micro_usd',
      case when saved = 0 then null else public.cost_round(total_cost, 1, saved) end);
end $$;

-- ------------------------------------------------------------ handoffs

-- Records a conversation the assistant passed to a person. The firm is the
-- policyholder's, read through is_firm_member. An appointment or claim, when
-- given, must belong to the same policyholder in the same firm, and a claim
-- left out is filled in from the appointment. A caller or sender who isn't a
-- policyholder goes through handoff_record_unmatched instead.
create or replace function public.handoff_record(
  p_policyholder_id uuid,
  p_appointment_id  uuid,
  p_claim_id        uuid,
  p_topic           public.request_topic,
  p_reason          public.handoff_reason,
  p_summary         text,
  p_channel         public.receipt_channel)
returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  target_firm       uuid;
  appointment_claim uuid;
  claim_holder      uuid;
  new_id            uuid;
begin
  select firm_id into target_firm from policyholders
  where id = p_policyholder_id and is_firm_member(firm_id);
  if not found then
    raise exception 'policyholder not found' using errcode = 'P0002';
  end if;
  perform require_permission(target_firm, 'handoffs.create');
  if p_reason is null or p_channel is null then
    raise exception 'the reason and the channel are required';
  end if;
  if p_reason = 'unknown_number' then
    raise exception 'a handoff for a policyholder cannot have the reason unknown_number';
  end if;
  if p_appointment_id is not null then
    select claim_id into appointment_claim from appointments
    where id = p_appointment_id and firm_id = target_firm;
    if not found then
      raise exception 'appointment not found' using errcode = 'P0002';
    end if;
  end if;
  if coalesce(p_claim_id, appointment_claim) is not null then
    select policyholder_id into claim_holder from claims
    where id = coalesce(p_claim_id, appointment_claim) and firm_id = target_firm;
    if not found or claim_holder <> p_policyholder_id then
      raise exception 'claim not found' using errcode = 'P0002';
    end if;
    if p_claim_id is not null and appointment_claim is not null and appointment_claim <> p_claim_id then
      raise exception 'the appointment belongs to a different claim';
    end if;
  end if;

  insert into handoffs (
    firm_id, policyholder_id, appointment_id, claim_id, topic, reason, summary,
    channel, status, created_by)
  values (
    target_firm, p_policyholder_id, p_appointment_id, coalesce(p_claim_id, appointment_claim),
    p_topic, p_reason, trim(p_summary), p_channel, 'open', auth.uid())
  returning id into new_id;

  insert into audit_log (firm_id, actor_id, action, entity_type, entity_id, detail)
  values (target_firm, auth.uid(), 'handoff.recorded', 'handoff', new_id,
          jsonb_build_object('reason', p_reason, 'topic', p_topic, 'channel', p_channel));
  return new_id;
end $$;

-- Records a handoff for a caller or sender whose number is not a
-- policyholder's in the firm. handoff_record stays strict and always needs
-- a policyholder. This one takes the number instead, and stores it as the
-- handoff's contact_phone with the reason unknown_number, so a person can
-- follow up.
--
-- At most one per number per firm per 24 hours, so a wrong number or a
-- flood of spam adds one row a day. Two deliveries that race take an
-- advisory lock on the firm and number, so the second sees the first.
-- Answers:
--   recorded      a handoff was stored
--   recent        one was stored for this number in the last 24 hours
--   known_number  a policyholder in the firm has this number, so nothing
--                 is stored (the normal path applies)
-- The audit row names the reason and the channel, never the number.
create or replace function public.handoff_record_unmatched(
  p_firm_id uuid,
  p_phone   text,
  p_channel public.receipt_channel,
  p_summary text)
returns text
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  new_id uuid;
begin
  perform require_permission(p_firm_id, 'handoffs.create');
  if p_channel is null then
    raise exception 'the channel is required';
  end if;
  if p_phone is null or p_phone !~ '^\+[1-9][0-9]{7,14}$' then
    raise exception 'the number must be in E.164 form';
  end if;
  if exists (select 1 from policyholders where firm_id = p_firm_id and phone = p_phone) then
    return 'known_number';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('handoff_unmatched:' || p_firm_id::text || ':' || p_phone, 0));
  if exists (
    select 1 from handoffs
    where firm_id = p_firm_id and contact_phone = p_phone and created_at > now() - interval '24 hours'
  ) then
    return 'recent';
  end if;

  insert into handoffs (firm_id, policyholder_id, contact_phone, reason, summary, channel, status, created_by)
  values (p_firm_id, null, p_phone, 'unknown_number', trim(p_summary), p_channel, 'open', auth.uid())
  returning id into new_id;

  insert into audit_log (firm_id, actor_id, action, entity_type, entity_id, detail)
  values (p_firm_id, auth.uid(), 'handoff.recorded', 'handoff', new_id,
          jsonb_build_object('reason', 'unknown_number', 'channel', p_channel));
  return 'recorded';
end $$;

-- A person takes an open handoff. Staff who may follow up (handoffs.manage)
-- only. A handoff that is already claimed or closed is refused with VL003.
create or replace function public.handoff_claim(p_handoff_id uuid)
returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  target handoffs%rowtype;
begin
  select * into target from handoffs
  where id = p_handoff_id and is_firm_member(firm_id)
  for update;
  if not found then
    raise exception 'handoff not found' using errcode = 'P0002';
  end if;
  perform require_permission(target.firm_id, 'handoffs.manage');
  if target.status <> 'open' then
    raise exception 'the handoff is already %', target.status using errcode = 'VL003';
  end if;

  update handoffs set status = 'claimed', claimed_by = auth.uid(), claimed_at = now()
  where id = target.id;

  insert into audit_log (firm_id, actor_id, action, entity_type, entity_id, detail)
  values (target.firm_id, auth.uid(), 'handoff.claimed', 'handoff', target.id, '{}'::jsonb);
end $$;

-- Closes an open or claimed handoff. A closed one is refused with VL003.
create or replace function public.handoff_close(p_handoff_id uuid)
returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  target handoffs%rowtype;
begin
  select * into target from handoffs
  where id = p_handoff_id and is_firm_member(firm_id)
  for update;
  if not found then
    raise exception 'handoff not found' using errcode = 'P0002';
  end if;
  perform require_permission(target.firm_id, 'handoffs.manage');
  if target.status = 'closed' then
    raise exception 'the handoff is already closed' using errcode = 'VL003';
  end if;

  update handoffs set status = 'closed', closed_by = auth.uid(), closed_at = now()
  where id = target.id;

  insert into audit_log (firm_id, actor_id, action, entity_type, entity_id, detail)
  values (target.firm_id, auth.uid(), 'handoff.closed', 'handoff', target.id,
          jsonb_build_object('from', target.status));
end $$;

-- ------------------------------------------------------------ conversation state

-- The one policyholder in the firm with this phone number, or null when
-- there is none or more than one. Internal.
create or replace function public.policyholder_by_phone(p_firm_id uuid, p_phone text)
returns uuid
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  found_ids uuid[];
begin
  select array_agg(id) into found_ids from policyholders
  where firm_id = p_firm_id and phone = p_phone;
  if found_ids is null or cardinality(found_ids) <> 1 then
    return null;
  end if;
  return found_ids[1];
end $$;

-- Reads the carried state for the policyholder with this number, or null
-- when there is none or it has expired. It only reads, so it writes no
-- audit row. The caller must hold conversations.record in the firm.
create or replace function public.conversation_state_load(p_firm_id uuid, p_phone text)
returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  holder      uuid;
  found_state jsonb;
begin
  perform require_permission(p_firm_id, 'conversations.record');
  holder := policyholder_by_phone(p_firm_id, p_phone);
  if holder is null then
    return null;
  end if;
  select state || jsonb_build_object('appointment_id', appointment_id) into found_state
  from conversation_states
  where firm_id = p_firm_id and policyholder_id = holder and expires_at > now();
  return found_state;
end $$;

-- Whether one stored completed action has the shape the conversation core
-- writes (CompletedAction in src/agent/prompt.ts, stored by
-- toStoredState in src/channels/sms/records.ts): a known kind, the time it
-- happened, and that kind's own keys and nothing else. Internal.
create or replace function public.conversation_completed_action_valid(p_action jsonb)
returns boolean
language plpgsql immutable as $$
declare
  instant constant text := '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]{5,15}(Z|[+-][0-9]{2}:[0-9]{2})$';
  allowed text[];
  kind    text;
begin
  if p_action is null or jsonb_typeof(p_action) <> 'object' then
    return false;
  end if;
  kind := p_action ->> 'kind';
  if jsonb_typeof(p_action -> 'at') is distinct from 'string' or (p_action ->> 'at') !~ instant then
    return false;
  end if;
  case kind
    when 'confirmed' then
      allowed := array['kind', 'at', 'starts_at'];
      if (p_action ->> 'starts_at') is null or (p_action ->> 'starts_at') !~ instant then return false; end if;
    when 'rescheduled' then
      allowed := array['kind', 'at', 'from_starts_at', 'to_starts_at'];
      if (p_action ->> 'from_starts_at') is null or (p_action ->> 'from_starts_at') !~ instant
         or (p_action ->> 'to_starts_at') is null or (p_action ->> 'to_starts_at') !~ instant then
        return false;
      end if;
    when 'proposal_filed' then
      allowed := array['kind', 'at', 'change', 'requested_starts_at', 'expires_at'];
      if (p_action ->> 'change') is null or (p_action ->> 'change') not in ('move', 'cancel')
         or (p_action ->> 'expires_at') is null or (p_action ->> 'expires_at') !~ instant
         or jsonb_typeof(p_action -> 'requested_starts_at') not in ('null', 'string')
         or ((p_action ->> 'requested_starts_at') is not null and (p_action ->> 'requested_starts_at') !~ instant) then
        return false;
      end if;
    when 'slots_listed' then
      allowed := array['kind', 'at', 'starts_ats'];
      if jsonb_typeof(p_action -> 'starts_ats') is distinct from 'array'
         or jsonb_array_length(p_action -> 'starts_ats') > 9
         or exists (
           select 1 from jsonb_array_elements(p_action -> 'starts_ats') as listed (value)
           where jsonb_typeof(listed.value) <> 'string' or (listed.value #>> '{}') !~ instant) then
        return false;
      end if;
    when 'handed_off' then
      allowed := array['kind', 'at'];
    else
      return false;
  end case;
  return (p_action - allowed) = '{}'::jsonb;
end $$;

-- Stores the carried state for the policyholder with this number. Only the
-- six known keys are accepted, each with its own shape: whole-number
-- counters, at most 9 offered slots, and at most 8 completed actions of the
-- shapes conversation_completed_action_valid allows. The lifetime is held
-- between 5 minutes and 7 days, and the appointment must be the
-- policyholder's own.
create or replace function public.conversation_state_save(
  p_firm_id        uuid,
  p_phone          text,
  p_appointment_id uuid,
  p_state          jsonb,
  p_ttl_minutes    integer)
returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  holder uuid;
begin
  perform require_permission(p_firm_id, 'conversations.record');
  holder := policyholder_by_phone(p_firm_id, p_phone);
  if holder is null then
    raise exception 'policyholder not found' using errcode = 'P0002';
  end if;
  if p_appointment_id is not null and not exists (
    select 1 from appointments a join claims c on c.id = a.claim_id
    where a.id = p_appointment_id and a.firm_id = p_firm_id and c.policyholder_id = holder
  ) then
    raise exception 'appointment not found' using errcode = 'P0002';
  end if;
  if p_state is null or jsonb_typeof(p_state) <> 'object'
     or (p_state - array['turns', 'unclear_turns_in_row', 'turns_without_action', 'tokens_used',
                         'offered_slots', 'completed_actions']) <> '{}'::jsonb then
    raise exception 'the state holds only turns, unclear_turns_in_row, turns_without_action, tokens_used, offered_slots, and completed_actions';
  end if;
  if exists (
       select 1 from unnest(array['turns', 'unclear_turns_in_row', 'turns_without_action', 'tokens_used']) as counter (name)
       where p_state ? counter.name
         and (jsonb_typeof(p_state -> counter.name) <> 'number'
              or (p_state ->> counter.name) !~ '^[0-9]{1,9}$'))
     or (p_state ? 'turns_without_action' and (p_state ->> 'turns_without_action') ~ '^[0-9]{1,9}$'
         and (p_state ->> 'turns_without_action')::integer > 100) then
    raise exception 'the state counters must be whole numbers of 0 or more, and turns_without_action at most 100';
  end if;
  if p_state ? 'offered_slots' and (
       jsonb_typeof(p_state -> 'offered_slots') <> 'array'
       or jsonb_array_length(p_state -> 'offered_slots') > 9) then
    raise exception 'offered_slots must be a list of at most 9 slots';
  end if;
  if p_state ? 'completed_actions' and (
       jsonb_typeof(p_state -> 'completed_actions') <> 'array'
       or jsonb_array_length(p_state -> 'completed_actions') > 8
       or exists (
         select 1 from jsonb_array_elements(p_state -> 'completed_actions') as stored (action)
         where not conversation_completed_action_valid(stored.action))) then
    raise exception 'completed_actions must be a list of at most 8 actions, each of a known shape';
  end if;

  insert into conversation_states (firm_id, policyholder_id, appointment_id, state, expires_at, updated_at)
  values (p_firm_id, holder, p_appointment_id, p_state,
          now() + make_interval(mins => least(greatest(coalesce(p_ttl_minutes, 0), 5), 10080)), now())
  on conflict (firm_id, policyholder_id) do update
  set appointment_id = excluded.appointment_id,
      state = excluded.state,
      expires_at = excluded.expires_at,
      updated_at = excluded.updated_at;

  insert into audit_log (firm_id, actor_id, action, entity_type, entity_id, detail)
  values (p_firm_id, auth.uid(), 'conversation_state.saved', 'policyholder', holder,
          jsonb_build_object('turns', p_state -> 'turns',
                             'unclear_turns_in_row', p_state -> 'unclear_turns_in_row'));
end $$;

-- ------------------------------------------------------------ inbound events

-- Claims an inbound webhook event for this firm before any work is done.
-- Returns 'claimed' when the caller should process it, 'duplicate' when it
-- was already completed (or given up after 5 attempts), and 'in_progress'
-- when another delivery claimed it less than 2 minutes ago. A claim older
-- than that is taken over, which covers a turn that died partway.
create or replace function public.inbound_event_claim(
  p_firm_id  uuid,
  p_event_id text,
  p_channel  public.receipt_channel)
returns text
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  existing inbound_events%rowtype;
  inserted integer;
begin
  perform require_permission(p_firm_id, 'conversations.record');
  if p_channel is null then
    raise exception 'the channel is required';
  end if;

  insert into inbound_events (firm_id, event_id, channel)
  values (p_firm_id, p_event_id, p_channel)
  on conflict (firm_id, event_id) do nothing;
  get diagnostics inserted = row_count;
  if inserted = 1 then
    insert into audit_log (firm_id, actor_id, action, entity_type, entity_id, detail)
    values (p_firm_id, auth.uid(), 'inbound_event.claimed', 'inbound_event', null,
            jsonb_build_object('event_id', p_event_id, 'channel', p_channel, 'attempt', 1));
    return 'claimed';
  end if;

  select * into existing from inbound_events
  where firm_id = p_firm_id and event_id = p_event_id
  for update;
  if existing.status = 'completed' or existing.attempts >= 5 then
    return 'duplicate';
  end if;
  if existing.claimed_at > now() - interval '2 minutes' then
    return 'in_progress';
  end if;

  update inbound_events set attempts = attempts + 1, claimed_at = now()
  where firm_id = p_firm_id and event_id = p_event_id;
  insert into audit_log (firm_id, actor_id, action, entity_type, entity_id, detail)
  values (p_firm_id, auth.uid(), 'inbound_event.claimed', 'inbound_event', null,
          jsonb_build_object('event_id', p_event_id, 'channel', p_channel,
                             'attempt', existing.attempts + 1));
  return 'claimed';
end $$;

-- Marks a claimed event completed, with the turn's outcome. A missing or
-- already completed event is refused with P0002.
create or replace function public.inbound_event_complete(
  p_firm_id  uuid,
  p_event_id text,
  p_outcome  text)
returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform require_permission(p_firm_id, 'conversations.record');
  update inbound_events
  set status = 'completed', completed_at = now(), outcome = p_outcome
  where firm_id = p_firm_id and event_id = p_event_id and status = 'processing';
  if not found then
    raise exception 'inbound event not found' using errcode = 'P0002';
  end if;
  insert into audit_log (firm_id, actor_id, action, entity_type, entity_id, detail)
  values (p_firm_id, auth.uid(), 'inbound_event.completed', 'inbound_event', null,
          jsonb_build_object('event_id', p_event_id, 'outcome', p_outcome));
end $$;

-- ------------------------------------------------------------ channel conversations

-- Records that this firm's channel handled a Twilio conversation, or that
-- it saw it again. The caller is the firm's agent, and the firm is the one
-- its channel routed the message or call to. The policyholder is looked up
-- from the number, when one policyholder in the firm has it. Answers:
--   recorded  the conversation is new for this firm (audited)
--   seen      it was already recorded for this firm, and last_seen_at moves
--             on (not audited, since a conversation can carry many
--             messages)
-- A conversation already recorded for another firm is refused with VL004.
-- The error says only that, never which firm.
create or replace function public.channel_conversation_record(
  p_firm_id         uuid,
  p_conversation_id text,
  p_channel         public.receipt_channel,
  p_phone           text,
  p_call_sid        text)
returns text
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  holder   uuid;
  inserted integer;
begin
  perform require_permission(p_firm_id, 'channel_conversations.record');
  if p_channel is null then
    raise exception 'the channel is required';
  end if;
  if p_conversation_id is null or p_conversation_id !~ '^[A-Za-z0-9_.:-]{1,128}$' then
    raise exception 'the conversation id is malformed';
  end if;
  if exists (
    select 1 from channel_conversations
    where conversation_id = p_conversation_id and firm_id <> p_firm_id
  ) then
    raise exception 'the conversation is recorded for another firm' using errcode = 'VL004';
  end if;
  holder := case when p_phone is null then null else policyholder_by_phone(p_firm_id, p_phone) end;

  begin
    insert into channel_conversations (firm_id, conversation_id, channel, policyholder_id, call_sid)
    values (p_firm_id, p_conversation_id, p_channel, holder, p_call_sid)
    on conflict (firm_id, conversation_id) do nothing;
    get diagnostics inserted = row_count;
  exception when unique_violation then
    -- Another firm recorded the same id between the check above and here.
    raise exception 'the conversation is recorded for another firm' using errcode = 'VL004';
  end;

  if inserted = 1 then
    insert into audit_log (firm_id, actor_id, action, entity_type, entity_id, detail)
    values (p_firm_id, auth.uid(), 'channel_conversation.recorded', 'channel_conversation', null,
            jsonb_build_object('conversation_id', p_conversation_id, 'channel', p_channel,
                               'policyholder_known', holder is not null));
    return 'recorded';
  end if;

  update channel_conversations
  set last_seen_at = greatest(now(), first_seen_at),
      policyholder_id = coalesce(policyholder_id, holder),
      call_sid = coalesce(call_sid, case when channel = 'voice' then p_call_sid end)
  where firm_id = p_firm_id and conversation_id = p_conversation_id;
  return 'seen';
end $$;

-- ------------------------------------------------------------ intelligence events

-- Stores one Conversation Intelligence result for a conversation this
-- firm's channels handled. The Worker found the firm by looking the
-- conversation up in channel_conversations under each firm's agent session,
-- and calls this as the firm whose agent found it. The conversation must be
-- this firm's, or the call is refused with P0002. Answers 'recorded', or
-- 'duplicate' when the firm already holds an event with this key.
create or replace function public.intelligence_event_record(
  p_firm_id         uuid,
  p_conversation_id text,
  p_event_key       text,
  p_operator_name   text,
  p_sentiment_label text,
  p_sentiment_score double precision,
  p_summary         text,
  p_payload         jsonb)
returns text
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  new_id uuid;
begin
  perform require_permission(p_firm_id, 'intelligence_events.record');
  if not exists (
    select 1 from channel_conversations
    where firm_id = p_firm_id and conversation_id = p_conversation_id
  ) then
    raise exception 'conversation not found' using errcode = 'P0002';
  end if;

  insert into intelligence_events (
    firm_id, conversation_id, event_key, operator_name, sentiment_label, sentiment_score,
    summary, payload, recorded_by)
  values (
    p_firm_id, p_conversation_id, p_event_key, p_operator_name, p_sentiment_label, p_sentiment_score,
    p_summary, p_payload, auth.uid())
  on conflict (firm_id, event_key) do nothing
  returning id into new_id;
  if new_id is null then
    return 'duplicate';
  end if;

  insert into audit_log (firm_id, actor_id, action, entity_type, entity_id, detail)
  values (p_firm_id, auth.uid(), 'intelligence_event.recorded', 'intelligence_event', new_id,
          jsonb_build_object('operator_name', p_operator_name, 'sentiment_label', p_sentiment_label,
                             'has_summary', p_summary is not null));
  return 'recorded';
end $$;

-- ------------------------------------------------------------ firm_policy_update

-- Replaces the firm's scheduling policy. Admins only (policies.update).
-- The CHECK constraints on firm_policies refuse the fixed limits with
-- 23514: an expiry default of approve, or a person-only list that leaves
-- out coverage, claim value, liability, or payment.
create or replace function public.firm_policy_update(
  p_firm_id                  uuid,
  p_inspection_deadline_days integer,
  p_business_hours_start     time,
  p_business_hours_end       time,
  p_weekends_allowed         boolean,
  p_adjuster_change_allowed  boolean,
  p_quiet_hours_start        time,
  p_quiet_hours_end          time,
  p_proposal_expiry_minutes  integer,
  p_expiry_outcome           public.proposal_decision,
  p_person_only_topics       public.request_topic[])
returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  before_row firm_policies%rowtype;
begin
  perform require_permission(p_firm_id, 'policies.update');
  select * into before_row from firm_policies where firm_id = p_firm_id for update;
  if not found then
    raise exception 'policy not found' using errcode = 'P0002';
  end if;

  update firm_policies set
    inspection_deadline_days = p_inspection_deadline_days,
    business_hours_start     = p_business_hours_start,
    business_hours_end       = p_business_hours_end,
    weekends_allowed         = p_weekends_allowed,
    adjuster_change_allowed  = p_adjuster_change_allowed,
    quiet_hours_start        = p_quiet_hours_start,
    quiet_hours_end          = p_quiet_hours_end,
    proposal_expiry_minutes  = p_proposal_expiry_minutes,
    expiry_outcome           = p_expiry_outcome,
    person_only_topics       = p_person_only_topics,
    updated_at               = now()
  where firm_id = p_firm_id;

  insert into audit_log (firm_id, actor_id, action, entity_type, entity_id, detail)
  values (p_firm_id, auth.uid(), 'policy.updated', 'firm_policy', p_firm_id,
          jsonb_build_object('before', to_jsonb(before_row) - 'firm_id' - 'updated_at'));
end $$;

-- ------------------------------------------------------------ table_security_report

-- Lists every table in the public schema with whether RLS is enabled and
-- which privileges other than SELECT the API roles hold on it. The
-- isolation suite reads it to prove that every table has RLS and that no
-- API role can write a table directly. Read only and service role only.
create or replace function public.table_security_report()
returns table (table_name text, rls_enabled boolean, api_privileges text[])
language sql stable security definer set search_path = public, pg_temp as $$
  select
    c.relname::text,
    c.relrowsecurity,
    array(
      select api_role || ':' || privilege
      from unnest(array['anon', 'authenticated']) as api_role,
           unnest(array['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES',
                         'TRIGGER', 'MAINTAIN']) as privilege
      where case
        when privilege in ('INSERT', 'UPDATE', 'REFERENCES')
          then has_any_column_privilege(api_role, c.oid, privilege)
        else has_table_privilege(api_role, c.oid, privilege)
      end
      order by 1
    )
  from pg_class c
  where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p')
  order by c.relname
$$;

-- ------------------------------------------------------------ firm_wipe

-- The reset primitive. It clears every firm-scoped row so the seed engine
-- can rebuild the baseline. Firms survive (the seed matches them by slug),
-- and so do auth users (matched by email). Service role only.
create or replace function public.firm_wipe()
returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  -- Explicit WHERE clauses: the API session loads pg-safeupdate, which
  -- refuses a bare DELETE even inside a SECURITY DEFINER function.
  -- Children go before parents.
  delete from receipts            where id is not null;
  delete from intelligence_events where id is not null;
  delete from channel_conversations where firm_id is not null;
  delete from handoffs            where id is not null;
  delete from conversation_states where firm_id is not null;
  delete from inbound_events      where firm_id is not null;
  delete from proposals           where id is not null;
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
