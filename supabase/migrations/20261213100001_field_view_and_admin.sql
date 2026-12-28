-- The adjusters' day view, the firm admin pages, the reminder settings on
-- the Policies page, and a guidance check in appointment_reschedule.
--
-- This migration adds functions, two permissions, and audit actions, and
-- redefines appointment_reschedule with one more check. It restates the
-- audit action list and the permission list in full, as the earlier
-- migrations do. The storm rescheduling and service operator migrations
-- that follow use the actions and permissions listed here.
--
-- Where each rule is enforced:
--
--   who changes offices, territories,     firm.administer, admins only, checked
--   coverage, and memberships             by require_permission in each function
--   the firm keeps an active admin        membership_update refuses a change that
--                                         would leave no active admin (VL013)
--   agent accounts stay agent accounts    membership_update refuses to change an
--                                         agent membership or to make one (P0001)
--   at most 25 offices and 100            office_save and territory_save (23514)
--   territories per firm
--   reminder settings stay in range       the CHECKs on firm_policies, which
--                                         firm_reminder_settings_update meets
--   published guidance, for the agent     appointment_reschedule refuses a slot
--                                         that breaks active guidance when the
--                                         caller is the firm's agent (VL010)
--
-- Error codes added here:
--   VL010  the slot breaks the firm's published guidance (the hint names the kind)
--   VL013  the change would leave the firm with no active admin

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
  'storm_batch.started', 'storm_batch.stopped', 'storm_batch.completed'
));

-- ------------------------------------------------------------ permissions

-- firm.administer   offices, territories, coverage, and memberships (admins)
-- storm.reschedule  preview and run a storm rescheduling batch (admins and
--                   supervisors), used by the next migration
-- The agent's limit is unchanged, so neither can ever be given to it.
alter table public.role_permissions drop constraint role_permissions_permission_check;
alter table public.role_permissions add constraint role_permissions_permission_check check (permission in (
  'claims.create', 'appointments.book', 'appointments.reschedule', 'appointments.confirm',
  'appointments.complete', 'appointments.cancel', 'proposals.create', 'proposals.decide',
  'policies.update', 'handoffs.create', 'handoffs.manage', 'receipts.create', 'conversations.record',
  'channel_conversations.record', 'intelligence_events.record',
  'supervision_flags.record', 'supervision.flag', 'supervision.rule', 'guidance.publish',
  'reminders.manage', 'contacts.opt_out', 'reminders.record',
  'firm.administer', 'storm.reschedule'
));

insert into public.role_permissions (role, permission) values
  ('admin',      'firm.administer'),
  ('admin',      'storm.reschedule'),
  ('supervisor', 'storm.reschedule');

-- ------------------------------------------------------------ firm policy

-- How many visits one adjuster takes in a day, which storm rescheduling
-- keeps to. The service role sets it, and the Policies page shows it.
alter table public.firm_policies
  add column adjuster_daily_visits integer not null default 6 check (adjuster_daily_visits between 1 and 12);

-- ------------------------------------------------------------ the day view

-- Who or what changed the given appointments, newest first, for any of the
-- firm's staff. The audit trail itself stays readable by admins only. This
-- returns the action, the actor's display name, and whether the actor was a
-- person, the assistant, or a scheduled job, and never the row's detail,
-- except whether a storm batch made the move. Rows from the last 14 days,
-- at most 500. The agent gets nothing.
create or replace function public.appointment_changes(p_appointment_ids uuid[])
returns table (
  appointment_id uuid,
  action         text,
  actor_name     text,
  actor_kind     text,
  storm_batch    boolean,
  changed_at     timestamptz)
language sql stable security definer set search_path = public, pg_temp as $$
  select
    case when l.entity_type = 'appointment' then l.entity_id else (l.detail ->> 'appointment_id')::uuid end,
    l.action,
    case when l.actor_id is null then null else coalesce(m.display_name, 'A former member of the firm') end,
    case when l.actor_id is null then 'job' when m.role = 'agent' then 'assistant' else 'person' end,
    l.detail ? 'storm_batch_id',
    l.created_at
  from audit_log l
  left join memberships m on m.firm_id = l.firm_id and m.user_id = l.actor_id
  where has_firm_role(l.firm_id, array['admin', 'supervisor', 'adjuster', 'viewer']::public.member_role[])
    and l.created_at >= now() - interval '14 days'
    and (
      (l.entity_type = 'appointment' and l.entity_id = any (coalesce(p_appointment_ids, array[]::uuid[])))
      or (l.entity_type = 'proposal'
          and l.detail ->> 'appointment_id' ~ '^[0-9a-f-]{36}$'
          and (l.detail ->> 'appointment_id')::uuid = any (coalesce(p_appointment_ids, array[]::uuid[])))
    )
  order by l.created_at desc, l.id desc
  limit 500
