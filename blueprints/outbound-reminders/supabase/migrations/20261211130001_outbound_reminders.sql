-- Outbound reminders for one business: consent per channel, opt-outs, quiet
-- hours inside fixed contact hours, the reminders the scheduler makes, each
-- attempt to reach a customer, and the open times a reminder call can move
-- a visit to. Cut from the working demo's reminders migration and trimmed
-- to one business, so no row carries a tenant id. WRITEUP.md explains each
-- decision.
--
-- Where each rule is enforced:
--
--   who may be contacted   reminders_release refuses a reminder whose
--                          customer has no consent for the channel, or opted
--                          out of it (contact_consents)
--   when                   reminders_release refuses outside the fixed
--                          contact hours (8:00am to 8:50pm local, no setting
--                          changes them) and inside the business's quiet
--                          hours
--   which visit            reminders_release refuses a reminder whose visit
--                          moved, was cancelled, or is too close
--   only once              reminders_release moves each reminder from
--                          pending to sending under a row lock that skips
--                          rows another run holds, so two runs never take
--                          the same reminder
--
-- Every function runs as the caller, and only the service role may call
-- them. No API role can read or write a table (see the grants at the end).
--
-- Error codes used here:
--   P0002  the reminder or appointment is missing
--   22023  an argument is malformed
--   VL009  the reminder can no longer change, or the call doesn't match it
--   VL010  the time asked for isn't one of the open times

create type public.contact_channel as enum ('voice', 'sms');

-- ------------------------------------------------------------ tables

-- The business and its reminder settings, in one row. Quiet hours are the
-- business's to set. The fixed contact hours aren't a setting:
-- reminder_contact_refusal holds them.
create table public.business_settings (
  id                      boolean primary key default true check (id),
  name                    text not null check (length(name) between 1 and 80),
  phone                   text not null check (phone ~ '^\+[1-9][0-9]{7,14}$'),
  time_zone               text not null check (time_zone ~ '^[A-Za-z]+(/[A-Za-z_]+)+$'),
  quiet_hours_start       time not null default '20:00',
  quiet_hours_end         time not null default '09:00',
  reminders_enabled       boolean not null default true,
  reminder_lead_hours     integer not null default 48 check (reminder_lead_hours between 2 and 168),
  reminder_min_lead_hours integer not null default 2 check (reminder_min_lead_hours between 1 and 48),
  reminder_max_attempts   integer not null default 3 check (reminder_max_attempts between 1 and 5),
  reminder_retry_minutes  integer not null default 120 check (reminder_retry_minutes between 30 and 1440),
  reminder_channels       public.contact_channel[] not null default array['voice']::public.contact_channel[]
    check (cardinality(reminder_channels) between 1 and 2),
  constraint business_settings_reminder_leads check (reminder_min_lead_hours < reminder_lead_hours)
);

create table public.customers (
  id        uuid primary key default gen_random_uuid(),
  full_name text not null check (length(full_name) between 1 and 80),
  phone     text not null check (phone ~ '^\+[1-9][0-9]{7,14}$')
);

create table public.appointments (
  id            uuid primary key default gen_random_uuid(),
  customer_id   uuid not null references public.customers (id) on delete cascade,
  service       text not null check (length(service) between 1 and 80),
  engineer_name text not null check (length(engineer_name) between 1 and 80),
  starts_at     timestamptz not null,
  ends_at       timestamptz not null,
  status        text not null default 'scheduled' check (status in ('scheduled', 'confirmed', 'completed', 'cancelled')),
  updated_at    timestamptz not null default now(),
  check (ends_at > starts_at)
);

-- One row per customer and channel: whether they agreed to automated
-- contact on it or opted out, and when and how that was recorded. No row
-- means no consent. An opt-out stays until a new consent is recorded.
create table public.contact_consents (
  customer_id uuid not null references public.customers (id) on delete cascade,
  channel     public.contact_channel not null,
  status      text not null check (status in ('consented', 'opted_out')),
  source      text not null check (source in ('booking', 'phone_call', 'sms_reply', 'stop_request', 'staff')),
  recorded_at timestamptz not null default now(),
  primary key (customer_id, channel),
  constraint contact_consents_source_fits check ((status = 'consented') = (source in ('booking', 'phone_call', 'sms_reply')))
);

