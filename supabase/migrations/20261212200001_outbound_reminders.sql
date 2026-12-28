-- Outbound reminders: consent per channel, opt-outs, quiet hours with fixed
-- outer limits, the reminders the scheduler makes, and each attempt to
-- reach a policyholder. docs/reminders.md describes the flow.
--
-- This migration is additive. No existing column, row, or function body
-- changes meaning. It adds tables, columns with defaults, permissions, and
-- functions, and restates the audit action list, the permission list, the
-- agent's limit, and firm_wipe in full, as the earlier migrations do.
--
-- Where each rule is enforced:
--
--   who may be contacted   reminders_release refuses a reminder whose
--                          policyholder has no consent for the channel, or
--                          opted out of it (contact_consents)
--   when                   reminders_release refuses outside the fixed
--                          contact hours (8:00am to 8:50pm local, no firm
--                          setting changes them) and inside the firm's quiet
--                          hours, read in the policyholder's time zone
--   which visit            reminders_release refuses a reminder whose visit
--                          moved, was cancelled, is too close, or has a
--                          pending proposal
--   only once              reminders_release moves each reminder from
--                          pending to sending under a row lock that skips
--                          rows another run holds, so two runs never take
--                          the same reminder
--
-- The policyholder's time zone is the firm's. Every seeded policyholder's
-- postal code is in an area the firm's offices cover, in the firm's own
-- zone, and a postal code alone doesn't fix a time zone: some five-digit
-- areas span two zones, and the app holds no maintained table that maps
-- them. docs/reminders.md has the reasoning and what changes for a firm
-- whose territories cross a zone line.
--
-- Error codes used here:
--   P0002  the policyholder or reminder is missing or in another firm
--   42501  the caller lacks the permission
--   VL009  the reminder can no longer change (it was sent, skipped, or cancelled)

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
  'receipt.direction_recorded'
));

-- ------------------------------------------------------------ permissions

-- reminders.manage   record consent or an opt-out, and cancel a reminder
--                    (admins, supervisors, and adjusters)
-- contacts.opt_out   record an opt-out a policyholder asked for on a call
--                    or by text (the agent, from the channel code)
-- reminders.record   record what happened on a reminder call (the agent)
alter table public.role_permissions drop constraint role_permissions_permission_check;
alter table public.role_permissions add constraint role_permissions_permission_check check (permission in (
  'claims.create', 'appointments.book', 'appointments.reschedule', 'appointments.confirm',
  'appointments.complete', 'appointments.cancel', 'proposals.create', 'proposals.decide',
  'policies.update', 'handoffs.create', 'handoffs.manage', 'receipts.create', 'conversations.record',
  'channel_conversations.record', 'intelligence_events.record',
  'supervision_flags.record', 'supervision.flag', 'supervision.rule', 'guidance.publish',
  'reminders.manage', 'contacts.opt_out', 'reminders.record'
));

-- The agent may also record an opt-out and a reminder call's outcome, as
-- well as the supervision flag 20261212100001_supervision_loop.sql gave it.
-- It still can't record a consent, cancel a reminder, decide a proposal,
-- change the policy, or manage a handoff.
alter table public.role_permissions drop constraint role_permissions_agent_limited;
alter table public.role_permissions add constraint role_permissions_agent_limited check (
  role <> 'agent'
  or permission in (
    'appointments.confirm', 'appointments.reschedule', 'proposals.create', 'handoffs.create',
    'receipts.create', 'conversations.record', 'channel_conversations.record',
    'intelligence_events.record', 'supervision_flags.record', 'contacts.opt_out', 'reminders.record'
  )
);

insert into public.role_permissions (role, permission) values
  ('admin',      'reminders.manage'),
  ('supervisor', 'reminders.manage'),
  ('adjuster',   'reminders.manage'),
  ('agent',      'contacts.opt_out'),
  ('agent',      'reminders.record');

-- ------------------------------------------------------------ firm policy

-- The reminder settings. Quiet hours were already stored. The fixed
-- contact hours aren't a setting: reminder_contact_refusal holds them.
alter table public.firm_policies
  add column reminders_enabled      boolean not null default true,
  add column reminder_lead_hours    integer not null default 48 check (reminder_lead_hours between 2 and 168),
  add column reminder_min_lead_hours integer not null default 2 check (reminder_min_lead_hours between 1 and 48),
  add column reminder_max_attempts  integer not null default 3 check (reminder_max_attempts between 1 and 5),
  add column reminder_retry_minutes integer not null default 120 check (reminder_retry_minutes between 30 and 1440),
  add column reminder_channels      public.receipt_channel[] not null default array['voice']::public.receipt_channel[]
    check (cardinality(reminder_channels) between 1 and 2),
  add constraint firm_policies_reminder_leads check (reminder_min_lead_hours < reminder_lead_hours);

