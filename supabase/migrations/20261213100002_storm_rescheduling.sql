-- Storm rescheduling: a supervisor or an admin picks a date range and a
-- territory a storm hit, previews the inspections it affects with a new
-- time proposed for each, and starts a batch that moves them. Nothing
-- moves until the person starts the batch from the preview, and the batch
-- moves visits in steps the person runs, so it can be stopped part way.
-- docs/storm-rescheduling.md describes the flow.
--
-- Where each rule is enforced:
--
--   who may preview, start, run, or stop   storm.reschedule (admins and supervisors)
--   the preview is what starts             storm_batch_start recomputes the plan
--                                          and refuses with VL011 when it differs
--                                          from the preview's fingerprint
--   one batch at a time per firm           a partial unique index on running batches
--   every scheduling rule                  each move goes through appointment_reschedule,
--                                          as the person running the batch. A move it
--                                          refuses as outside policy becomes a proposal
--                                          through proposal_create. Anything else is
--                                          listed as not moved with its reason
--   adjuster capacity                      the plan keeps each adjuster to the firm's
--                                          adjuster_daily_visits on each day
--   the order                              nearest inspection deadline first, then the
--                                          earliest current time, then the id
--   telling policyholders                  a moved visit gets a reminder for its new
--                                          time on each of the firm's channels, due at
--                                          once, which reminders_release sends only with
--                                          consent and inside the contact and quiet hours
--   one firm                               every lookup is scoped to the caller's firm,
--                                          and another firm's territory or batch reads
--                                          as missing (P0002)
--
-- Error codes added here:
--   VL011  the affected inspections or their proposed times changed since the preview
--   VL012  a storm batch is already running in the firm, or this batch isn't running

-- ------------------------------------------------------------ tables

-- One batch: the territory and dates, who started it and when, where it is,
-- and its counts. status: running, stopped (a person stopped it), or
-- completed (every item was tried).
create table public.storm_batches (
  id           uuid primary key default gen_random_uuid(),
  firm_id      uuid not null references public.firms (id) on delete cascade,
  territory_id uuid not null,
  range_start  date not null,
  range_end    date not null,
  ordering     text not null default 'deadline_first' check (ordering = 'deadline_first'),
  status       text not null default 'running' check (status in ('running', 'stopped', 'completed')),
  planned      integer not null check (planned between 1 and 200),
  moved        integer not null default 0 check (moved >= 0),
  proposed     integer not null default 0 check (proposed >= 0),
  not_moved    integer not null default 0 check (not_moved >= 0),
  started_by   uuid not null references auth.users (id),
  started_at   timestamptz not null default now(),
  stopped_by   uuid references auth.users (id),
  finished_at  timestamptz,
  unique (id, firm_id),
  foreign key (territory_id, firm_id) references public.territories (id, firm_id) on delete cascade,
  constraint storm_batches_range check (range_end >= range_start and range_end <= range_start + 13),
  constraint storm_batches_counts check (moved + proposed + not_moved <= planned),
  constraint storm_batches_finished_shape check ((status = 'running') = (finished_at is null))
);

create unique index storm_batches_one_running_idx on public.storm_batches (firm_id) where status = 'running';
create index storm_batches_firm_started_idx on public.storm_batches (firm_id, started_at desc);

-- One inspection in a batch, in the order the batch tries them, with the
-- time it had and the time proposed for it. result: waiting, moved,
-- proposed (filed for a supervisor), or not_moved with a reason.
create table public.storm_batch_items (
  id                 uuid primary key default gen_random_uuid(),
  firm_id            uuid not null references public.firms (id) on delete cascade,
  batch_id           uuid not null,
  appointment_id     uuid not null,
  position           integer not null check (position between 1 and 200),
  adjuster_id        uuid not null,
  original_starts_at timestamptz not null,
  original_ends_at   timestamptz not null,
  proposed_starts_at timestamptz,
  proposed_ends_at   timestamptz,
  expected           text not null check (expected in ('within_policy', 'needs_approval', 'no_open_time', 'proposal_pending')),
  result             text not null default 'waiting' check (result in ('waiting', 'moved', 'proposed', 'not_moved')),
  reason             text check (reason ~ '^[a-z0-9_]{1,40}$'),
  proposal_id        uuid,
  processed_at       timestamptz,
  unique (batch_id, position),
  unique (batch_id, appointment_id),
  foreign key (batch_id, firm_id) references public.storm_batches (id, firm_id) on delete cascade,
  foreign key (appointment_id, firm_id) references public.appointments (id, firm_id) on delete cascade,
  foreign key (proposal_id, firm_id) references public.proposals (id, firm_id) on delete set null (proposal_id),
  constraint storm_batch_items_slot_shape check ((proposed_starts_at is null) = (proposed_ends_at is null)),
  constraint storm_batch_items_result_shape check (
    (result = 'waiting') = (processed_at is null)
    and (result <> 'not_moved' or reason is not null)
    and (result <> 'proposed' or proposal_id is not null)
  )
);

