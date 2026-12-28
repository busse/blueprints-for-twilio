-- Row-level security, deny by default. RLS is on for every table, and only
-- the read policies below grant anything. There are no write policies, and
-- no API role holds a write grant, so a direct write fails loudly.
--
-- The helper is SECURITY DEFINER so a policy can read memberships without
-- recursing through RLS. search_path names pg_temp last, so a session's
-- temporary table can't shadow the real one inside the function. `active`
-- is checked, which is what makes deactivating an account total.

create or replace function public.is_firm_member(target_firm uuid)
returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select exists (
    select 1 from memberships
    where firm_id = target_firm and user_id = auth.uid() and active
  )
$$;

alter table public.firms        enable row level security;
alter table public.memberships  enable row level security;
alter table public.clients      enable row level security;
alter table public.appointments enable row level security;

create policy firms_read on public.firms
  for select using (is_firm_member(id));

create policy memberships_read on public.memberships
  for select using (is_firm_member(firm_id));

create policy clients_read on public.clients
  for select using (is_firm_member(firm_id));

create policy appointments_read on public.appointments
  for select using (is_firm_member(firm_id));

-- ------------------------------------------------------------ grants
--
-- The grant is the outer gate and RLS is the row gate. anon and
-- authenticated hold SELECT and nothing else, so a read another firm's
-- policy denies returns zero rows. The local default ACL hands the API
-- roles more than that on new tables, so it's revoked here.

revoke all on all tables in schema public from anon, authenticated;
revoke all on all sequences in schema public from anon, authenticated;
alter default privileges in schema public revoke all on tables from anon, authenticated;
alter default privileges in schema public revoke all on sequences from anon, authenticated;
alter default privileges in schema public revoke execute on functions from public, anon, authenticated;

grant select on all tables in schema public to anon, authenticated;
grant all on all tables in schema public to service_role;

revoke execute on all functions in schema public from public, anon, authenticated;
grant execute on function public.is_firm_member(uuid) to anon, authenticated, service_role;

-- Lists every table in the public schema, whether RLS is on, and which
-- privileges other than SELECT the API roles hold. The database test reads
-- it to show that every table has RLS and no API role can write.
create or replace function public.table_security_report()
returns table (table_name text, rls_enabled boolean, api_privileges text[])
language sql stable security definer set search_path = public, pg_temp as $$
  select
    c.relname::text,
    c.relrowsecurity,
    array(
      select api_role || ':' || privilege
      from unnest(array['anon', 'authenticated']) as api_role,
           unnest(array['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) as privilege
      where has_table_privilege(api_role, c.oid, privilege)
      order by 1
    )
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public' and c.relkind = 'r'
  order by 1
$$;

revoke execute on function public.table_security_report() from public, anon, authenticated;
grant execute on function public.table_security_report() to service_role;