-- ------------------------------------------------------------ tables

-- One row per policyholder and channel: whether they agreed to automated
-- contact on it or opted out, and when and how that was recorded. No row
-- means no consent. An opt-out stays until a new consent is recorded.
create table public.contact_consents (
  firm_id         uuid not null references public.firms (id) on delete cascade,
  policyholder_id uuid not null,
  channel         public.receipt_channel not null,
  status          text not null check (status in ('consented', 'opted_out')),
  source          text not null check (source in ('claim_intake', 'phone_call', 'sms_reply', 'stop_request', 'staff')),
  recorded_at     timestamptz not null default now(),
  recorded_by     uuid references auth.users (id),
  primary key (firm_id, policyholder_id, channel),
  foreign key (policyholder_id, firm_id) references public.policyholders (id, firm_id) on delete cascade,
  constraint contact_consents_source_fits check (
    (status = 'consented') = (source in ('claim_intake', 'phone_call', 'sms_reply'))
  )
);

-- One reminder for one visit time on one channel. A visit that moves gets
-- a new reminder for its new time, and the old one is skipped with
-- appointment_changed.
--
-- status    pending    waiting for its due time, or deferred with a reason
--           sending    taken by a run, which is placing the call or text
--           calling    a call was placed, waiting for how it went
--           completed  the policyholder was reached (a call answered by
--                      them, or a text handed to the sender)
--           skipped    refused for good, with a reason
--           exhausted  every attempt the policy allows was used
--           cancelled  a person cancelled it
-- reason    why it was last refused, deferred, or retried
create table public.reminders (
  id                    uuid primary key default gen_random_uuid(),
  firm_id               uuid not null references public.firms (id) on delete cascade,
  appointment_id        uuid not null,
  policyholder_id       uuid not null,
  channel               public.receipt_channel not null,
  appointment_starts_at timestamptz not null,
  due_at                timestamptz not null,
  status                text not null default 'pending' check (
    status in ('pending', 'sending', 'calling', 'completed', 'skipped', 'exhausted', 'cancelled')
  ),
  attempts              integer not null default 0 check (attempts between 0 and 5),
  reason                text check (reason ~ '^[a-z_]{1,40}$'),
  cancelled_by          uuid references auth.users (id),
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now(),
  unique (appointment_id, channel, appointment_starts_at),
  unique (id, firm_id),
  foreign key (appointment_id, firm_id) references public.appointments (id, firm_id) on delete cascade,
  foreign key (policyholder_id, firm_id) references public.policyholders (id, firm_id) on delete cascade
);

create index reminders_pending_due_idx on public.reminders (due_at) where status = 'pending';
create index reminders_firm_updated_idx on public.reminders (firm_id, updated_at desc);

-- Each try at one reminder. The outcome is null while the try is in
-- flight. A call's CallSid is stored once Twilio returns it.
create table public.reminder_attempts (
  id          uuid primary key default gen_random_uuid(),
  firm_id     uuid not null references public.firms (id) on delete cascade,
  reminder_id uuid not null,
  attempt     integer not null check (attempt between 1 and 5),
  channel     public.receipt_channel not null,
  call_sid    text unique check (call_sid ~ '^CA[0-9a-f]{32}$'),
  outcome     text check (outcome in (
    'sent', 'answered', 'voicemail', 'no_answer', 'busy', 'failed', 'send_failed',
    'wrong_person', 'unconfirmed', 'opted_out', 'hung_up'
  )),
  detail      text check (detail ~ '^[a-z0-9_]{1,40}$'),
  started_at  timestamptz not null default now(),
  finished_at timestamptz,
  unique (reminder_id, attempt),
  foreign key (reminder_id, firm_id) references public.reminders (id, firm_id) on delete cascade,
  constraint reminder_attempts_finished_shape check ((outcome is null) = (finished_at is null))
);