-- One reminder for one visit time on one channel. A visit that moves gets
-- a new reminder for its new time, and the old one is skipped with
-- appointment_changed.
--
-- status    pending    waiting for its due time, or deferred with a reason
--           sending    taken by a run, which is placing the call or text
--           calling    a call was placed, waiting for how it went
--           completed  the customer was reached
--           skipped    refused for good, with a reason
--           exhausted  every attempt the settings allow was used
create table public.reminders (
  id                    uuid primary key default gen_random_uuid(),
  appointment_id        uuid not null references public.appointments (id) on delete cascade,
  customer_id           uuid not null references public.customers (id) on delete cascade,
  channel               public.contact_channel not null,
  appointment_starts_at timestamptz not null,
  due_at                timestamptz not null,
  status                text not null default 'pending'
    check (status in ('pending', 'sending', 'calling', 'completed', 'skipped', 'exhausted')),
  attempts              integer not null default 0 check (attempts between 0 and 5),
  reason                text check (reason ~ '^[a-z_]{1,40}$'),
  updated_at            timestamptz not null default now(),
  unique (appointment_id, channel, appointment_starts_at)
);

create index reminders_pending_due_idx on public.reminders (due_at) where status = 'pending';

-- Each try at one reminder. The outcome is null while the try is in
-- flight. A call's CallSid is stored once Twilio returns it.
create table public.reminder_attempts (
  id          uuid primary key default gen_random_uuid(),
  reminder_id uuid not null references public.reminders (id) on delete cascade,
  attempt     integer not null check (attempt between 1 and 5),
  channel     public.contact_channel not null,
  call_sid    text unique check (call_sid ~ '^CA[0-9a-f]{32}$'),
  outcome     text check (outcome in (
    'sent', 'answered', 'voicemail', 'no_answer', 'busy', 'failed', 'send_failed',
    'wrong_person', 'unconfirmed', 'opted_out', 'hung_up'
  )),
  detail      text check (detail ~ '^[a-z0-9_]{1,40}$'),
  started_at  timestamptz not null default now(),
  finished_at timestamptz,
  unique (reminder_id, attempt),
  constraint reminder_attempts_finished_shape check ((outcome is null) = (finished_at is null))
);

-- Row-level security on, with no policies: every API role but the service
-- role reads and writes nothing.
alter table public.business_settings enable row level security;
alter table public.customers         enable row level security;
alter table public.appointments      enable row level security;
alter table public.contact_consents  enable row level security;
alter table public.reminders         enable row level security;
alter table public.reminder_attempts enable row level security;

-- ------------------------------------------------------------ the contact window

-- Why contact at p_at is refused for someone in p_time_zone, or null when
-- it's allowed. The fixed outer limits come first and no setting changes
-- them: nothing before 8:00am, and nothing released from 8:50pm, so a call
-- that rings and runs to its 10 minute limit ends by about 9:00pm. The
-- business's quiet hours can only add to that. A quiet window whose start
-- is after its end wraps midnight.
create function public.reminder_contact_refusal(p_at timestamptz, p_time_zone text, p_quiet_start time, p_quiet_end time)
returns text
language sql stable set search_path = public, pg_temp as $$
  select case
    when local_time < time '08:00' or local_time >= time '20:50' then 'outside_contact_hours'
    when p_quiet_start < p_quiet_end and local_time >= p_quiet_start and local_time < p_quiet_end then 'quiet_hours'
    when p_quiet_start > p_quiet_end and (local_time >= p_quiet_start or local_time < p_quiet_end) then 'quiet_hours'
    else null
  end
  from (select (p_at at time zone p_time_zone)::time as local_time) as local
$$;

-- ------------------------------------------------------------ consent and opt-out

