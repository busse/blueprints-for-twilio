-- Custom Twilio Conversation Intelligence language operators, priced as
-- Twilio prices them, and one stored row for each operator result.
--
-- Twilio prices Twilio-authored operators at one rate on input and output
-- characters together, and custom operators at one rate on input and a
-- higher one on output. A result doesn't say which kind produced it. The
-- database decides from the operator's id: an id Twilio publishes for one
-- of its own operators is Twilio-authored, and every other id is custom.
-- The webhook also records why it gave a row its kind, since only the
-- Worker knows the ids of the operators the app created. A custom result
-- whose operator the app didn't create is priced as custom by assumption,
-- and intelligence_operator_cost counts those.
--
-- 1. Price list version 2026-12-12. It repeats every line of 2026-12-11 and
--    adds the two custom operator prices, read December 11, 2026 on
--    https://www.twilio.com/en-us/products/conversational-ai/pricing:
--    "Custom Language Operators - input" at $0.002 and "Custom Language
--    Operators - output" at $0.018, each per 1,000 characters. No earlier
--    version is edited, so a custom result received before December 12
--    counts as unpriced.
-- 2. intelligence_twilio_authored_operator_ids, the ids Twilio publishes.
-- 3. intelligence_payload_operator_part and intelligence_payload_operator_kind,
--    pure readers of a stored payload, and four stored generated columns
--    built from them. The TypeScript twins are in
--    src/domain/operator-characters.ts.
-- 4. intelligence_events.operator_kind_basis, which the webhook sets.
-- 5. intelligence_event_record, restated with p_operator_kind_basis, which
--    defaults to null so earlier callers store what they stored before.
-- 6. intelligence_operator_cost, restated to price each part at its own
--    price and to count unpriced and assumed results.
--
-- The webhook now stores one row for each operator result in a delivery.
-- Rows stored earlier keep the whole delivery, and the readers here add up
-- every result in a row, so both price the same way.

-- ------------------------------------------------------------ price list version 2026-12-12

insert into public.price_list_versions (version, effective_from) values ('2026-12-12', '2026-12-12');

insert into public.price_lines
  (version, effective_from, item, model_id, unit, unit_quantity, price_micro_usd, source_url, read_on)
select '2026-12-12', '2026-12-12', item, model_id, unit, unit_quantity, price_micro_usd, source_url, read_on
from public.price_lines where version = '2026-12-11';

insert into public.price_lines
  (version, effective_from, item, model_id, unit, unit_quantity, price_micro_usd, source_url, read_on)
values
  ('2026-12-12', '2026-12-12', 'intelligence_custom_operator_input_characters', null,
   'per 1,000 input characters of custom Conversation Intelligence language operators', 1000, 2000,
   'https://www.twilio.com/en-us/products/conversational-ai/pricing', '2026-12-11'),
  ('2026-12-12', '2026-12-12', 'intelligence_custom_operator_output_characters', null,
   'per 1,000 output characters of custom Conversation Intelligence language operators', 1000, 18000,
   'https://www.twilio.com/en-us/products/conversational-ai/pricing', '2026-12-11');

-- ------------------------------------------------------------ the operator's kind