-- A receipt says whether the conversation came in or was started by a
-- reminder, so reports can count reminders that led to a confirmation or a
-- move. Every receipt so far was inbound.
alter table public.receipts
  add column direction   text not null default 'inbound' check (direction in ('inbound', 'outbound')),
  add column reminder_id uuid references public.reminders (id) on delete set null,
  add constraint receipts_direction_reminder check (direction = 'outbound' or reminder_id is null);

-- ------------------------------------------------------------ row-level security

alter table public.contact_consents  enable row level security;
alter table public.reminders         enable row level security;
alter table public.reminder_attempts enable row level security;

-- The firm's staff read consent and reminders. The agent writes through
-- the functions below and reads neither table.
create policy contact_consents_read on public.contact_consents
  for select using (has_firm_role(firm_id, array['admin', 'supervisor', 'adjuster', 'viewer']::public.member_role[]));
create policy reminders_read on public.reminders
  for select using (has_firm_role(firm_id, array['admin', 'supervisor', 'adjuster', 'viewer']::public.member_role[]));
create policy reminder_attempts_read on public.reminder_attempts
  for select using (has_firm_role(firm_id, array['admin', 'supervisor', 'adjuster', 'viewer']::public.member_role[]));

-- ------------------------------------------------------------ the contact window

-- Why contact at p_at is refused for someone in p_time_zone, or null when
-- it's allowed. The fixed outer limits come first and no firm setting
-- changes them: nothing before 8:00am, and nothing released after 8:50pm,
-- so a call that rings and runs to the voice channel's 10 minute limit
-- ends by about 9:00pm. The firm's quiet hours can only add to that. A
-- quiet window whose start is after its end wraps midnight. The TypeScript
-- twin is contactRefusal in src/reminders/contact-window.ts.
create or replace function public.reminder_contact_refusal(
  p_at          timestamptz,
  p_time_zone   text,
  p_quiet_start time,
  p_quiet_end   time)
returns text
language sql stable as $$
  select case
    when local_time < time '08:00' or local_time >= time '20:50' then 'outside_contact_hours'
    when p_quiet_start < p_quiet_end and local_time >= p_quiet_start and local_time < p_quiet_end then 'quiet_hours'
    when p_quiet_start > p_quiet_end and (local_time >= p_quiet_start or local_time < p_quiet_end) then 'quiet_hours'
    else null
  end
  from (select (p_at at time zone p_time_zone)::time as local_time) as local
$$;

-- ------------------------------------------------------------ internal helpers

-- What a finished attempt does to its reminder: reached means completed,
-- an opt-out means skipped for good, and anything else tries again after
-- the firm's spacing until the attempts run out. Internal.
create or replace function public.reminder_after_attempt(p_reminder_id uuid, p_outcome text)
returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  target reminders%rowtype;
  policy firm_policies%rowtype;
begin
  select * into target from reminders where id = p_reminder_id for update;
  select * into policy from firm_policies where firm_id = target.firm_id;
  if p_outcome in ('answered', 'sent') then
    update reminders set status = 'completed', reason = null, updated_at = now() where id = target.id;
  elsif p_outcome = 'opted_out' then
    update reminders set status = 'skipped', reason = 'opted_out', updated_at = now() where id = target.id;
  elsif target.attempts >= policy.reminder_max_attempts then
    update reminders set status = 'exhausted', reason = p_outcome, updated_at = now() where id = target.id;
  else
    update reminders
    set status = 'pending', reason = p_outcome,
        due_at = now() + make_interval(mins => policy.reminder_retry_minutes), updated_at = now()
    where id = target.id;
  end if;
end $$;

-- Marks a policyholder's waiting reminders on a channel skipped after an
-- opt-out. A reminder already taken by a run or on a call is left to
-- finish. Internal.
create or replace function public.reminders_skip_opted_out(p_firm_id uuid, p_policyholder_id uuid, p_channel public.receipt_channel)
returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  update reminders set status = 'skipped', reason = 'opted_out', updated_at = now()
  where firm_id = p_firm_id and policyholder_id = p_policyholder_id and channel = p_channel and status = 'pending';
end $$;

-- Records an opt-out and writes its audit row. Internal.
create or replace function public.contact_opt_out_write(
  p_firm_id uuid, p_policyholder_id uuid, p_channel public.receipt_channel, p_source text)
returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  insert into contact_consents (firm_id, policyholder_id, channel, status, source, recorded_at, recorded_by)
  values (p_firm_id, p_policyholder_id, p_channel, 'opted_out', p_source, now(), auth.uid())
  on conflict (firm_id, policyholder_id, channel) do update
  set status = 'opted_out', source = excluded.source, recorded_at = excluded.recorded_at, recorded_by = excluded.recorded_by;
  perform reminders_skip_opted_out(p_firm_id, p_policyholder_id, p_channel);
  insert into audit_log (firm_id, actor_id, action, entity_type, entity_id, detail)
  values (p_firm_id, auth.uid(), 'contact_consent.opted_out', 'policyholder', p_policyholder_id,
          jsonb_build_object('channel', p_channel, 'source', p_source));
end $$;

-- ------------------------------------------------------------ consent and opt-out

-- Records that a policyholder agreed to automated contact on a channel,
-- and how they gave it. A consent replaces an earlier opt-out. Reminders
-- for upcoming visits that were skipped for want of consent wait again.
-- Admins, supervisors, and adjusters.
create or replace function public.contact_consent_record(
  p_policyholder_id uuid,
  p_channel         public.receipt_channel,
  p_source          text)
returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  holder policyholders%rowtype;
begin
  select * into holder from policyholders where id = p_policyholder_id and is_firm_member(firm_id);
  if not found then
    raise exception 'policyholder not found' using errcode = 'P0002';
  end if;
  perform require_permission(holder.firm_id, 'reminders.manage');
  if p_channel is null or p_source is null or p_source not in ('claim_intake', 'phone_call', 'sms_reply') then
    raise exception 'say how the policyholder gave consent: claim_intake, phone_call, or sms_reply' using errcode = '22023';
  end if;
  insert into contact_consents (firm_id, policyholder_id, channel, status, source, recorded_at, recorded_by)
  values (holder.firm_id, holder.id, p_channel, 'consented', p_source, now(), auth.uid())
  on conflict (firm_id, policyholder_id, channel) do update
  set status = 'consented', source = excluded.source, recorded_at = excluded.recorded_at, recorded_by = excluded.recorded_by;
  update reminders r set status = 'pending', reason = null, due_at = now(), updated_at = now()
  from appointments a
  where r.firm_id = holder.firm_id and r.policyholder_id = holder.id and r.channel = p_channel
    and r.status = 'skipped' and r.reason in ('no_consent', 'opted_out')
    and a.id = r.appointment_id and a.starts_at = r.appointment_starts_at and a.starts_at > now();
  insert into audit_log (firm_id, actor_id, action, entity_type, entity_id, detail)
  values (holder.firm_id, auth.uid(), 'contact_consent.recorded', 'policyholder', holder.id,
          jsonb_build_object('channel', p_channel, 'source', p_source));
end $$;

-- Records an opt-out a person took down, for example on the phone. It takes
-- effect at once: waiting reminders on that channel are skipped, and no
-- new one is released until a consent is recorded again. Admins,
-- supervisors, and adjusters.
create or replace function public.contact_opt_out_record(
  p_policyholder_id uuid,
  p_channel         public.receipt_channel)
returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  holder policyholders%rowtype;
begin
  select * into holder from policyholders where id = p_policyholder_id and is_firm_member(firm_id);
  if not found then
    raise exception 'policyholder not found' using errcode = 'P0002';
  end if;
  perform require_permission(holder.firm_id, 'reminders.manage');
  if p_channel is null then
    raise exception 'a channel is required' using errcode = '22023';
  end if;
  perform contact_opt_out_write(holder.firm_id, holder.id, p_channel, 'staff');
end $$;

-- Records an opt-out the channel code heard: a caller who said "stop
-- calling me", or a text that said STOP. Every policyholder in the firm
-- with that number is opted out of that channel, since the person holding
-- the number asked. No model decides this. Returns how many policyholders
-- it opted out. The agent.
create or replace function public.contact_opt_out_by_phone(
  p_firm_id uuid,
  p_phone   text,
  p_channel public.receipt_channel)
returns integer
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  holder_id uuid;
  opted     integer := 0;
begin
  perform require_permission(p_firm_id, 'contacts.opt_out');
  if p_channel is null or p_phone is null or p_phone !~ '^\+[1-9][0-9]{7,14}$' then
    raise exception 'a channel and an E.164 number are required' using errcode = '22023';
  end if;
  for holder_id in select id from policyholders where firm_id = p_firm_id and phone = p_phone loop
    perform contact_opt_out_write(p_firm_id, holder_id, p_channel, 'stop_request');
    opted := opted + 1;
  end loop;
  return opted;