-- What a finished attempt does to its reminder: reached means completed,
-- an opt-out means skipped for good, and anything else tries again after
-- the business's spacing until the attempts run out.
create function public.reminder_after_attempt(p_reminder_id uuid, p_outcome text)
returns void
language plpgsql set search_path = public, pg_temp as $$
declare
  target   reminders%rowtype;
  settings business_settings%rowtype;
begin
  select * into target from reminders where id = p_reminder_id for update;
  select * into settings from business_settings;
  if p_outcome in ('answered', 'sent') then
    update reminders set status = 'completed', reason = null, updated_at = now() where id = target.id;
  elsif p_outcome = 'opted_out' then
    update reminders set status = 'skipped', reason = 'opted_out', updated_at = now() where id = target.id;
  elsif target.attempts >= settings.reminder_max_attempts then
    update reminders set status = 'exhausted', reason = p_outcome, updated_at = now() where id = target.id;
  else
    update reminders
    set status = 'pending', reason = p_outcome, due_at = now() + make_interval(mins => settings.reminder_retry_minutes), updated_at = now()
    where id = target.id;
  end if;
end $$;

-- Records that a customer agreed to automated contact on a channel, and how.
-- A consent replaces an earlier opt-out, and reminders for upcoming visits
-- that were skipped for want of consent wait again. Only a person can say
-- someone agreed, so the call never calls this.
create function public.contact_consent_record(p_customer_id uuid, p_channel public.contact_channel, p_source text)
returns void
language plpgsql set search_path = public, pg_temp as $$
begin
  if p_channel is null or p_source is null or p_source not in ('booking', 'phone_call', 'sms_reply') then
    raise exception 'say how the customer gave consent: booking, phone_call, or sms_reply' using errcode = '22023';
  end if;
  insert into contact_consents (customer_id, channel, status, source, recorded_at)
  values (p_customer_id, p_channel, 'consented', p_source, now())
  on conflict (customer_id, channel) do update set status = 'consented', source = excluded.source, recorded_at = excluded.recorded_at;
  update reminders r set status = 'pending', reason = null, due_at = now(), updated_at = now()
  from appointments a
  where r.customer_id = p_customer_id and r.channel = p_channel and r.status = 'skipped' and r.reason in ('no_consent', 'opted_out')
    and a.id = r.appointment_id and a.starts_at = r.appointment_starts_at and a.starts_at > now();
end $$;

-- Records an opt-out the channel code heard: a caller who said "stop
-- calling me", or a text that said STOP. Every customer with that number
-- is opted out of that channel, since the person holding the number asked,
-- and their waiting reminders on it are skipped at once. A reminder already
-- on a call is left to finish. No model decides this. Returns how many
-- customers it opted out.
create function public.contact_opt_out_by_phone(p_phone text, p_channel public.contact_channel)
returns integer
language plpgsql set search_path = public, pg_temp as $$
declare
  opted integer;
begin
  if p_channel is null or p_phone is null or p_phone !~ '^\+[1-9][0-9]{7,14}$' then
    raise exception 'a channel and an E.164 number are required' using errcode = '22023';
  end if;
  insert into contact_consents (customer_id, channel, status, source, recorded_at)
  select id, p_channel, 'opted_out', 'stop_request', now() from customers where phone = p_phone
  on conflict (customer_id, channel) do update set status = 'opted_out', source = 'stop_request', recorded_at = now();
  get diagnostics opted = row_count;
  update reminders set status = 'skipped', reason = 'opted_out', updated_at = now()
  where channel = p_channel and status = 'pending' and customer_id in (select id from customers where phone = p_phone);
  return opted;
end $$;

-- ------------------------------------------------------------ the scheduler

-- Makes a reminder for each upcoming visit once it's inside the lead time,
-- one per channel the business uses. A visit that a reminder already
-- reached in that window, on that channel, gets no second one, so a
-- customer who moved their visit on a reminder call isn't called again
-- about the new time. Returns how many it made.
create function public.reminders_schedule()
returns integer
language plpgsql set search_path = public, pg_temp as $$
declare
  made integer;