-- A reminder made to tell a policyholder about a storm move names its batch.
alter table public.reminders
  add column storm_batch_id uuid references public.storm_batches (id) on delete set null;

-- ------------------------------------------------------------ row-level security

alter table public.storm_batches     enable row level security;
alter table public.storm_batch_items enable row level security;

-- The people who run storm batches read them: the firm's admins and
-- supervisors. The TypeScript twin is STORM_ROLES in src/domain/roles.ts.
create policy storm_batches_read on public.storm_batches
  for select using (has_firm_role(firm_id, array['admin', 'supervisor']::public.member_role[]));
create policy storm_batch_items_read on public.storm_batch_items
  for select using (has_firm_role(firm_id, array['admin', 'supervisor']::public.member_role[]));

-- ------------------------------------------------------------ the plan

-- How many working days after the storm the plan searches for a new time.
-- A fixed limit: a visit with no open time in that window is listed as not
-- moved with no_open_time, for a person to book.
create or replace function public.storm_search_days()
returns integer
language sql immutable as $$ select 10 $$;

-- The plan for a storm: every active inspection in the territory whose
-- current start falls in the date range (firm-local) and is still ahead,
-- in the batch's order, with a new time proposed for each. Internal.
--
-- The order is nearest inspection deadline first, then the earliest
-- current start, then the id, so the visits most at risk of missing their
-- deadline get the first open times.
--
-- For each visit, the plan searches from the first working day after the
-- range for up to storm_search_days() working days (weekends count as
-- working days only when the firm allows them), in 30 minute steps inside
-- business hours, for the first slot of the same length where the same
-- adjuster has no other active appointment, no earlier visit in this plan
-- took it, and the adjuster has fewer than the firm's adjuster_daily_visits
-- that day. policy_rules_for then says whether the slot is within policy.
-- A visit with a pending proposal isn't given a slot.
create or replace function public.storm_plan(
  p_firm_id      uuid,
  p_territory_id uuid,
  p_from         date,
  p_to           date)
returns table (
  item_position      integer,
  appointment_id     uuid,
  adjuster_id        uuid,
  original_starts_at timestamptz,
  original_ends_at   timestamptz,
  proposed_starts_at timestamptz,
  proposed_ends_at   timestamptz,
  expected           text,
  rules              public.policy_rule[])
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  policy      firm_policies%rowtype;
  zone        text;
  codes       text[];
  visit       appointments%rowtype;
  counter     integer := 0;
  taken       tstzrange[] := array[]::tstzrange[];
  taken_by    uuid[] := array[]::uuid[];
  day         date;
  days_tried  integer;
  step_start  timestamp;
  slot_start  timestamptz;
  slot_end    timestamptz;
  duration    interval;
  found_slot  boolean;
  day_load    integer;
  slot_rules  public.policy_rule[];