end $$;

-- ------------------------------------------------------------ the scheduler (service role)

-- Makes a reminder for each upcoming inspection in each firm whose
-- reminders are on, one per channel the firm uses, once the visit is
-- inside the firm's lead time. A visit that a reminder already reached in
-- that window, on that channel, gets no second one, so a policyholder who
-- moved their visit on a reminder call isn't called again about the new
-- time. Returns how many it made. Service role only.
create or replace function public.reminders_schedule()
returns integer
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  made integer;
begin
  insert into reminders (firm_id, appointment_id, policyholder_id, channel, appointment_starts_at, due_at)
  select a.firm_id, a.id, c.policyholder_id, picked.channel, a.starts_at,
         greatest(now(), a.starts_at - make_interval(hours => p.reminder_lead_hours))
  from appointments a
  join claims c on c.id = a.claim_id and c.firm_id = a.firm_id
  join firm_policies p on p.firm_id = a.firm_id
  cross join lateral unnest(p.reminder_channels) as picked(channel)
  where p.reminders_enabled
    and a.kind = 'inspection'
    and a.status in ('scheduled', 'confirmed')
    and a.starts_at > now() + make_interval(hours => p.reminder_min_lead_hours)
    and a.starts_at <= now() + make_interval(hours => p.reminder_lead_hours)
    and not exists (
      select 1 from reminders done
      where done.appointment_id = a.id and done.channel = picked.channel and done.status = 'completed'
        and done.updated_at > now() - make_interval(hours => p.reminder_lead_hours)
    )
  on conflict (appointment_id, channel, appointment_starts_at) do nothing;
  get diagnostics made = row_count;
  return made;
end $$;

-- Why one reminder can't be released now, or null when it can. Permanent
-- reasons skip it. The others defer it (see reminders_release). Internal.
create or replace function public.reminder_release_refusal(p_reminder_id uuid)
returns text
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  target  reminders%rowtype;
  visit   appointments%rowtype;
  policy  firm_policies%rowtype;
  zone    text;
  consent contact_consents%rowtype;
begin
  select * into target from reminders where id = p_reminder_id;
  select * into visit from appointments where id = target.appointment_id;
  select * into policy from firm_policies where firm_id = target.firm_id;
  select time_zone into zone from firms where id = target.firm_id;
  if visit.status = 'cancelled' then return 'appointment_cancelled'; end if;
  if visit.status = 'completed' then return 'appointment_completed'; end if;
  if visit.starts_at <> target.appointment_starts_at then return 'appointment_changed'; end if;
  if visit.starts_at <= now() + make_interval(hours => policy.reminder_min_lead_hours) then return 'too_close'; end if;
  if target.attempts >= policy.reminder_max_attempts then return 'attempts_used'; end if;
  if not policy.reminders_enabled or not (target.channel = any (policy.reminder_channels)) then return 'reminders_off'; end if;
  select * into consent from contact_consents
  where firm_id = target.firm_id and policyholder_id = target.policyholder_id and channel = target.channel;
  if found and consent.status = 'opted_out' then return 'opted_out'; end if;
  if not found then return 'no_consent'; end if;
  if exists (select 1 from proposals where appointment_id = visit.id and status = 'pending' and expires_at > now()) then
    return 'proposal_pending';
  end if;
  return reminder_contact_refusal(now(), zone, policy.quiet_hours_start, policy.quiet_hours_end);
end $$;

-- Takes the reminders that are due and may go now, for the channels that
-- have a sender, and returns them for the job to place. Each one moves from
-- pending to sending, with a new attempt row, in the same statement that
-- locks it, and rows another run holds are skipped, so two runs at once
-- never take the same reminder. Every refusal stores its reason: a
-- permanent one skips the reminder, and a passing one (quiet hours, the
-- contact hours, a pending proposal, or no sender for the channel) leaves
-- it pending and looks again in 15 minutes. Service role only.
create or replace function public.reminders_release(
  p_channels public.receipt_channel[],
  p_limit    integer default 25)
returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  candidate  reminders%rowtype;
  refusal    text;
  attempt_id uuid;
  released   jsonb := '[]'::jsonb;