begin
  insert into reminders (appointment_id, customer_id, channel, appointment_starts_at, due_at)
  select a.id, a.customer_id, picked.channel, a.starts_at, greatest(now(), a.starts_at - make_interval(hours => s.reminder_lead_hours))
  from appointments a
  cross join business_settings s
  cross join lateral unnest(s.reminder_channels) as picked(channel)
  where s.reminders_enabled
    and a.status in ('scheduled', 'confirmed')
    and a.starts_at > now() + make_interval(hours => s.reminder_min_lead_hours)
    and a.starts_at <= now() + make_interval(hours => s.reminder_lead_hours)
    and not exists (
      select 1 from reminders done
      where done.appointment_id = a.id and done.channel = picked.channel and done.status = 'completed'
        and done.updated_at > now() - make_interval(hours => s.reminder_lead_hours)
    )
  on conflict (appointment_id, channel, appointment_starts_at) do nothing;
  get diagnostics made = row_count;
  return made;
end $$;

-- Why one reminder can't be released now, or null when it can. Permanent
-- reasons skip it. The others defer it (see reminders_release).
create function public.reminder_release_refusal(p_reminder_id uuid)
returns text
language plpgsql stable set search_path = public, pg_temp as $$
declare
  target   reminders%rowtype;
  visit    appointments%rowtype;
  settings business_settings%rowtype;
  consent  contact_consents%rowtype;
begin
  select * into target from reminders where id = p_reminder_id;
  select * into visit from appointments where id = target.appointment_id;
  select * into settings from business_settings;
  if visit.status = 'cancelled' then return 'appointment_cancelled'; end if;
  if visit.status = 'completed' then return 'appointment_completed'; end if;
  if visit.starts_at <> target.appointment_starts_at then return 'appointment_changed'; end if;
  if visit.starts_at <= now() + make_interval(hours => settings.reminder_min_lead_hours) then return 'too_close'; end if;
  if target.attempts >= settings.reminder_max_attempts then return 'attempts_used'; end if;
  if not settings.reminders_enabled or not (target.channel = any (settings.reminder_channels)) then return 'reminders_off'; end if;
  select * into consent from contact_consents where customer_id = target.customer_id and channel = target.channel;
  if not found then return 'no_consent'; end if;
  if consent.status = 'opted_out' then return 'opted_out'; end if;
  return reminder_contact_refusal(now(), settings.time_zone, settings.quiet_hours_start, settings.quiet_hours_end);
end $$;

-- Takes the reminders that are due and may go now, for the channels that
-- have a sender, and returns them for the job to place. Each one moves from
-- pending to sending, with a new attempt row, in the same statement that
-- locks it, and rows another run holds are skipped, so two runs at once
-- never take the same reminder. Every refusal stores its reason: a
-- permanent one skips the reminder, and a passing one (quiet hours, the
-- contact hours, or no sender for the channel) leaves it pending and looks
-- again in 15 minutes.
create function public.reminders_release(p_channels public.contact_channel[], p_limit integer default 25)
returns jsonb
language plpgsql set search_path = public, pg_temp as $$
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
    if refusal is null and not (candidate.channel = any (coalesce(p_channels, array[]::public.contact_channel[]))) then
      refusal := 'no_sender';
    end if;
    if refusal in ('appointment_cancelled', 'appointment_completed', 'appointment_changed', 'too_close',
                   'reminders_off', 'opted_out', 'no_consent') then
      update reminders set status = 'skipped', reason = refusal, updated_at = now() where id = candidate.id;
    elsif refusal = 'attempts_used' then
      update reminders set status = 'exhausted', updated_at = now() where id = candidate.id;
    elsif refusal is not null then
      update reminders set reason = refusal, due_at = now() + interval '15 minutes', updated_at = now() where id = candidate.id;
    else
      update reminders set status = 'sending', attempts = attempts + 1, reason = null, updated_at = now() where id = candidate.id;
      insert into reminder_attempts (reminder_id, attempt, channel)
      values (candidate.id, candidate.attempts + 1, candidate.channel)
      returning id into attempt_id;
      released := released || jsonb_build_array((
        select jsonb_build_object(
          'reminder_id', candidate.id, 'attempt_id', attempt_id, 'attempt', candidate.attempts + 1,
          'channel', candidate.channel, 'business_name', s.name, 'time_zone', s.time_zone, 'phone', c.phone,
          'appointment_starts_at', a.starts_at, 'engineer_name', a.engineer_name)
        from business_settings s, customers c, appointments a
        where c.id = candidate.customer_id and a.id = candidate.appointment_id));
    end if;
  end loop;
  return released;
