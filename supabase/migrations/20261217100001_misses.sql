-- The assistant's misses: where a caller or a texter said something the
-- assistant didn't handle. docs/misses.md describes what counts as one and
-- the Misses page that shows them.
--
-- Most of what the page needs was already stored: receipts and their
-- outcomes, and handoffs and their reasons. Six signals were only raised
-- as turn flags or logged by the voice channel, so receipts had nowhere to
-- keep them. receipt_signals stores each one as a name and a count beside
-- its receipt, and nothing else: no words from either side, no tool
-- arguments, no reply. The TypeScript twin is src/domain/misses.ts.
--
--   reply_replaced       a screen replaced the model's reply before it was sent
--   unclear_turn         the assistant couldn't tell what was wanted and asked again
--   code_reading_missed  the model did what the code reads on its own
--   conversation_closed  the fixed closing reply, so a conversation that did
--                        nothing but ended politely isn't counted as a miss
--   turn_too_slow        a call's turn passed its time limit
--   call_time_limit      a call reached its length cap
--
-- Where each rule is enforced:
--
--   who writes            receipt_signals_record: the agent, for a receipt it
--                         recorded itself in the last hour, with the
--                         receipts.create permission. The seed writes as the
--                         service role. No API role writes the table.
--   what a row can hold   the CHECKs: one of the six names, a count from 1
--                         to 100, and the receipt's own firm through a
--                         composite foreign key
--   who reads             admins and supervisors of the firm, through
--                         row-level security, the same readers as
--                         Conversation Intelligence results
--   the page's read       misses_read runs as the caller, so row-level
--                         security scopes every row it reads, and it refuses
--                         anyone but an admin or a supervisor of the firm
--                         with 42501
--
-- A reset deletes every receipt, and the signals go with them.

-- ------------------------------------------------------------ the table

-- The composite foreign key below needs (id, firm_id) to be unique on
-- receipts. id is the primary key, so this adds no new rule.
alter table public.receipts add constraint receipts_id_firm_key unique (id, firm_id);

create table public.receipt_signals (
  receipt_id uuid not null,
  firm_id    uuid not null references public.firms (id) on delete cascade,
  signal     text not null check (signal in (
    'reply_replaced',
    'unclear_turn',
    'code_reading_missed',
    'conversation_closed',
    'turn_too_slow',
    'call_time_limit'
  )),
  count      integer not null check (count between 1 and 100),
  created_at timestamptz not null default now(),
  primary key (receipt_id, signal),
  foreign key (receipt_id, firm_id) references public.receipts (id, firm_id) on delete cascade
);

create index receipt_signals_firm_idx on public.receipt_signals (firm_id, created_at desc);

-- The firm row cap's trigger, as on every table with a firm_id column
-- (20261216090001_firm_row_cap.sql).
create trigger firm_row_cap before insert on public.receipt_signals
  for each row execute function public.firm_row_cap_check();

alter table public.receipt_signals enable row level security;

create policy receipt_signals_read on public.receipt_signals
  for select using (
    has_firm_role(firm_id, array['admin', 'supervisor']::public.member_role[])
  );

revoke all on table public.receipt_signals from public, anon, authenticated;
grant select on table public.receipt_signals to anon, authenticated;
grant all on table public.receipt_signals to service_role;

-- ------------------------------------------------------------ receipt_signals_record

-- The agent stores the signals of a receipt it just recorded. p_signals is
-- an object of signal names to counts, such as {"unclear_turn": 1}. Only a
-- receipt this agent recorded in the last hour, and only once per signal:
-- a signal already stored for the receipt is left as it is, so a retried
-- call changes nothing. Returns how many rows it added.
create or replace function public.receipt_signals_record(p_receipt_id uuid, p_signals jsonb)
returns integer
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  receipt  receipts%rowtype;
  entry    record;
  added    integer := 0;
  inserted integer;
