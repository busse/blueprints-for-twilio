-- Row-level security, deny by default. RLS is enabled on every table and
-- only the policies below grant anything. The isolation suite
-- (test/stack/isolation.test.ts) checks the result: a cross-firm read
-- returns zero rows (never an error), anonymous sees nothing, a
-- deactivated user is a stranger everywhere, and every table in the
-- public schema has RLS enabled.
--
-- Every policy here is a read policy. There are no write policies. Writes
-- go through the audited functions in the next migration, and the
-- permissions migration grants no table writes to any API role.

-- Helper functions are SECURITY DEFINER so policy evaluation can read
-- memberships without recursing through RLS. Each one answers a yes or no
-- question about the caller's own scope. `active` is checked everywhere,
-- which is what makes deactivation total.
--
-- Every SECURITY DEFINER function in these migrations sets
-- `search_path = public, pg_temp`. Naming pg_temp last stops a session's
-- temporary table (such as one called memberships) from shadowing the real
-- table inside the function. test/source.test.ts checks this.

create or replace function public.is_firm_member(target_firm uuid)
returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select exists (
    select 1 from memberships
    where firm_id = target_firm and user_id = auth.uid() and active
  )
$$;

create or replace function public.has_firm_role(target_firm uuid, roles public.member_role[])
returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select exists (
    select 1 from memberships
    where firm_id = target_firm and user_id = auth.uid() and active
      and role = any (roles)
  )
$$;

-- Whether the caller has any active membership. The price list is the
-- same for every firm, so this is its only gate.
create or replace function public.is_active_member()
returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select exists (select 1 from memberships where user_id = auth.uid() and active)
$$;

-- ------------------------------------------------------------ enable RLS

alter table public.firms               enable row level security;
alter table public.offices             enable row level security;
alter table public.memberships         enable row level security;
alter table public.territories         enable row level security;
alter table public.territory_adjusters enable row level security;
alter table public.policyholders       enable row level security;
alter table public.claims              enable row level security;
alter table public.appointments        enable row level security;
alter table public.firm_policies       enable row level security;
alter table public.proposals           enable row level security;
alter table public.receipts            enable row level security;
alter table public.audit_log           enable row level security;
alter table public.job_runs            enable row level security;
alter table public.handoffs            enable row level security;
alter table public.conversation_states enable row level security;
alter table public.inbound_events      enable row level security;
alter table public.channel_conversations enable row level security;
alter table public.intelligence_events enable row level security;
alter table public.price_list_versions enable row level security;
alter table public.price_lines         enable row level security;
-- job_runs has no policies on purpose. Only the service role reads it.

-- ------------------------------------------------------------ policies

create policy firms_read on public.firms
  for select using (is_firm_member(id));

-- Every active member sees the firm's roster (display name, role, and
-- office, with no email or auth data).
create policy memberships_read on public.memberships
  for select using (is_firm_member(firm_id));

create policy offices_read on public.offices
  for select using (is_firm_member(firm_id));

create policy territories_read on public.territories
  for select using (is_firm_member(firm_id));

create policy territory_adjusters_read on public.territory_adjusters
  for select using (is_firm_member(firm_id));

create policy policyholders_read on public.policyholders
  for select using (is_firm_member(firm_id));

create policy claims_read on public.claims
  for select using (is_firm_member(firm_id));

create policy appointments_read on public.appointments
  for select using (is_firm_member(firm_id));

create policy firm_policies_read on public.firm_policies
  for select using (is_firm_member(firm_id));

create policy proposals_read on public.proposals
  for select using (is_firm_member(firm_id));

-- Receipts are readable by the firm's staff. Policyholders have no
-- accounts, so no policy can ever match one.
create policy receipts_read on public.receipts
  for select using (is_firm_member(firm_id));

-- The audit trail is readable by the firm's admins only.
create policy audit_log_read on public.audit_log
  for select using (
    has_firm_role(firm_id, array['admin']::public.member_role[])
  );

-- Handoffs are readable by every active member of the firm, so the staff
-- page can list them and the assistant can see what it recorded. That
-- includes the contact number on a handoff for an unknown number.
create policy handoffs_read on public.handoffs
  for select using (is_firm_member(firm_id));

-- Conversation state and processed inbound events are the assistant's
-- working records. The firm's agent account and its admins read them.
create policy conversation_states_read on public.conversation_states
  for select using (
    has_firm_role(firm_id, array['admin', 'agent']::public.member_role[])
  );

create policy inbound_events_read on public.inbound_events
  for select using (
    has_firm_role(firm_id, array['admin', 'agent']::public.member_role[])
  );

-- Which Twilio conversation belongs to the firm is also the assistant's
-- working record. The agent reads its own firm's rows, which is how the
-- Conversation Intelligence webhook finds the firm an event belongs to.
create policy channel_conversations_read on public.channel_conversations
  for select using (
    has_firm_role(firm_id, array['admin', 'agent']::public.member_role[])
  );

-- Conversation Intelligence results can hold conversation text, so only the
-- firm's admins and supervisors read them. The agent writes them and can't
-- read them back. The TypeScript twin is INTELLIGENCE_READ_ROLES in
-- src/domain/roles.ts.
create policy intelligence_events_read on public.intelligence_events
  for select using (
    has_firm_role(firm_id, array['admin', 'supervisor']::public.member_role[])
  );

-- The price list holds public list prices and no firm's data. Every active
-- member reads all of it. Anonymous and deactivated users read none.
create policy price_list_versions_read on public.price_list_versions
  for select using (is_active_member());

create policy price_lines_read on public.price_lines
  for select using (is_active_member());