begin
  for candidate in
    select * from reminders
    where status = 'pending' and due_at <= now()
    order by due_at
    limit greatest(1, least(coalesce(p_limit, 25), 100))
    for update skip locked
  loop
    refusal := reminder_release_refusal(candidate.id);
    if refusal is null and not (candidate.channel = any (coalesce(p_channels, array[]::public.receipt_channel[]))) then
      refusal := 'no_sender';
    end if;
    if refusal in ('appointment_cancelled', 'appointment_completed', 'appointment_changed', 'too_close',
                   'reminders_off', 'opted_out', 'no_consent') then
      update reminders set status = 'skipped', reason = refusal, updated_at = now() where id = candidate.id;
    elsif refusal = 'attempts_used' then
      update reminders set status = 'exhausted', updated_at = now() where id = candidate.id;
    elsif refusal is not null then
      update reminders set reason = refusal, due_at = now() + interval '15 minutes', updated_at = now()
      where id = candidate.id;
    else
      update reminders set status = 'sending', attempts = attempts + 1, reason = null, updated_at = now()
      where id = candidate.id;
      insert into reminder_attempts (firm_id, reminder_id, attempt, channel)
      values (candidate.firm_id, candidate.id, candidate.attempts + 1, candidate.channel)
      returning id into attempt_id;
      released := released || jsonb_build_array((
        select jsonb_build_object(
          'reminder_id', candidate.id, 'attempt_id', attempt_id, 'attempt', candidate.attempts + 1,
          'channel', candidate.channel, 'firm_id', f.id, 'firm_slug', f.slug, 'firm_name', f.name,
          'time_zone', f.time_zone, 'phone', h.phone, 'appointment_starts_at', a.starts_at,
          'adjuster_name', m.display_name)
        from firms f, policyholders h, appointments a, memberships m
        where f.id = candidate.firm_id and h.id = candidate.policyholder_id
          and a.id = candidate.appointment_id and m.id = a.adjuster_id));
    end if;
  end loop;
  return released;
end $$;

-- The job placed the call or handed the text to its sender. A call waits
-- for how it went. A text is done. Service role only.
create or replace function public.reminder_attempt_placed(p_attempt_id uuid, p_call_sid text)
returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  attempt_row reminder_attempts%rowtype;
begin
  select * into attempt_row from reminder_attempts where id = p_attempt_id for update;
  if not found or attempt_row.outcome is not null then
    raise exception 'reminder attempt not found or already finished' using errcode = 'P0002';
  end if;
  if attempt_row.channel = 'voice' then
    update reminder_attempts set call_sid = coalesce(call_sid, p_call_sid) where id = attempt_row.id;
    update reminders set status = 'calling', updated_at = now()
    where id = attempt_row.reminder_id and status = 'sending';
  else
    update reminder_attempts set outcome = 'sent', finished_at = now() where id = attempt_row.id;
    perform reminder_after_attempt(attempt_row.reminder_id, 'sent');
  end if;
end $$;

-- The call or text couldn't be placed. The detail is a short code, never
-- the provider's message. Service role only.
create or replace function public.reminder_attempt_failed(p_attempt_id uuid, p_detail text)
returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  attempt_row reminder_attempts%rowtype;
begin
  select * into attempt_row from reminder_attempts where id = p_attempt_id for update;
  if not found or attempt_row.outcome is not null then
    raise exception 'reminder attempt not found or already finished' using errcode = 'P0002';
  end if;
  update reminder_attempts
  set outcome = 'send_failed', finished_at = now(),
      detail = case when p_detail ~ '^[a-z0-9_]{1,40}$' then p_detail else 'send_failed' end
  where id = attempt_row.id;
  perform reminder_after_attempt(attempt_row.reminder_id, 'send_failed');
end $$;

-- ------------------------------------------------------------ the call (the agent)

-- Twilio asked for the reminder call's TwiML: the call was answered. Ties
-- the call to the reminder's attempt in flight and returns the number the
-- reminder was for, so the call can check it reached that number. Refused
-- for a reminder in another firm (P0002) or one no longer being placed
-- (VL009). The agent.
create or replace function public.reminder_call_answered(p_reminder_id uuid, p_call_sid text)
returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  target      reminders%rowtype;
  attempt_row reminder_attempts%rowtype;