begin
  select * into policy from firm_policies where firm_id = p_firm_id;
  select time_zone into zone from firms where id = p_firm_id;
  select postal_codes into codes from territories where id = p_territory_id and firm_id = p_firm_id;

  for visit in
    select a.*
    from appointments a
    join claims c on c.id = a.claim_id and c.firm_id = a.firm_id
    join policyholders h on h.id = c.policyholder_id and h.firm_id = a.firm_id
    where a.firm_id = p_firm_id
      and a.kind = 'inspection'
      and a.status in ('scheduled', 'confirmed')
      and a.starts_at > now()
      and (a.starts_at at time zone zone)::date between p_from and p_to
      and h.postal_code = any (codes)
    order by a.inspection_deadline, a.starts_at, a.id
    limit 200
  loop
    counter := counter + 1;
    item_position := counter;
    appointment_id := visit.id;
    adjuster_id := visit.adjuster_id;
    original_starts_at := visit.starts_at;
    original_ends_at := visit.ends_at;
    proposed_starts_at := null;
    proposed_ends_at := null;
    rules := array[]::public.policy_rule[];

    if exists (select 1 from proposals p where p.appointment_id = visit.id and p.status = 'pending' and p.expires_at > now()) then
      expected := 'proposal_pending';
      return next;
      continue;
    end if;

    duration := visit.ends_at - visit.starts_at;
    found_slot := false;
    day := p_to;
    days_tried := 0;
    while not found_slot and days_tried < storm_search_days() loop
      day := day + 1;
      if extract(isodow from day) in (6, 7) and not policy.weekends_allowed then
        continue;
      end if;
      days_tried := days_tried + 1;
      select count(*) into day_load from (
        select 1 from appointments o
        where o.adjuster_id = visit.adjuster_id and o.status in ('scheduled', 'confirmed')
          and (o.starts_at at time zone zone)::date = day
        union all
        select 1 from unnest(taken, taken_by) as t(slot, who)
        where t.who = visit.adjuster_id and (lower(t.slot) at time zone zone)::date = day
      ) as load;
      if day_load >= policy.adjuster_daily_visits then
        continue;
      end if;
      step_start := day + policy.business_hours_start;
      while not found_slot and (step_start + duration)::time <= policy.business_hours_end
            and (step_start + duration)::date = day loop
        slot_start := step_start at time zone zone;
        slot_end := slot_start + duration;
        if not exists (
             select 1 from appointments o
             where o.adjuster_id = visit.adjuster_id and o.id <> visit.id
               and o.status in ('scheduled', 'confirmed')
               and tstzrange(o.starts_at, o.ends_at) && tstzrange(slot_start, slot_end))
           and not exists (
             select 1 from unnest(taken, taken_by) as t(slot, who)
             where t.who = visit.adjuster_id and t.slot && tstzrange(slot_start, slot_end)) then
          found_slot := true;
        else
          step_start := step_start + interval '30 minutes';
        end if;
      end loop;
    end loop;

    if not found_slot then
      expected := 'no_open_time';
      return next;
      continue;
    end if;

    taken := taken || tstzrange(slot_start, slot_end);
    taken_by := taken_by || visit.adjuster_id;
    proposed_starts_at := slot_start;
    proposed_ends_at := slot_end;
    slot_rules := policy_rules_for(visit, false, slot_start, slot_end, visit.adjuster_id);
    rules := slot_rules;
    expected := case when cardinality(slot_rules) = 0 then 'within_policy' else 'needs_approval' end;
    return next;
  end loop;
end $$;

-- A fingerprint of a plan: the visits, in order, with their current and
-- proposed times. The preview hands it to the page, and starting a batch
-- recomputes it, so a batch starts only on the plan the person saw.
-- Internal.
create or replace function public.storm_plan_fingerprint(
  p_firm_id uuid, p_territory_id uuid, p_from date, p_to date)
returns text
language sql stable security definer set search_path = public, pg_temp as $$
  select md5(coalesce(string_agg(
    concat_ws('|', item_position, appointment_id, original_starts_at, proposed_starts_at, expected),
    ';' order by item_position), ''))
  from storm_plan(p_firm_id, p_territory_id, p_from, p_to)
$$;

-- The territory the caller's firm owns, or P0002. Internal.
create or replace function public.storm_territory_for_caller(p_territory_id uuid)
returns public.territories
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  found_row territories%rowtype;
begin
  select * into found_row from territories where id = p_territory_id and is_firm_member(firm_id);
  if not found then
    raise exception 'territory not found' using errcode = 'P0002';
  end if;
  return found_row;
end $$;

-- Raises P0001 unless the range is at most 14 days and in order. Internal.
create or replace function public.storm_require_range(p_from date, p_to date)
returns void
language plpgsql immutable set search_path = public, pg_temp as $$
begin
  if p_from is null or p_to is null or p_to < p_from or p_to > p_from + 13 then
    raise exception 'choose a range of 1 to 14 days, with the end on or after the start' using hint = 'storm_range';
  end if;
end $$;

-- ------------------------------------------------------------ preview

