-- A cap on how many rows each firm holds in each firm-scoped table, for a
-- database whose staff sign-ins are public, such as the hosted demo's.
--
-- Anyone can sign in to the hosted demo's database API with a published
-- staff sign-in and call the audited functions directly, outside the
-- console and its rate limit. Each call is checked, so it can only touch
-- that person's own firm, but nothing else stopped a script from creating
-- policyholders, claims, or offices until the database was full. A full
-- database on Supabase's Free plan goes read-only, which would stop the
-- scheduled reset too.
--
-- firm_row_cap holds one row. While max_rows is null, which is the default,
-- nothing is capped, so a local database that collects real calls for
-- months never refuses one. The seed sets max_rows when the database is
-- public (PUBLIC_DATABASE in src/seed/public-database.ts) and clears it
-- otherwise. A trigger on every table with a firm_id column refuses an
-- insert once the firm holds max_rows rows in that table, with errcode
-- 54000. The reset deletes the firm-scoped rows, so the cap frees itself
-- every reset.
--
-- A table added later with a firm_id column needs the same trigger. The
-- stack suite in test/stack/public-database.test.ts checks every one.

create table public.firm_row_cap (
  id       boolean primary key default true check (id),
  max_rows integer check (max_rows between 100 and 1000000)
);

insert into public.firm_row_cap (id, max_rows) values (true, null);

-- No policies, so an API role reads zero rows, as with every other table.
-- The trigger reads it as its owner, and the seed writes it as the service
-- role.
alter table public.firm_row_cap enable row level security;
revoke all on public.firm_row_cap from public, anon, authenticated;
grant select on public.firm_row_cap to anon, authenticated;
grant all on public.firm_row_cap to service_role;

create or replace function public.firm_row_cap_check()
returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  cap     integer;
  held    bigint;
begin
  select max_rows into cap from firm_row_cap where id;
  if cap is null or new.firm_id is null then
    return new;
  end if;
  execute format('select count(*) from %I.%I where firm_id = $1', tg_table_schema, tg_table_name)
    into held using new.firm_id;
  if held >= cap then
    raise exception 'the firm already holds % rows in %, the most a public demo allows until the next reset', cap, tg_table_name
      using errcode = '54000', hint = 'firm_row_cap';
  end if;
  return new;
end $$;

revoke execute on function public.firm_row_cap_check() from public, anon, authenticated;

do $$
declare
  target_table text;
begin
  for target_table in
    select c.table_name
    from information_schema.columns c
    join information_schema.tables t on t.table_schema = c.table_schema and t.table_name = c.table_name
    where c.table_schema = 'public' and c.column_name = 'firm_id' and t.table_type = 'BASE TABLE'
  loop
    execute format(
      'create trigger firm_row_cap before insert on public.%I for each row execute function public.firm_row_cap_check()',
      target_table
    );
  end loop;
end $$;

-- Every table with a firm_id column, and whether it has the cap's
-- trigger. The service role only. The stack suite checks that every one
-- does.
create or replace function public.firm_row_cap_report()
returns table (table_name text, capped boolean)
language sql stable security definer set search_path = public, pg_temp as $$
  select c.table_name::text,
         exists (
           select 1 from pg_trigger tr
           where tr.tgrelid = format('public.%I', c.table_name)::regclass
             and tr.tgname = 'firm_row_cap' and not tr.tgisinternal
         )
  from information_schema.columns c
  join information_schema.tables t on t.table_schema = c.table_schema and t.table_name = c.table_name
  where c.table_schema = 'public' and c.column_name = 'firm_id' and t.table_type = 'BASE TABLE'
  order by 1
$$;

revoke execute on function public.firm_row_cap_report() from public, anon, authenticated;
grant execute on function public.firm_row_cap_report() to service_role;