begin
  select * into target from reminders where id = p_reminder_id and is_firm_member(firm_id) for update;
  if not found then
    raise exception 'reminder not found' using errcode = 'P0002';
  end if;
  perform require_permission(target.firm_id, 'reminders.record');
  if p_call_sid is null or p_call_sid !~ '^CA[0-9a-f]{32}$' or target.channel <> 'voice' then
    raise exception 'a voice reminder and a CallSid are required' using errcode = '22023';
  end if;
  select * into attempt_row from reminder_attempts
  where reminder_id = target.id and outcome is null order by attempt desc limit 1 for update;
  if target.status not in ('sending', 'calling') or not found
     or (attempt_row.call_sid is not null and attempt_row.call_sid <> p_call_sid) then
    raise exception 'this reminder is not being placed on that call' using errcode = 'VL009';
  end if;
  update reminder_attempts set call_sid = p_call_sid where id = attempt_row.id;
  update reminders set status = 'calling', updated_at = now() where id = target.id;
  return (
    select jsonb_build_object('phone', h.phone, 'full_name', h.full_name,
                              'appointment_id', target.appointment_id, 'attempt', attempt_row.attempt)
    from policyholders h where h.id = target.policyholder_id);
end $$;

-- How a reminder call went: answered by the policyholder, a voicemail, no
-- answer, busy, failed, someone else, never confirmed, an opt-out, or a
-- hang-up before anything else. The first outcome for the attempt wins,
-- and a later one answers 'already', so the call and the status callback
-- can both report without counting twice. The agent.
create or replace function public.reminder_call_outcome(p_reminder_id uuid, p_call_sid text, p_outcome text)
returns text
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  target      reminders%rowtype;
  attempt_row reminder_attempts%rowtype;
begin
  select * into target from reminders where id = p_reminder_id and is_firm_member(firm_id) for update;
  if not found then
    raise exception 'reminder not found' using errcode = 'P0002';
  end if;
  perform require_permission(target.firm_id, 'reminders.record');
  if p_outcome is null or p_outcome not in ('answered', 'voicemail', 'no_answer', 'busy', 'failed',
                                            'wrong_person', 'unconfirmed', 'opted_out', 'hung_up') then
    raise exception 'unknown call outcome' using errcode = '22023';
  end if;
  select * into attempt_row from reminder_attempts
  where reminder_id = target.id and (call_sid = p_call_sid or (call_sid is null and outcome is null))
  order by attempt desc limit 1 for update;
  if not found then
    raise exception 'this reminder has no attempt on that call' using errcode = 'VL009';
  end if;
  if attempt_row.outcome is not null then
    return 'already';
  end if;
  update reminder_attempts
  set outcome = p_outcome, finished_at = now(), call_sid = coalesce(call_sid, p_call_sid)
  where id = attempt_row.id;
  perform reminder_after_attempt(target.id, p_outcome);
  insert into audit_log (firm_id, actor_id, action, entity_type, entity_id, detail)
  values (target.firm_id, auth.uid(), 'reminder.call_recorded', 'reminder', target.id,
          jsonb_build_object('attempt', attempt_row.attempt, 'outcome', p_outcome));
  return 'recorded';
end $$;

-- Marks the agent's own receipt for a reminder call as outbound, naming the
-- reminder, so cost reports can tell reminders from calls that came in.
-- Only a receipt this agent recorded in the last hour, still inbound, for
-- the reminder's own appointment. The agent.
create or replace function public.receipt_direction_record(p_receipt_id uuid, p_reminder_id uuid)
returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  receipt receipts%rowtype;
  target  reminders%rowtype;
begin
  select * into receipt from receipts where id = p_receipt_id and is_firm_member(firm_id) for update;
  select * into target from reminders where id = p_reminder_id and is_firm_member(firm_id);
  if receipt.id is null or target.id is null or receipt.firm_id <> target.firm_id then
    raise exception 'receipt or reminder not found' using errcode = 'P0002';
  end if;
  perform require_permission(receipt.firm_id, 'receipts.create');
  if receipt.recorded_by is distinct from auth.uid() or receipt.direction <> 'inbound'
     or receipt.created_at < now() - interval '1 hour'
     or receipt.appointment_id is distinct from target.appointment_id then
    raise exception 'only a new receipt of your own for the reminder''s appointment can be marked outbound';
  end if;
  update receipts set direction = 'outbound', reminder_id = target.id where id = receipt.id;
  insert into audit_log (firm_id, actor_id, action, entity_type, entity_id, detail)
  values (receipt.firm_id, auth.uid(), 'receipt.direction_recorded', 'receipt', receipt.id,
          jsonb_build_object('reminder_id', target.id));