begin
  select * into receipt from receipts where id = p_receipt_id and is_firm_member(firm_id);
  if not found then
    raise exception 'receipt not found' using errcode = 'P0002';
  end if;
  perform require_permission(receipt.firm_id, 'receipts.create');
  if receipt.recorded_by is distinct from auth.uid() or receipt.created_at < now() - interval '1 hour' then
    raise exception 'only a new receipt of your own can carry signals' using errcode = '42501';
  end if;
  if p_signals is null or jsonb_typeof(p_signals) <> 'object'
     or (select count(*) from jsonb_object_keys(p_signals)) not between 1 and 6 then
    raise exception 'the signals must be an object with one to six names' using errcode = '22023';
  end if;
  for entry in select key, value from jsonb_each(p_signals) loop
    if jsonb_typeof(entry.value) <> 'number' or (entry.value #>> '{}') !~ '^[0-9]{1,3}$' then
      raise exception 'each signal''s count must be a whole number' using errcode = '22023';
    end if;
    -- The CHECKs refuse an unknown name or a count outside 1 to 100.
    insert into receipt_signals (receipt_id, firm_id, signal, count)
    values (receipt.id, receipt.firm_id, entry.key, (entry.value #>> '{}')::integer)
    on conflict (receipt_id, signal) do nothing;
    get diagnostics inserted = row_count;
    added := added + inserted;
  end loop;
  return added;
end $$;

-- ------------------------------------------------------------ misses_read

-- What the Misses page reads, for one firm and the dates p_from to p_to
-- (inclusive, in the firm's time zone): the receipts from 24 hours before
-- the range to its end, each with its policyholder, claim number, and
-- signals, and the handoffs with the reason unclear in the range. The
-- console groups the receipts into conversations with the same rule as the
-- Conversations page (src/domain/outcomes.ts), so a conversation that
-- started just before the range is still whole, and counts the misses
-- (src/console/misses/view-models.ts).
--
-- It runs as the caller (no SECURITY DEFINER), so row-level security scopes
-- every row it reads to the caller's firm. A caller must be an admin or a
-- supervisor of p_firm_id, or it is refused with 42501. At most 5,000
-- receipts and 1,000 handoffs come back, newest first, and truncated says
-- whether any were left out.
create or replace function public.misses_read(p_firm_id uuid, p_from date, p_to date)
returns jsonb
language plpgsql stable as $$
declare
  zone        text;
  range_start timestamptz;
  range_end   timestamptz;
  receipt_cap constant integer := 5000;
  handoff_cap constant integer := 1000;
  receipt_rows jsonb;
  handoff_rows jsonb;
  receipt_total bigint;
  handoff_total bigint;
begin
  if not public.has_firm_role(p_firm_id, array['admin', 'supervisor']::public.member_role[]) then
    raise exception 'misses need an admin or a supervisor of this firm' using errcode = '42501';
  end if;
  if p_from is null or p_to is null or p_to < p_from or p_to - p_from > 366 then
    raise exception 'the date range must run forward and cover at most 367 days' using errcode = '22023';
  end if;
  select time_zone into zone from public.firms where id = p_firm_id;
  if not found then
    raise exception 'firm not found' using errcode = 'P0002';
  end if;
  range_start := p_from::timestamp at time zone zone;
  range_end := (p_to + 1)::timestamp at time zone zone;

  select count(*) into receipt_total from public.receipts r
  where r.firm_id = p_firm_id and r.created_at >= range_start - interval '24 hours' and r.created_at < range_end;

  select coalesce(jsonb_agg(row_data order by created_at desc), '[]'::jsonb) into receipt_rows
  from (
    select r.created_at,
           jsonb_build_object(
             'id', r.id,
             'created_at', r.created_at,
             'channel', r.channel,
             'outcome', r.outcome,
             'policyholder_id', c.policyholder_id,
             'policyholder_name', p.full_name,
             'claim_number', c.claim_number,
             'signals', coalesce((
               select jsonb_object_agg(s.signal, s.count)
               from public.receipt_signals s
               where s.receipt_id = r.id and s.firm_id = p_firm_id), '{}'::jsonb)) as row_data
    from public.receipts r
    join public.claims c on c.id = r.claim_id and c.firm_id = r.firm_id
    join public.policyholders p on p.id = c.policyholder_id and p.firm_id = r.firm_id
    where r.firm_id = p_firm_id
      and r.created_at >= range_start - interval '24 hours'
      and r.created_at < range_end
    order by r.created_at desc, r.id desc
    limit receipt_cap
  ) newest;

  select count(*) into handoff_total from public.handoffs h
  where h.firm_id = p_firm_id and h.reason = 'unclear' and h.created_at >= range_start and h.created_at < range_end;

  select coalesce(jsonb_agg(row_data order by created_at desc), '[]'::jsonb) into handoff_rows
  from (
    select h.created_at,
           jsonb_build_object(
             'id', h.id,
             'created_at', h.created_at,
             'channel', h.channel,
             'status', h.status,
             'policyholder_id', h.policyholder_id,
             'policyholder_name', p.full_name,
             'claim_number', c.claim_number) as row_data
    from public.handoffs h
    join public.policyholders p on p.id = h.policyholder_id and p.firm_id = h.firm_id
    left join public.claims c on c.id = h.claim_id and c.firm_id = h.firm_id
    where h.firm_id = p_firm_id
      and h.reason = 'unclear'
      and h.created_at >= range_start
      and h.created_at < range_end
    order by h.created_at desc, h.id desc
    limit handoff_cap
  ) newest;

  return jsonb_build_object(
    'from', p_from,
    'to', p_to,
    'time_zone', zone,
    'receipts', receipt_rows,
    'handoffs', handoff_rows,
    'truncated', receipt_total > receipt_cap or handoff_total > handoff_cap);
end $$;

-- ------------------------------------------------------------ grants

revoke execute on function public.receipt_signals_record(uuid, jsonb) from public, anon;
revoke execute on function public.misses_read(uuid, date, date) from public, anon;
grant execute on function public.receipt_signals_record(uuid, jsonb) to authenticated, service_role;
grant execute on function public.misses_read(uuid, date, date) to authenticated;
