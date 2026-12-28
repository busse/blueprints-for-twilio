-- Costs that are known only after a conversation ends.
--
-- A receipt is written when a turn or a call ends. Twilio Conversation
-- Intelligence runs its summary operator after that, on the
-- CONVERSATION_END trigger, and its webhook arrives a few seconds later.
-- Each operator result in that webhook carries metadata.system
-- .inputCharacters and .outputCharacters, which Twilio's "Explore language
-- operator results" page says correspond to the billable input and output
-- units. The handler already stores the payload in intelligence_events, so
-- this migration reads the characters from it:
--
-- 1. intelligence_payload_operator_characters, the pure reader. The
--    TypeScript twin is operatorCharactersOf in
--    src/domain/operator-characters.ts.
-- 2. intelligence_events.operator_characters, a stored generated column.
-- 3. intelligence_operator_cost, the firm's operator characters and their
--    cost for a date range, for the ledger. It runs as the caller, so
--    row-level security scopes it to the caller's firm.
-- 4. usage_reconciliations, the account's usage records by day next to the
--    receipts and the operator cost, written by the usage report's --store
--    run with the service role. Usage records cover the whole account, every
--    firm together, so no API role reads this table.

-- ------------------------------------------------------------ the reader

-- The characters every operator result in a stored payload read and wrote,
-- input plus output. Null when the payload holds no operator result, or
-- when any result lacks either count as a whole number (a seeded event, a
-- form body, a payload too large to store, or a shape Twilio changed).
create or replace function public.intelligence_payload_operator_characters(p_payload jsonb)
returns integer
language sql immutable parallel safe as $$
  with results as (
    select result
    from jsonb_array_elements(
      case
        when jsonb_typeof(p_payload #> '{body,operatorResults}') = 'array' then p_payload #> '{body,operatorResults}'
        when jsonb_typeof(p_payload #> '{body,data,operatorResults}') = 'array' then p_payload #> '{body,data,operatorResults}'
        else '[]'::jsonb
      end) as result
  ),
  counted as (
    select
      case when jsonb_typeof(result #> '{metadata,system,inputCharacters}') = 'number'
            and (result #>> '{metadata,system,inputCharacters}') ~ '^[0-9]{1,9}$'
           then (result #>> '{metadata,system,inputCharacters}')::bigint end as input_characters,
      case when jsonb_typeof(result #> '{metadata,system,outputCharacters}') = 'number'
            and (result #>> '{metadata,system,outputCharacters}') ~ '^[0-9]{1,9}$'
           then (result #>> '{metadata,system,outputCharacters}')::bigint end as output_characters
    from results
  )
  select case
    when count(*) = 0 then null
    when bool_or(input_characters is null or output_characters is null) then null
    when sum(input_characters + output_characters) > 2147483647 then null
    else sum(input_characters + output_characters)::integer
  end
  from counted
$$;

alter table public.intelligence_events
  add column operator_characters integer
  generated always as (public.intelligence_payload_operator_characters(payload)) stored;

-- ------------------------------------------------------------ the firm's operator cost

-- The firm's Conversation Intelligence events received from p_from to p_to
-- by the firm's time zone, the characters measured in them, and their cost
-- at list prices. Each event is priced by the price list version in effect
-- on the day it was received. An event whose characters couldn't be read
-- counts as unmeasured and costs 0. Admins and supervisors only, like
-- cost_report.
create or replace function public.intelligence_operator_cost(p_firm_id uuid, p_from date, p_to date)
returns jsonb
language plpgsql stable as $$
declare
  zone   text;
  result jsonb;
begin
  if current_user <> 'service_role'
     and not public.has_firm_role(p_firm_id, array['admin', 'supervisor']::public.member_role[]) then
    raise exception 'the operator cost needs an admin or a supervisor of this firm' using errcode = '42501';
  end if;
  if p_from is null or p_to is null or p_to < p_from or p_to - p_from > 366 then
    raise exception 'the date range must run forward and cover at most 367 days';
  end if;
  select time_zone into zone from public.firms where id = p_firm_id;
  if not found then
    raise exception 'firm not found' using errcode = 'P0002';
  end if;

  with events as (
    select e.conversation_id, e.operator_characters, l.unit_quantity, l.price_micro_usd
    from public.intelligence_events e
    left join public.price_lines l
      on l.version = public.price_list_version_at(e.received_at)
     and l.item = 'intelligence_operator_characters'
     and l.model_id is null
    where e.firm_id = p_firm_id
      and (e.received_at at time zone zone)::date between p_from and p_to
  )
  select jsonb_build_object(
    'from', p_from,
    'to', p_to,
    'events', count(*),
    'measured_events', count(*) filter (where operator_characters is not null),
    'unmeasured_events', count(*) filter (where operator_characters is null),
    'unpriced_events', count(*) filter (where operator_characters is not null and price_micro_usd is null),
    'measured_conversations', count(distinct conversation_id) filter (where operator_characters is not null),
    'characters', coalesce(sum(operator_characters), 0),
    'cost_micro_usd', coalesce(sum(public.cost_round(operator_characters, price_micro_usd, unit_quantity))
                                 filter (where operator_characters is not null and price_micro_usd is not null), 0))
  into result
  from events;
  return result;
end $$;

-- ------------------------------------------------------------ reconciliation by day

-- One row per UTC day and product: what Twilio's usage records billed, what
-- the receipts recorded by the channels estimated, and the operator cost
-- measured after conversations ended. The difference is what neither
-- figure covers. Rows are replaced when the report stores the same day
-- again, since Twilio's records for a day can change until it closes.
create table public.usage_reconciliations (
  usage_day            date not null,
  product              text not null check (product ~ '^[a-z_]{1,40}$'),
  billed_micro_usd     bigint not null,
  receipts_micro_usd   bigint not null check (receipts_micro_usd >= 0),
  after_end_micro_usd  bigint not null default 0 check (after_end_micro_usd >= 0),
  difference_micro_usd bigint generated always as (billed_micro_usd - receipts_micro_usd - after_end_micro_usd) stored,
  usage_quantity       text not null default '' check (length(usage_quantity) <= 200),
  recorded_at          timestamptz not null default now(),
  primary key (usage_day, product)
);

-- No policies on purpose. Only the service role reads or writes it.
alter table public.usage_reconciliations enable row level security;

-- ------------------------------------------------------------ grants

revoke all on table public.usage_reconciliations from anon, authenticated;
grant select on table public.usage_reconciliations to anon, authenticated;
grant all on table public.usage_reconciliations to service_role;

revoke execute on function public.intelligence_payload_operator_characters(jsonb) from public, anon;
revoke execute on function public.intelligence_operator_cost(uuid, date, date) from public, anon;
grant execute on function public.intelligence_payload_operator_characters(jsonb) to authenticated, service_role;
grant execute on function public.intelligence_operator_cost(uuid, date, date) to authenticated, service_role;