-- The plan for a territory and date range, for the preview page, and the
-- fingerprint that starting a batch from it needs. Changes nothing. Admins
-- and supervisors (storm.reschedule).
create or replace function public.storm_preview(p_territory_id uuid, p_from date, p_to date)
returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  territory territories%rowtype;
begin
  territory := storm_territory_for_caller(p_territory_id);
  perform require_permission(territory.firm_id, 'storm.reschedule');
  perform storm_require_range(p_from, p_to);
  return jsonb_build_object(
    'fingerprint', storm_plan_fingerprint(territory.firm_id, territory.id, p_from, p_to),
    'items', coalesce((
      select jsonb_agg(jsonb_build_object(
        'position', item_position, 'appointment_id', appointment_id, 'adjuster_id', adjuster_id,
        'original_starts_at', original_starts_at, 'original_ends_at', original_ends_at,
        'proposed_starts_at', proposed_starts_at, 'proposed_ends_at', proposed_ends_at,
        'expected', expected, 'rules', to_jsonb(rules)) order by item_position)
      from storm_plan(territory.firm_id, territory.id, p_from, p_to)), '[]'::jsonb));
end $$;

-- ------------------------------------------------------------ start

-- Starts a batch from a preview. The plan is computed again, and the batch
-- starts only if its fingerprint matches the one the preview showed
-- (VL011 otherwise). It records every item as waiting and moves nothing:
-- storm_batch_continue does that. Admins and supervisors. Returns the
-- batch's id.
create or replace function public.storm_batch_start(
  p_territory_id uuid,
  p_from         date,
  p_to           date,
  p_fingerprint  text)
returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  territory territories%rowtype;
  new_id    uuid;
  planned   integer;
begin
  territory := storm_territory_for_caller(p_territory_id);
  perform require_permission(territory.firm_id, 'storm.reschedule');
  perform storm_require_range(p_from, p_to);
  if exists (select 1 from storm_batches where firm_id = territory.firm_id and status = 'running') then
    raise exception 'a storm batch is already running in this firm' using errcode = 'VL012', hint = 'batch_running';
  end if;
  if p_fingerprint is null
     or p_fingerprint <> storm_plan_fingerprint(territory.firm_id, territory.id, p_from, p_to) then
    raise exception 'the affected inspections changed since the preview' using errcode = 'VL011';
  end if;
  select count(*) into planned from storm_plan(territory.firm_id, territory.id, p_from, p_to);
  if planned = 0 then
    raise exception 'no inspections in that territory and range can move' using hint = 'storm_empty';
  end if;

  insert into storm_batches (firm_id, territory_id, range_start, range_end, planned, started_by)
  values (territory.firm_id, territory.id, p_from, p_to, planned, auth.uid())
  returning id into new_id;

  insert into storm_batch_items (
    firm_id, batch_id, appointment_id, position, adjuster_id, original_starts_at, original_ends_at,
    proposed_starts_at, proposed_ends_at, expected)
  select territory.firm_id, new_id, plan.appointment_id, plan.item_position, plan.adjuster_id,
         plan.original_starts_at, plan.original_ends_at, plan.proposed_starts_at, plan.proposed_ends_at,
         plan.expected
  from storm_plan(territory.firm_id, territory.id, p_from, p_to) as plan;

  insert into audit_log (firm_id, actor_id, action, entity_type, entity_id, detail)
  values (territory.firm_id, auth.uid(), 'storm_batch.started', 'storm_batch', new_id,
          jsonb_build_object('territory_id', territory.id, 'from', p_from, 'to', p_to,
                             'planned', planned, 'ordering', 'deadline_first'));
  return new_id;
end $$;

-- ------------------------------------------------------------ run

-- Finishes a batch that has no waiting items. Internal.
create or replace function public.storm_batch_finish_if_done(p_batch_id uuid)
returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  batch storm_batches%rowtype;
begin
  select * into batch from storm_batches where id = p_batch_id;
  if batch.status = 'running'
     and not exists (select 1 from storm_batch_items where batch_id = batch.id and result = 'waiting') then
    update storm_batches set status = 'completed', finished_at = now() where id = batch.id;
    insert into audit_log (firm_id, actor_id, action, entity_type, entity_id, detail)
    values (batch.firm_id, auth.uid(), 'storm_batch.completed', 'storm_batch', batch.id,
            jsonb_build_object('moved', batch.moved, 'proposed', batch.proposed, 'not_moved', batch.not_moved));
  end if;
end $$;

-- Records an item's result and adds it to the batch's counts. Internal.
create or replace function public.storm_item_record(
  p_item_id uuid, p_result text, p_reason text, p_proposal_id uuid)
returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  batch_of uuid;
begin
  update storm_batch_items
  set result = p_result, reason = p_reason, proposal_id = p_proposal_id, processed_at = now()
  where id = p_item_id
  returning batch_id into batch_of;
  update storm_batches
  set moved = moved + (p_result = 'moved')::integer,
      proposed = proposed + (p_result = 'proposed')::integer,
      not_moved = not_moved + (p_result = 'not_moved')::integer
  where id = batch_of;
end $$;

-- Tries the next waiting items of a running batch, at most p_limit (1 to
-- 25), in the batch's order, as the person running it:
--
--   moved      appointment_reschedule accepted the proposed time. The audit
--              row it wrote names the batch, and a reminder for the new
--              time is made on each of the firm's channels, due now
--   proposed   appointment_reschedule refused the time as outside policy
--              (VL001), and proposal_create filed it for a supervisor
--   not_moved  anything else, with its reason: appointment_changed (moved,
--              cancelled, or completed since the plan), no_open_time,
--              proposal_pending, slot_taken (VL002), or the refusal's
--              error code
--
-- Each item runs in its own subtransaction, so one refusal never undoes
-- another item's move. Returns what it did and what's left.
create or replace function public.storm_batch_continue(p_batch_id uuid, p_limit integer default 10)
returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  batch       storm_batches%rowtype;
  item        storm_batch_items%rowtype;
  visit       appointments%rowtype;
  policy      firm_policies%rowtype;
  new_id      uuid;
  processed   integer := 0;
  state       text;
  audit_id    bigint;
begin
  select * into batch from storm_batches where id = p_batch_id and is_firm_member(firm_id) for update;
  if not found then
    raise exception 'storm batch not found' using errcode = 'P0002';
  end if;
  perform require_permission(batch.firm_id, 'storm.reschedule');
  if batch.status <> 'running' then
    raise exception 'the storm batch is already %', batch.status using errcode = 'VL012', hint = 'batch_not_running';
  end if;
  select * into policy from firm_policies where firm_id = batch.firm_id;

  for item in
    select * from storm_batch_items
    where batch_id = batch.id and result = 'waiting'
    order by position
    limit greatest(1, least(coalesce(p_limit, 10), 25))
  loop
    processed := processed + 1;
    select * into visit from appointments where id = item.appointment_id;
    if visit.status not in ('scheduled', 'confirmed')
       or visit.starts_at <> item.original_starts_at
       or visit.adjuster_id <> item.adjuster_id then
      perform storm_item_record(item.id, 'not_moved', 'appointment_changed', null);
      continue;
    end if;
    if exists (select 1 from proposals p where p.appointment_id = visit.id and p.status = 'pending' and p.expires_at > now()) then
      perform storm_item_record(item.id, 'not_moved', 'proposal_pending', null);
      continue;
    end if;
    if item.proposed_starts_at is null then
      perform storm_item_record(item.id, 'not_moved', 'no_open_time', null);
      continue;
    end if;

    begin
      perform appointment_reschedule(visit.id, item.proposed_starts_at, item.proposed_ends_at, null);
      select max(id) into audit_id from audit_log
      where firm_id = batch.firm_id and entity_id = visit.id and action = 'appointment.rescheduled';
      update audit_log set detail = detail || jsonb_build_object('storm_batch_id', batch.id) where id = audit_id;
      insert into reminders (firm_id, appointment_id, policyholder_id, channel, appointment_starts_at, due_at, storm_batch_id)
      select batch.firm_id, visit.id, c.policyholder_id, picked.channel, item.proposed_starts_at, now(), batch.id
      from claims c cross join lateral unnest(policy.reminder_channels) as picked(channel)
      where c.id = visit.claim_id
      on conflict (appointment_id, channel, appointment_starts_at) do nothing;
      perform storm_item_record(item.id, 'moved', null, null);
    exception
      when sqlstate 'VL001' then
        begin
          new_id := proposal_create(
            visit.id, 'move', 'approve', item.proposed_starts_at, item.proposed_ends_at, null,
            jsonb_build_object(
              'channel', 'storm_batch',
              'request', 'Storm rescheduling proposed the first open time after the storm dates.',
              'storm_batch_id', batch.id));
          perform storm_item_record(item.id, 'proposed', null, new_id);
        exception when others then
          perform storm_item_record(item.id, 'not_moved', 'proposal_refused', null);
        end;
      when sqlstate 'VL002' or sqlstate '23P01' then
        perform storm_item_record(item.id, 'not_moved', 'slot_taken', null);
      when others then
        perform storm_item_record(item.id, 'not_moved', 'refused_' || lower(sqlstate), null);
    end;
  end loop;

  perform storm_batch_finish_if_done(batch.id);
  select status into state from storm_batches where id = batch.id;
  return jsonb_build_object(
    'processed', processed,
    'waiting', (select count(*) from storm_batch_items where batch_id = batch.id and result = 'waiting'),
    'status', state);