-- Every Twilio-authored language operator id on "Use Twilio-authored
-- language operators"
-- (https://www.twilio.com/docs/conversations/intelligence/use-twilio-authored-language-operators),
-- read December 11, 2026. The TypeScript twin is
-- TWILIO_AUTHORED_OPERATOR_IDS.
create or replace function public.intelligence_twilio_authored_operator_ids()
returns text[]
language sql immutable parallel safe as $$
  select array[
    'intelligence_operator_01kf34tcyefpyb1t4m0nbd8rxg',
    'intelligence_operator_01kea27sy7ffsafmtsfp17nzx4',
    'intelligence_operator_01kcv35pnkeysaf6z6cqtbpegn',
    'intelligence_operator_01kcrvw16kfa88qvgrfmr7y151',
    'intelligence_operator_04aesmz370ev5vz77jed2vec1k',
    'intelligence_operator_01m4wvhe37ebarkr9wbhy2w3n4'
  ]::text[]
$$;

-- One part of a stored payload's characters: 'twilio_authored' (input plus
-- output of Twilio-authored operators), 'custom_input', or 'custom_output'.
-- Null when the payload holds no operator result, when any result lacks
-- either count as a whole number, or when the part is too large for an
-- integer. The TypeScript twin is operatorPartOf.
create or replace function public.intelligence_payload_operator_part(p_payload jsonb, p_part text)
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
           then (result #>> '{metadata,system,outputCharacters}')::bigint end as output_characters,
      coalesce(jsonb_typeof(result #> '{operator,id}') = 'string'
               and (result #>> '{operator,id}') = any(public.intelligence_twilio_authored_operator_ids()), false) as twilio_authored
    from results
  ),
  parts as (
    select
      count(*) as results,
      bool_or(input_characters is null or output_characters is null) as unreadable,
      sum(case
            when p_part = 'twilio_authored' and twilio_authored then input_characters + output_characters
            when p_part = 'custom_input' and not twilio_authored then input_characters
            when p_part = 'custom_output' and not twilio_authored then output_characters
            else 0
          end) as total
    from counted
  )
  select case
    when p_part not in ('twilio_authored', 'custom_input', 'custom_output') then null
    when results = 0 or unreadable then null
    when total > 2147483647 then null
    else total::integer
  end
  from parts
$$;

-- The kind of every operator result in a stored payload: 'twilio_authored',
-- 'custom', 'mixed' when a row stored before one row per result holds both,
-- or null when it holds no result. The TypeScript twin is operatorKindOf.
create or replace function public.intelligence_payload_operator_kind(p_payload jsonb)
returns text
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
  kinds as (
    select distinct
      case when coalesce(jsonb_typeof(result #> '{operator,id}') = 'string'
                         and (result #>> '{operator,id}') = any(public.intelligence_twilio_authored_operator_ids()), false)
           then 'twilio_authored' else 'custom' end as kind
    from results
  )
  select case when count(*) = 0 then null when count(*) > 1 then 'mixed' else min(kind) end
  from kinds
$$;

alter table public.intelligence_events
  add column twilio_authored_characters integer
    generated always as (public.intelligence_payload_operator_part(payload, 'twilio_authored')) stored,
  add column custom_input_characters integer
    generated always as (public.intelligence_payload_operator_part(payload, 'custom_input')) stored,
  add column custom_output_characters integer
    generated always as (public.intelligence_payload_operator_part(payload, 'custom_output')) stored,
  add column operator_kind text
    generated always as (public.intelligence_payload_operator_kind(payload)) stored,
  -- Why the webhook gave the row its kind. Null on rows stored before it
  -- recorded one, and on seeded rows.
  --   twilio_published_id  Twilio publishes the operator's id
  --   created_by_app       the app created the operator (TWILIO_SUPERVISION_OPERATOR_*)
  --   assumed              neither, so the row is priced as custom by assumption
  add column operator_kind_basis text
    check (operator_kind_basis in ('twilio_published_id', 'created_by_app', 'assumed'));

-- ------------------------------------------------------------ intelligence_event_record

-- As before, with p_operator_kind_basis. Stores one Conversation
-- Intelligence result for a conversation this firm's channels handled.
-- The conversation must be this firm's, or the call is refused with P0002.
-- Answers 'recorded', or 'duplicate' when the firm already holds an event
-- with this key.
drop function public.intelligence_event_record(uuid, text, text, text, text, double precision, text, jsonb);

create or replace function public.intelligence_event_record(
  p_firm_id             uuid,
  p_conversation_id     text,
  p_event_key           text,
  p_operator_name       text,
  p_sentiment_label     text,
  p_sentiment_score     double precision,
  p_summary             text,
  p_payload             jsonb,
  p_operator_kind_basis text default null)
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
    summary, payload, operator_kind_basis, recorded_by)
  values (
    p_firm_id, p_conversation_id, p_event_key, p_operator_name, p_sentiment_label, p_sentiment_score,
    p_summary, p_payload, p_operator_kind_basis, auth.uid())
  on conflict (firm_id, event_key) do nothing
  returning id into new_id;
  if new_id is null then
    return 'duplicate';
  end if;

  insert into audit_log (firm_id, actor_id, action, entity_type, entity_id, detail)
  values (p_firm_id, auth.uid(), 'intelligence_event.recorded', 'intelligence_event', new_id,
          jsonb_build_object('operator_name', p_operator_name, 'sentiment_label', p_sentiment_label,
                             'has_summary', p_summary is not null,
                             'operator_kind_basis', p_operator_kind_basis));
  return 'recorded';
end $$;

-- ------------------------------------------------------------ the firm's operator cost

-- The firm's Conversation Intelligence results received from p_from to p_to
-- by the firm's time zone, the characters measured in them, and their cost
-- at list prices. Each result is priced by the price list version in effect
-- on the UTC day it was received, each part at its own price and rounded on
-- its own. A result whose characters couldn't be read is unmeasured and
-- costs 0. A measured part above 0 with no price in its version costs 0 and
-- makes the result unpriced. Admins and supervisors only, like
-- cost_report. The TypeScript twin is summarizeOperatorCost.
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
    select e.conversation_id, e.operator_characters, e.twilio_authored_characters, e.custom_input_characters,
           e.custom_output_characters, e.operator_kind, e.operator_kind_basis,
           public.price_list_version_at(e.received_at) as version
    from public.intelligence_events e
    where e.firm_id = p_firm_id
      and (e.received_at at time zone zone)::date between p_from and p_to
  ),
  priced as (
    select ev.*,
           (ev.operator_characters is not null and ev.twilio_authored_characters is not null
            and ev.custom_input_characters is not null and ev.custom_output_characters is not null) as measured,
           authored.unit_quantity as authored_unit, authored.price_micro_usd as authored_price,
           custom_in.unit_quantity as input_unit, custom_in.price_micro_usd as input_price,
           custom_out.unit_quantity as output_unit, custom_out.price_micro_usd as output_price
    from events ev
    left join public.price_lines authored
      on authored.version = ev.version and authored.item = 'intelligence_operator_characters' and authored.model_id is null
    left join public.price_lines custom_in
      on custom_in.version = ev.version and custom_in.item = 'intelligence_custom_operator_input_characters' and custom_in.model_id is null
    left join public.price_lines custom_out
      on custom_out.version = ev.version and custom_out.item = 'intelligence_custom_operator_output_characters' and custom_out.model_id is null
  ),
  costed as (
    select p.*,
           coalesce((p.twilio_authored_characters > 0 and p.authored_price is null)
                    or (p.custom_input_characters > 0 and p.input_price is null)
                    or (p.custom_output_characters > 0 and p.output_price is null), false) as unpriced,
           case when p.twilio_authored_characters > 0 and p.authored_price is not null
                then public.cost_round(p.twilio_authored_characters, p.authored_price, p.authored_unit) else 0 end
           + case when p.custom_input_characters > 0 and p.input_price is not null
                  then public.cost_round(p.custom_input_characters, p.input_price, p.input_unit) else 0 end
           + case when p.custom_output_characters > 0 and p.output_price is not null
                  then public.cost_round(p.custom_output_characters, p.output_price, p.output_unit) else 0 end as cost
    from priced p
  )
  select jsonb_build_object(
    'from', p_from,
    'to', p_to,
    'events', count(*),
    'measured_events', count(*) filter (where measured),
    'unmeasured_events', count(*) filter (where not measured),
    'unpriced_events', count(*) filter (where measured and unpriced),
    'measured_conversations', count(distinct conversation_id) filter (where measured),
    'characters', coalesce(sum(operator_characters) filter (where measured), 0),
    'twilio_authored_characters', coalesce(sum(twilio_authored_characters) filter (where measured), 0),
    'custom_input_characters', coalesce(sum(custom_input_characters) filter (where measured), 0),
    'custom_output_characters', coalesce(sum(custom_output_characters) filter (where measured), 0),
    'assumed_custom_events', count(*) filter (where operator_kind in ('custom', 'mixed')
                                               and operator_kind_basis is distinct from 'created_by_app'),
    'cost_micro_usd', coalesce(sum(cost) filter (where measured), 0))
  into result
  from costed;
  return result;
end $$;

-- ------------------------------------------------------------ grants

revoke execute on function public.intelligence_twilio_authored_operator_ids() from public, anon;
revoke execute on function public.intelligence_payload_operator_part(jsonb, text) from public, anon;
revoke execute on function public.intelligence_payload_operator_kind(jsonb) from public, anon;
revoke execute on function public.intelligence_event_record(uuid, text, text, text, text, double precision, text, jsonb, text) from public, anon;
grant execute on function public.intelligence_twilio_authored_operator_ids() to authenticated, service_role;
grant execute on function public.intelligence_payload_operator_part(jsonb, text) to authenticated, service_role;
grant execute on function public.intelligence_payload_operator_kind(jsonb) to authenticated, service_role;
grant execute on function public.intelligence_event_record(uuid, text, text, text, text, double precision, text, jsonb, text)
  to authenticated, service_role;