end $$;

-- ------------------------------------------------------------ the console

-- Cancels a reminder that hasn't gone out. Admins, supervisors, and
-- adjusters. A reminder that was sent, skipped, or already cancelled is
-- refused with VL009.
create or replace function public.reminder_cancel(p_reminder_id uuid)
returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  target reminders%rowtype;
begin
  select * into target from reminders where id = p_reminder_id and is_firm_member(firm_id) for update;
  if not found then
    raise exception 'reminder not found' using errcode = 'P0002';
  end if;
  perform require_permission(target.firm_id, 'reminders.manage');
  if target.status <> 'pending' then
    raise exception 'the reminder is already %', target.status using errcode = 'VL009';
  end if;
  update reminders set status = 'cancelled', reason = 'cancelled_by_staff', cancelled_by = auth.uid(), updated_at = now()
  where id = target.id;
  insert into audit_log (firm_id, actor_id, action, entity_type, entity_id, detail)
  values (target.firm_id, auth.uid(), 'reminder.cancelled', 'reminder', target.id,
          jsonb_build_object('appointment_id', target.appointment_id, 'channel', target.channel));
end $$;

-- ------------------------------------------------------------ reset

-- The reset primitive, now also clearing what this migration added, after
-- the supervision tables and before the receipts that name a reminder's
-- appointment. Children go before parents.
create or replace function public.firm_wipe()
returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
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

revoke all on table public.contact_consents, public.reminders, public.reminder_attempts from anon, authenticated;
grant select on table public.contact_consents, public.reminders, public.reminder_attempts to anon, authenticated;
grant all on table public.contact_consents, public.reminders, public.reminder_attempts to service_role;

revoke execute on function public.reminder_contact_refusal(timestamptz, text, time, time) from public, anon, authenticated;
revoke execute on function public.reminder_after_attempt(uuid, text) from public, anon, authenticated;
revoke execute on function public.reminders_skip_opted_out(uuid, uuid, public.receipt_channel) from public, anon, authenticated;
revoke execute on function public.contact_opt_out_write(uuid, uuid, public.receipt_channel, text) from public, anon, authenticated;
revoke execute on function public.reminder_release_refusal(uuid) from public, anon, authenticated;
revoke execute on function public.reminders_schedule() from public, anon, authenticated;
revoke execute on function public.reminders_release(public.receipt_channel[], integer) from public, anon, authenticated;
revoke execute on function public.reminder_attempt_placed(uuid, text) from public, anon, authenticated;
revoke execute on function public.reminder_attempt_failed(uuid, text) from public, anon, authenticated;
revoke execute on function public.contact_consent_record(uuid, public.receipt_channel, text) from public, anon;
revoke execute on function public.contact_opt_out_record(uuid, public.receipt_channel) from public, anon;
revoke execute on function public.contact_opt_out_by_phone(uuid, text, public.receipt_channel) from public, anon;
revoke execute on function public.reminder_call_answered(uuid, text) from public, anon;
revoke execute on function public.reminder_call_outcome(uuid, text, text) from public, anon;
revoke execute on function public.receipt_direction_record(uuid, uuid) from public, anon;
revoke execute on function public.reminder_cancel(uuid) from public, anon;
revoke execute on function public.firm_wipe() from public, anon, authenticated;

grant execute on function public.contact_consent_record(uuid, public.receipt_channel, text) to authenticated, service_role;
grant execute on function public.contact_opt_out_record(uuid, public.receipt_channel) to authenticated, service_role;
grant execute on function public.contact_opt_out_by_phone(uuid, text, public.receipt_channel) to authenticated, service_role;
grant execute on function public.reminder_call_answered(uuid, text) to authenticated, service_role;
grant execute on function public.reminder_call_outcome(uuid, text, text) to authenticated, service_role;
grant execute on function public.receipt_direction_record(uuid, uuid) to authenticated, service_role;
grant execute on function public.reminder_cancel(uuid) to authenticated, service_role;
grant execute on function public.reminder_contact_refusal(timestamptz, text, time, time) to service_role;
grant execute on function public.reminders_schedule() to service_role;
grant execute on function public.reminders_release(public.receipt_channel[], integer) to service_role;
grant execute on function public.reminder_attempt_placed(uuid, text) to service_role;
grant execute on function public.reminder_attempt_failed(uuid, text) to service_role;
grant execute on function public.firm_wipe() to service_role;