end $$;

-- Stops a running batch. Waiting items become not moved with the reason
-- stopped, and nothing already moved changes back. Admins and supervisors.
create or replace function public.storm_batch_stop(p_batch_id uuid)
returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  batch   storm_batches%rowtype;
  item_id uuid;
begin
  select * into batch from storm_batches where id = p_batch_id and is_firm_member(firm_id) for update;
  if not found then
    raise exception 'storm batch not found' using errcode = 'P0002';
  end if;
  perform require_permission(batch.firm_id, 'storm.reschedule');
  if batch.status <> 'running' then
    raise exception 'the storm batch is already %', batch.status using errcode = 'VL012', hint = 'batch_not_running';
  end if;
  for item_id in select id from storm_batch_items where batch_id = batch.id and result = 'waiting' loop
    perform storm_item_record(item_id, 'not_moved', 'stopped', null);
  end loop;
  update storm_batches set status = 'stopped', stopped_by = auth.uid(), finished_at = now() where id = batch.id;
  select * into batch from storm_batches where id = batch.id;
  insert into audit_log (firm_id, actor_id, action, entity_type, entity_id, detail)
  values (batch.firm_id, auth.uid(), 'storm_batch.stopped', 'storm_batch', batch.id,
          jsonb_build_object('moved', batch.moved, 'proposed', batch.proposed, 'not_moved', batch.not_moved));
end $$;

-- ------------------------------------------------------------ reset

-- The reset primitive, now also clearing storm batches, before the
-- reminders and appointments they name. Children go before parents.
create or replace function public.firm_wipe()
returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  delete from storm_batch_items       where id is not null;
  delete from storm_batches           where id is not null;
  delete from guidance_notes          where firm_id is not null;
  delete from guidance_entries        where id is not null;
  delete from supervision_rulings     where id is not null;
  delete from supervision_flags       where id is not null;
  delete from contractor_availability where id is not null;
  delete from reminder_attempts      where id is not null;
  delete from receipts               where id is not null;
  delete from reminders              where id is not null;
  delete from contact_consents       where firm_id is not null;
  delete from approval_texts         where id is not null;
  delete from passkey_challenges     where id is not null;
  delete from approval_text_settings where firm_id is not null;
  delete from approval_settings      where firm_id is not null;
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

revoke all on table public.storm_batches, public.storm_batch_items from anon, authenticated;
grant select on table public.storm_batches, public.storm_batch_items to anon, authenticated;
grant all on table public.storm_batches, public.storm_batch_items to service_role;

revoke execute on function public.storm_search_days() from public, anon, authenticated;
revoke execute on function public.storm_plan(uuid, uuid, date, date) from public, anon, authenticated;
revoke execute on function public.storm_plan_fingerprint(uuid, uuid, date, date) from public, anon, authenticated;
revoke execute on function public.storm_territory_for_caller(uuid) from public, anon, authenticated;
revoke execute on function public.storm_require_range(date, date) from public, anon, authenticated;
revoke execute on function public.storm_batch_finish_if_done(uuid) from public, anon, authenticated;
revoke execute on function public.storm_item_record(uuid, text, text, uuid) from public, anon, authenticated;
revoke execute on function public.storm_preview(uuid, date, date) from public, anon;
revoke execute on function public.storm_batch_start(uuid, date, date, text) from public, anon;
revoke execute on function public.storm_batch_continue(uuid, integer) from public, anon;
revoke execute on function public.storm_batch_stop(uuid) from public, anon;
revoke execute on function public.firm_wipe() from public, anon, authenticated;

grant execute on function public.storm_preview(uuid, date, date) to authenticated, service_role;
grant execute on function public.storm_batch_start(uuid, date, date, text) to authenticated, service_role;
grant execute on function public.storm_batch_continue(uuid, integer) to authenticated, service_role;
grant execute on function public.storm_batch_stop(uuid) to authenticated, service_role;
grant execute on function public.firm_wipe() to service_role;