$$;

-- ------------------------------------------------------------ guidance check

-- Which active guidance a slot breaks for an appointment, or null. The
-- TypeScript twin is slotGuardFor in src/supervision/guidance.ts: a slot
-- for an appointment with a contractor must sit inside one of the
-- contractor's weekly windows on the same firm-local day, and a slot must
-- start at least the minimum notice from now. A contractor with no windows
-- on file fits no slot. Internal.
create or replace function public.guidance_refusal(
  target      public.appointments,
  p_starts_at timestamptz,
  p_ends_at   timestamptz)
returns text
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  zone        text;
  entry       guidance_entries%rowtype;
  local_start timestamp;
  local_end   timestamp;
begin
  select time_zone into zone from firms where id = target.firm_id;
  local_start := p_starts_at at time zone zone;
  local_end := p_ends_at at time zone zone;
  for entry in
    select * from guidance_entries where firm_id = target.firm_id and status = 'active' order by kind
  loop
    if entry.kind = 'contractor_availability'
       and target.contractor_phone is not null
       and target.kind::text = entry.parameters ->> 'appointment_kind'
       and (local_start::date <> local_end::date or not exists (
         select 1 from contractor_availability w
         where w.firm_id = target.firm_id and w.contractor_phone = target.contractor_phone
           and w.weekday = extract(isodow from local_start)
           and w.starts_at <= local_start::time and local_end::time <= w.ends_at)) then
      return 'contractor_availability';
    end if;
    if entry.kind = 'minimum_notice'
       and p_starts_at < now() + make_interval(hours => (entry.parameters ->> 'hours')::integer) then
      return 'minimum_notice';
    end if;
  end loop;
  return null;
end $$;

-- appointment_reschedule, as before, with one more check: when the caller
-- is the firm's agent account, a slot that breaks the firm's active
-- guidance is refused with VL010 and the kind as the hint. The agent's
-- tools already keep to guidance, so this is the database's backstop for
-- it. Staff bookings are unchanged: a person can still book any time.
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

-- ------------------------------------------------------------ offices

-- Creates an office (no id) or renames one. Admins only. A firm holds at
-- most 25 offices. Names are unique in the firm (23505 otherwise).
-- Returns the office's id.
create or replace function public.office_save(p_firm_id uuid, p_office_id uuid, p_name text)
returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  saved_id uuid;
  before_name text;
begin
  perform require_permission(p_firm_id, 'firm.administer');
  if p_name is null or length(trim(p_name)) not between 1 and 80 then
    raise exception 'an office name of 1 to 80 characters is required' using errcode = '23514';
  end if;
  if p_office_id is null then
    if (select count(*) from offices where firm_id = p_firm_id) >= 25 then
      raise exception 'a firm holds at most 25 offices' using errcode = '23514', hint = 'office_limit';
    end if;
    insert into offices (firm_id, name) values (p_firm_id, trim(p_name)) returning id into saved_id;
  else
    select name into before_name from offices where id = p_office_id and firm_id = p_firm_id for update;
    if not found then
      raise exception 'office not found' using errcode = 'P0002';
    end if;
    update offices set name = trim(p_name) where id = p_office_id returning id into saved_id;
  end if;
  insert into audit_log (firm_id, actor_id, action, entity_type, entity_id, detail)
  values (p_firm_id, auth.uid(), 'office.saved', 'office', saved_id,
          jsonb_build_object('name', trim(p_name), 'before', before_name));
  return saved_id;
end $$;

-- ------------------------------------------------------------ territories

-- Creates a territory (no id) or changes one: its office, name, and postal
-- codes. Admins only. The codes are five digits each, 1 to 200 of them,
-- held by the CHECK on territories. A firm holds at most 100 territories.
-- Returns the territory's id.
create or replace function public.territory_save(
  p_firm_id      uuid,
  p_territory_id uuid,
  p_office_id    uuid,
  p_name         text,
  p_postal_codes text[])
returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  saved_id uuid;
  codes    text[];