end $$;

-- The job placed the call or handed the text to its sender. A call waits
-- for how it went. A text is done.
create function public.reminder_attempt_placed(p_attempt_id uuid, p_call_sid text)
returns void
language plpgsql set search_path = public, pg_temp as $$
declare
  attempt_row reminder_attempts%rowtype;
begin
  select * into attempt_row from reminder_attempts where id = p_attempt_id for update;
  if not found or attempt_row.outcome is not null then
    raise exception 'reminder attempt not found or already finished' using errcode = 'P0002';
  end if;
  if attempt_row.channel = 'voice' then
    update reminder_attempts set call_sid = coalesce(call_sid, p_call_sid) where id = attempt_row.id;
    update reminders set status = 'calling', updated_at = now() where id = attempt_row.reminder_id and status = 'sending';
  else
    update reminder_attempts set outcome = 'sent', finished_at = now() where id = attempt_row.id;
    perform reminder_after_attempt(attempt_row.reminder_id, 'sent');
  end if;
end $$;

-- The call or text couldn't be placed. The detail is a short code, never
-- the provider's message.
create function public.reminder_attempt_failed(p_attempt_id uuid, p_detail text)
returns void
language plpgsql set search_path = public, pg_temp as $$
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

-- ------------------------------------------------------------ the call

-- The business's name, for the voicemail.
create function public.business_name()
returns text
language sql stable set search_path = public, pg_temp as $$
  select name from business_settings
$$;

-- Twilio asked for the reminder call's TwiML: the call was answered. Ties
-- the call to the reminder's attempt in flight and returns who the call is
-- for, so the call can check it reached that number and ask for them by
-- name. It returns nothing about the visit.
create function public.reminder_call_answered(p_reminder_id uuid, p_call_sid text)
returns jsonb
language plpgsql set search_path = public, pg_temp as $$
declare
  target      reminders%rowtype;
  attempt_row reminder_attempts%rowtype;
begin
  select * into target from reminders where id = p_reminder_id for update;
  if not found then
    raise exception 'reminder not found' using errcode = 'P0002';
  end if;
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
    select jsonb_build_object('phone', c.phone, 'full_name', c.full_name, 'business_name', s.name)
    from customers c, business_settings s where c.id = target.customer_id);
end $$;

-- How a reminder call went. The first outcome for the attempt wins, and a
-- later one answers 'already', so the call and the status callback can both
-- report without counting twice.
create function public.reminder_call_outcome(p_reminder_id uuid, p_call_sid text, p_outcome text)
returns text
language plpgsql set search_path = public, pg_temp as $$
declare
  target      reminders%rowtype;
  attempt_row reminder_attempts%rowtype;
begin
  select * into target from reminders where id = p_reminder_id for update;
  if not found then
    raise exception 'reminder not found' using errcode = 'P0002';
  end if;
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
  update reminder_attempts set outcome = p_outcome, finished_at = now(), call_sid = coalesce(call_sid, p_call_sid)
  where id = attempt_row.id;
  perform reminder_after_attempt(target.id, p_outcome);
  return 'recorded';
end $$;

-- The visit a reminder call is about, for that call only, and only once the
-- call has recorded that the customer confirmed who they are: the latest
-- attempt on this CallSid ended 'answered' in the last 15 minutes. Before
-- that, it refuses with VL009, so the call can't read the visit early even
-- if its code were wrong.
create function public.reminder_visit(p_reminder_id uuid, p_call_sid text)
returns jsonb
language plpgsql stable set search_path = public, pg_temp as $$
declare
  target reminders%rowtype;
