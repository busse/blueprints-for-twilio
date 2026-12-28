-- The service operator: the company that runs Visitline for many firms. It
-- needs to see each firm's health without seeing any firm's data.
-- docs/service-operator.md describes the access model.
--
-- 1. An operator is a person in service_operators, outside every firm. A
--    user can't be both: a trigger on each table refuses the second role.
-- 2. No read policy names an operator, so every table reads as zero rows,
--    as it does for a stranger. The operator has no membership, so
--    is_firm_member and has_firm_role are false for every firm.
-- 3. The operator reads through the SECURITY DEFINER functions below, and
--    only through them. Each one checks require_service_operator first and
--    returns counts, sums, times, and the firm's name. None returns a row
--    of firm data, a person's name, a phone number, a claim number, or an
--    id other than the firm's slug.
-- 4. No firm role can call them: require_service_operator refuses every
--    caller who isn't an active operator with no membership (42501).

-- ------------------------------------------------------------ operators

create table public.service_operators (
  user_id      uuid primary key references auth.users (id) on delete cascade,
  display_name text not null check (length(trim(display_name)) between 1 and 80),
  active       boolean not null default true,
  created_at   timestamptz not null default now()
);

-- No policies: no API role reads it. The functions below read it as
-- their owner.
alter table public.service_operators enable row level security;

-- An operator holds no membership, and a member is never an operator.
create or replace function public.service_operator_separate()
returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if tg_table_name = 'memberships'
     and exists (select 1 from service_operators where user_id = new.user_id) then
    raise exception 'a service operator cannot hold a firm membership' using errcode = '23514';
  end if;
  if tg_table_name = 'service_operators'
     and exists (select 1 from memberships where user_id = new.user_id) then
    raise exception 'a firm member cannot be a service operator' using errcode = '23514';
  end if;
  return new;
end $$;

create trigger memberships_not_operator
  before insert or update of user_id on public.memberships
  for each row execute function public.service_operator_separate();

create trigger service_operators_not_member
  before insert or update of user_id on public.service_operators
  for each row execute function public.service_operator_separate();

-- Raises 42501 unless the caller is an active service operator with no
-- firm membership. Internal.
create or replace function public.require_service_operator()
returns void
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  if auth.uid() is null
     or not exists (select 1 from service_operators where user_id = auth.uid() and active)
     or exists (select 1 from memberships where user_id = auth.uid()) then
    raise exception 'requires the service operator role' using errcode = '42501';
  end if;
end $$;

-- The caller's operator name, or null for anyone else. The sign-in route
-- uses it to send an operator to the operator's page. Any signed-in user
-- may call it, and it says nothing about anyone but the caller.
create or replace function public.service_operator_whoami()
returns text
language sql stable security definer set search_path = public, pg_temp as $$
  select o.display_name from service_operators o
  where o.user_id = auth.uid() and o.active
    and not exists (select 1 from memberships m where m.user_id = auth.uid())
$$;

-- ------------------------------------------------------------ health figures

-- How many days back the figures read. A fixed range of 1 to 90.
create or replace function public.operator_days(p_days integer)
returns integer
language plpgsql immutable set search_path = public, pg_temp as $$
begin
  if p_days is null or p_days not between 1 and 90 then
    raise exception 'choose 1 to 90 days' using errcode = '22023';
  end if;
  return p_days;
end $$;

