-- A visit can't be moved to a time that has passed, and a request to move
-- one is decided before the time it asks for.
--
-- 1. appointment_reschedule and proposal_create refuse a start time that has
--    already passed, for the agent and for staff. The firm's rules check the
--    weekday and the hours, never whether the time is still ahead.
-- 2. A proposal to move an inspection has a deadline no later than the time
--    it asks for. The deadline used to come from the firm's setting alone, so
--    a supervisor could approve a time after it had passed. Proposals that
--    are waiting now get the same limit.
--
-- appointment_book still takes a past time, so staff can record an inspection
-- that already happened.
--
-- No earlier migration is edited. appointment_reschedule is restated in full
-- from 20261213100001_field_view_and_admin.sql, and proposal_create from
-- 20261224140001_stale_approvals_and_signed_nonce.sql.

-- Raises P0001 when a slot starts now or earlier.
create or replace function public.require_future_start(p_starts_at timestamptz)
returns void
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  if p_starts_at <= now() then
    raise exception 'the new start time has already passed';
  end if;
end $$;

revoke all on function public.require_future_start(timestamptz) from public, anon, authenticated;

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
  broken   text;
begin
  target := appointment_for_caller(p_appointment_id);
  perform require_permission(target.firm_id, 'appointments.reschedule');
  if target.status not in ('scheduled', 'confirmed') then
    raise exception 'a % appointment cannot be rescheduled', target.status;
  end if;
  perform require_valid_slot(p_starts_at, p_ends_at);
  perform require_future_start(p_starts_at);
  adjuster := coalesce(p_adjuster_id, target.adjuster_id);
  perform require_active_adjuster(target.firm_id, adjuster);

  if has_firm_role(target.firm_id, array['agent']::public.member_role[]) then
    broken := guidance_refusal(target, p_starts_at, p_ends_at);
    if broken is not null then
      raise exception 'the slot breaks the firm''s published guidance (%)', broken
        using errcode = 'VL010', hint = broken;
    end if;
  end if;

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
    perform require_future_start(p_starts_at);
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
    -- least ignores the null start of a cancellation.
    least(now() + make_interval(mins => policy.proposal_expiry_minutes), p_starts_at),
    policy.expiry_outcome, auth.uid())
  returning id into new_id;

  insert into audit_log (firm_id, actor_id, action, entity_type, entity_id, detail)
  values (target.firm_id, auth.uid(), 'proposal.created', 'proposal', new_id,
          jsonb_build_object('appointment_id', target.id, 'change', p_change,
                             'rules', to_jsonb(rules), 'recommendation', p_recommendation,
                             'default_outcome', policy.expiry_outcome));
  return new_id;
end $$;

update public.proposals
set expires_at = requested_starts_at
where status = 'pending' and change = 'move' and expires_at > requested_starts_at;