begin
  perform require_permission(p_firm_id, 'firm.administer');
  if not exists (select 1 from offices where id = p_office_id and firm_id = p_firm_id) then
    raise exception 'office not found' using errcode = 'P0002';
  end if;
  if p_name is null or length(trim(p_name)) not between 1 and 80 then
    raise exception 'a territory name of 1 to 80 characters is required' using errcode = '23514';
  end if;
  select coalesce(array_agg(distinct trim(code) order by trim(code)), array[]::text[]) into codes
  from unnest(coalesce(p_postal_codes, array[]::text[])) as code
  where trim(code) <> '';
  if p_territory_id is null then
    if (select count(*) from territories where firm_id = p_firm_id) >= 100 then
      raise exception 'a firm holds at most 100 territories' using errcode = '23514', hint = 'territory_limit';
    end if;
    insert into territories (firm_id, office_id, name, postal_codes)
    values (p_firm_id, p_office_id, trim(p_name), codes)
    returning id into saved_id;
  else
    perform 1 from territories where id = p_territory_id and firm_id = p_firm_id for update;
    if not found then
      raise exception 'territory not found' using errcode = 'P0002';
    end if;
    update territories set office_id = p_office_id, name = trim(p_name), postal_codes = codes
    where id = p_territory_id
    returning id into saved_id;
  end if;
  insert into audit_log (firm_id, actor_id, action, entity_type, entity_id, detail)
  values (p_firm_id, auth.uid(), 'territory.saved', 'territory', saved_id,
          jsonb_build_object('name', trim(p_name), 'postal_codes', to_jsonb(codes)));
  return saved_id;
end $$;

-- Sets which adjusters cover a territory, replacing the list. Admins only.
-- Every id must be an active adjuster of the firm.
create or replace function public.territory_coverage_set(p_territory_id uuid, p_adjuster_ids uuid[])
returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  target territories%rowtype;
  wanted uuid[];
begin
  select * into target from territories where id = p_territory_id and is_firm_member(firm_id) for update;
  if not found then
    raise exception 'territory not found' using errcode = 'P0002';
  end if;
  perform require_permission(target.firm_id, 'firm.administer');
  select coalesce(array_agg(distinct id), array[]::uuid[]) into wanted
  from unnest(coalesce(p_adjuster_ids, array[]::uuid[])) as id;
  if exists (select 1 from unnest(wanted) as id where not is_active_adjuster(target.firm_id, id)) then
    raise exception 'adjuster not found' using errcode = 'P0002';
  end if;
  delete from territory_adjusters where territory_id = target.id and not (adjuster_id = any (wanted));
  insert into territory_adjusters (firm_id, territory_id, adjuster_id)
  select target.firm_id, target.id, id from unnest(wanted) as id
  on conflict do nothing;
  insert into audit_log (firm_id, actor_id, action, entity_type, entity_id, detail)
  values (target.firm_id, auth.uid(), 'territory.coverage_set', 'territory', target.id,
          jsonb_build_object('adjuster_ids', to_jsonb(wanted)));
end $$;

-- ------------------------------------------------------------ memberships

-- Changes an existing person's role, office, or whether they're active.
-- Admins only. Invitations aren't here: people are added by the service
-- role. Refused:
--   P0001  changing the firm's agent account, or making anyone an agent
--   VL013  a change that leaves the firm with no active admin, such as the
--          last admin removing their own admin role or deactivating
--          themselves
--   23514  an adjuster without an office (memberships_adjuster_has_office)
create or replace function public.membership_update(
  p_membership_id uuid,
  p_role          public.member_role,
  p_office_id     uuid,
  p_active        boolean)
returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  target memberships%rowtype;
begin
  select * into target from memberships where id = p_membership_id and is_firm_member(firm_id) for update;
  if not found then
    raise exception 'membership not found' using errcode = 'P0002';
  end if;
  perform require_permission(target.firm_id, 'firm.administer');
  if p_role is null or p_active is null then
    raise exception 'a role and whether the person is active are required';
  end if;
  if target.role = 'agent' or p_role = 'agent' then
    raise exception 'the assistant''s account is set up by the service role and cannot change here'
      using hint = 'agent_account';
  end if;
  if p_office_id is not null and not exists (
    select 1 from offices where id = p_office_id and firm_id = target.firm_id
  ) then
    raise exception 'office not found' using errcode = 'P0002';
  end if;
  -- Lock the firm's admins so two admins demoting each other at once can't
  -- both pass the check below.
  perform 1 from memberships where firm_id = target.firm_id and role = 'admin' and active for update;
  if target.role = 'admin' and target.active and (p_role <> 'admin' or not p_active)
     and not exists (
       select 1 from memberships
       where firm_id = target.firm_id and role = 'admin' and active and id <> target.id
     ) then
    raise exception 'the firm must keep at least one active admin' using errcode = 'VL013', hint = 'last_admin';
  end if;

  update memberships
  set role = p_role,
      office_id = case when p_role = 'adjuster' then coalesce(p_office_id, office_id) else p_office_id end,
      active = p_active
  where id = target.id;

  insert into audit_log (firm_id, actor_id, action, entity_type, entity_id, detail)
  values (target.firm_id, auth.uid(), 'membership.updated', 'membership', target.id,
          jsonb_build_object(
            'before', jsonb_build_object('role', target.role, 'office_id', target.office_id, 'active', target.active),
            'after', jsonb_build_object('role', p_role, 'office_id', p_office_id, 'active', p_active)));