-- One row per firm: counts and totals only.
--   conversations          receipts grouped as src/domain/outcomes.ts groups
--                          them: one policyholder, one channel, each receipt
--                          within 24 hours of the one before
--   receipts               conversation turns recorded
--   estimated_cost_micro_usd  the sum of the receipts' estimated cost
--   partial_receipts       receipts with a figure the channel didn't measure
--   handoffs_waiting       open handoffs, at any age
--   proposals_waiting      pending proposals still before their deadline
--   flags_waiting          supervision flags with no ruling
--   passkey_signoff        true unless the service role turned the
--                          session-only path back on for the firm
--   deciders, deciders_with_passkey  active admins and supervisors, and how
--                          many of them have a passkey that isn't removed
create or replace function public.operator_firm_health(p_days integer default 30)
returns table (
  firm_slug                 text,
  firm_name                 text,
  conversations             bigint,
  receipts                  bigint,
  estimated_cost_micro_usd  bigint,
  partial_receipts          bigint,
  handoffs_waiting          bigint,
  proposals_waiting         bigint,
  flags_waiting             bigint,
  passkey_signoff           boolean,
  deciders                  bigint,
  deciders_with_passkey     bigint)
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  since timestamptz;
begin
  perform require_service_operator();
  since := now() - make_interval(days => operator_days(p_days));
  return query
  with turns as (
    select r.firm_id, r.channel, r.created_at, r.estimated_cost_micro_usd, r.cost_partial,
           coalesce(c.policyholder_id, ac.policyholder_id) as holder
    from receipts r
    left join claims c on c.id = r.claim_id
    left join appointments a on a.id = r.appointment_id
    left join claims ac on ac.id = a.claim_id
    where r.created_at >= since
  ),
  ordered as (
    select t.*, lag(t.created_at) over (partition by t.firm_id, t.holder, t.channel order by t.created_at) as previous_at
    from turns t
  ),
  per_firm as (
    select o.firm_id,
           count(*) filter (where o.previous_at is null or o.created_at - o.previous_at > interval '24 hours') as conversations,
           count(*) as receipts,
           coalesce(sum(o.estimated_cost_micro_usd), 0)::bigint as cost,
           count(*) filter (where o.cost_partial) as partial
    from ordered o
    group by o.firm_id
  )
  select f.slug, f.name,
         coalesce(p.conversations, 0), coalesce(p.receipts, 0), coalesce(p.cost, 0), coalesce(p.partial, 0),
         (select count(*) from handoffs h where h.firm_id = f.id and h.status = 'open'),
         (select count(*) from proposals q where q.firm_id = f.id and q.status = 'pending' and q.expires_at > now()),
         (select count(*) from supervision_flags s where s.firm_id = f.id and s.state = 'open'),
         not exists (select 1 from approval_settings s where s.firm_id = f.id and s.session_signoff_allowed),
         (select count(*) from memberships m where m.firm_id = f.id and m.active and m.role in ('admin', 'supervisor')),
         (select count(distinct m.user_id) from memberships m
            join passkey_credentials k on k.firm_id = m.firm_id and k.user_id = m.user_id and k.removed_at is null
            where m.firm_id = f.id and m.active and m.role in ('admin', 'supervisor'))
  from firms f
  left join per_firm p on p.firm_id = f.id
  order by f.name;
end $$;

-- Receipts by outcome, per firm, over the range.
create or replace function public.operator_outcome_counts(p_days integer default 30)
returns table (firm_slug text, outcome text, receipts bigint)
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  perform require_service_operator();
  return query
  select f.slug, r.outcome::text, count(*)
  from receipts r join firms f on f.id = r.firm_id
  where r.created_at >= now() - make_interval(days => operator_days(p_days))
  group by f.slug, r.outcome
  order by f.slug, r.outcome::text;
end $$;

-- Reminders skipped, exhausted, or waiting with a reason, per firm and
-- reason, over the range.
create or replace function public.operator_reminder_reasons(p_days integer default 30)
returns table (firm_slug text, status text, reason text, reminders bigint)
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  perform require_service_operator();
  return query
  select f.slug, r.status, coalesce(r.reason, 'none'), count(*)
  from reminders r join firms f on f.id = r.firm_id
  where r.updated_at >= now() - make_interval(days => operator_days(p_days))
    and (r.status in ('skipped', 'exhausted') or (r.status = 'pending' and r.reason is not null))
  group by f.slug, r.status, coalesce(r.reason, 'none')
  order by f.slug, r.status, coalesce(r.reason, 'none');
end $$;

-- What applies to the whole service: whether passkey sign-off has its
-- verifier key, and the last successful reset and seed runs.
create or replace function public.operator_service_status()
returns table (verifier_configured boolean, last_reset_at timestamptz, last_seed_at timestamptz)
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  perform require_service_operator();
  return query
  select exists (select 1 from passkey_verifier),
         (select max(j.finished_at) from job_runs j where j.job = 'reset' and j.ok),
         (select max(j.finished_at) from job_runs j where j.job = 'seed' and j.ok);
end $$;

-- ------------------------------------------------------------ grants

revoke all on table public.service_operators from anon, authenticated;
grant select on table public.service_operators to anon, authenticated;
grant all on table public.service_operators to service_role;

revoke execute on function public.service_operator_separate() from public, anon, authenticated;
revoke execute on function public.require_service_operator() from public, anon, authenticated;
revoke execute on function public.operator_days(integer) from public, anon, authenticated;
revoke execute on function public.service_operator_whoami() from public, anon;
revoke execute on function public.operator_firm_health(integer) from public, anon;
revoke execute on function public.operator_outcome_counts(integer) from public, anon;
revoke execute on function public.operator_reminder_reasons(integer) from public, anon;
revoke execute on function public.operator_service_status() from public, anon;

grant execute on function public.service_operator_whoami() to authenticated, service_role;
grant execute on function public.operator_firm_health(integer) to authenticated;
grant execute on function public.operator_outcome_counts(integer) to authenticated;
grant execute on function public.operator_reminder_reasons(integer) to authenticated;
grant execute on function public.operator_service_status() to authenticated;