begin
  select * into target from reminders where id = p_reminder_id;
  if not found or not exists (
    select 1 from reminder_attempts
    where reminder_id = target.id and call_sid = p_call_sid and outcome = 'answered' and finished_at > now() - interval '15 minutes'
  ) then
    raise exception 'the customer has not confirmed who they are on this call' using errcode = 'VL009';
  end if;
  return (
    select jsonb_build_object('appointment_id', a.id, 'service', a.service, 'engineer_name', a.engineer_name,
                              'starts_at', a.starts_at, 'status', a.status, 'time_zone', s.time_zone)
    from appointments a, business_settings s
    where a.id = target.appointment_id and a.status in ('scheduled', 'confirmed') and a.starts_at > now());
end $$;

-- ------------------------------------------------------------ open times and rebooking

-- Open times for a visit: weekdays at 9:00am and 1:00pm local, over the
-- next 14 days, after the minimum lead time, never the visit's own time,
-- and overlapping none of the engineer's other visits.
create function public.open_times(p_appointment_id uuid, p_limit integer default 3)
returns table (starts_at timestamptz)
language sql stable set search_path = public, pg_temp as $$
  with target as (
    select * from appointments where id = p_appointment_id and status in ('scheduled', 'confirmed')
  ), candidates as (
    select ((now() at time zone s.time_zone)::date + offset_days + slot_time) at time zone s.time_zone as starts_at
    from business_settings s, generate_series(1, 14) as offset_days, unnest(array[time '09:00', time '13:00']) as slot_time
    where extract(isodow from (now() at time zone s.time_zone)::date + offset_days) between 1 and 5
  )
  select c.starts_at
  from candidates c, target t, business_settings s
  where c.starts_at > now() + make_interval(hours => s.reminder_min_lead_hours)
    and c.starts_at <> t.starts_at
    and not exists (
      select 1 from appointments other
      where other.id <> t.id and other.engineer_name = t.engineer_name and other.status in ('scheduled', 'confirmed')
        and tstzrange(other.starts_at, other.ends_at) && tstzrange(c.starts_at, c.starts_at + (t.ends_at - t.starts_at)))
  order by c.starts_at
  limit greatest(1, least(coalesce(p_limit, 3), 50))
$$;

create function public.appointment_confirm(p_appointment_id uuid)
returns void
language plpgsql set search_path = public, pg_temp as $$
begin
  update appointments set status = 'confirmed', updated_at = now() where id = p_appointment_id and status in ('scheduled', 'confirmed');
  if not found then
    raise exception 'no upcoming appointment to confirm' using errcode = 'P0002';
  end if;
end $$;

-- Moves a visit to one of its open times. Any other time is refused, so a
-- rebooking can't land on a weekend, at night, or on another visit.
create function public.appointment_reschedule(p_appointment_id uuid, p_starts_at timestamptz)
returns void
language plpgsql set search_path = public, pg_temp as $$
declare
  target appointments%rowtype;
begin
  select * into target from appointments where id = p_appointment_id and status in ('scheduled', 'confirmed') for update;
  if not found then
    raise exception 'no upcoming appointment to move' using errcode = 'P0002';
  end if;
  if p_starts_at is null or not exists (select 1 from open_times(target.id, 50) as open where open.starts_at = p_starts_at) then
    raise exception 'that time is not open' using errcode = 'VL010';
  end if;
  update appointments
  set starts_at = p_starts_at, ends_at = p_starts_at + (target.ends_at - target.starts_at), status = 'scheduled', updated_at = now()
  where id = target.id;
end $$;

-- ------------------------------------------------------------ grants

-- Only the service role reads, writes, or calls anything. Supabase's
-- default privileges would otherwise give the anon and authenticated roles
-- every table and function in public.
revoke all on all tables in schema public from anon, authenticated;
revoke execute on all functions in schema public from public, anon, authenticated;
grant all on all tables in schema public to service_role;
grant execute on all functions in schema public to service_role;