end $$;

-- ------------------------------------------------------------ reminder settings

-- Changes the firm's reminder settings. Admins only (policies.update). The
-- CHECKs on firm_policies hold the ranges and refuse with 23514: lead time
-- 2 to 168 hours, minimum lead 1 to 48 hours and below the lead time,
-- attempts 1 to 5, retry spacing 30 to 1,440 minutes, and one or two
-- channels. The fixed contact hours aren't a setting.
create or replace function public.firm_reminder_settings_update(
  p_firm_id         uuid,
  p_enabled         boolean,
  p_lead_hours      integer,
  p_min_lead_hours  integer,
  p_max_attempts    integer,
  p_retry_minutes   integer,
  p_channels        public.receipt_channel[])
returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  before_row firm_policies%rowtype;
  channels   public.receipt_channel[];
begin
  perform require_permission(p_firm_id, 'policies.update');
  select * into before_row from firm_policies where firm_id = p_firm_id for update;
  if not found then
    raise exception 'policy not found' using errcode = 'P0002';
  end if;
  select coalesce(array_agg(distinct channel order by channel), array[]::public.receipt_channel[]) into channels
  from unnest(coalesce(p_channels, array[]::public.receipt_channel[])) as channel;

  update firm_policies set
    reminders_enabled       = p_enabled,
    reminder_lead_hours     = p_lead_hours,
    reminder_min_lead_hours = p_min_lead_hours,
    reminder_max_attempts   = p_max_attempts,
    reminder_retry_minutes  = p_retry_minutes,
    reminder_channels       = channels,
    updated_at              = now()
  where firm_id = p_firm_id;

  insert into audit_log (firm_id, actor_id, action, entity_type, entity_id, detail)
  values (p_firm_id, auth.uid(), 'policy.reminders_updated', 'firm_policy', p_firm_id,
          jsonb_build_object('before', jsonb_build_object(
            'reminders_enabled', before_row.reminders_enabled,
            'reminder_lead_hours', before_row.reminder_lead_hours,
            'reminder_min_lead_hours', before_row.reminder_min_lead_hours,
            'reminder_max_attempts', before_row.reminder_max_attempts,
            'reminder_retry_minutes', before_row.reminder_retry_minutes,
            'reminder_channels', to_jsonb(before_row.reminder_channels))));
end $$;

-- ------------------------------------------------------------ grants

revoke execute on function public.appointment_changes(uuid[]) from public, anon;
revoke execute on function public.guidance_refusal(public.appointments, timestamptz, timestamptz) from public, anon, authenticated;
revoke execute on function public.appointment_reschedule(uuid, timestamptz, timestamptz, uuid) from public, anon;
revoke execute on function public.office_save(uuid, uuid, text) from public, anon;
revoke execute on function public.territory_save(uuid, uuid, uuid, text, text[]) from public, anon;
revoke execute on function public.territory_coverage_set(uuid, uuid[]) from public, anon;
revoke execute on function public.membership_update(uuid, public.member_role, uuid, boolean) from public, anon;
revoke execute on function public.firm_reminder_settings_update(uuid, boolean, integer, integer, integer, integer, public.receipt_channel[])
  from public, anon;

grant execute on function public.appointment_changes(uuid[]) to authenticated, service_role;
grant execute on function public.appointment_reschedule(uuid, timestamptz, timestamptz, uuid) to authenticated, service_role;
grant execute on function public.office_save(uuid, uuid, text) to authenticated, service_role;
grant execute on function public.territory_save(uuid, uuid, uuid, text, text[]) to authenticated, service_role;
grant execute on function public.territory_coverage_set(uuid, uuid[]) to authenticated, service_role;
grant execute on function public.membership_update(uuid, public.member_role, uuid, boolean) to authenticated, service_role;
grant execute on function public.firm_reminder_settings_update(uuid, boolean, integer, integer, integer, integer, public.receipt_channel[])
  to authenticated, service_role;
