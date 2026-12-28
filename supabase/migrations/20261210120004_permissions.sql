-- Explicit permissions, in two layers.
--
-- 1. role_permissions says which role may perform which audited action.
--    The TypeScript twin is ROLE_PERMISSIONS in src/domain/roles.ts, and
--    the isolation suite checks that the two match row for row.
-- 2. The grant matrix says what each API role may touch at all. The local
--    default ACL gives the API roles nothing on objects that postgres
--    creates (function EXECUTE included), so every grant is written here.
--
-- The grant is the outer gate and RLS is the row gate:
--   reads   anon and authenticated hold SELECT on every table, so a denied
--           read returns zero rows through RLS instead of a permission error
--   writes  no API role holds INSERT, UPDATE, or DELETE on any table. Every
--           write goes through an audited function, and a direct write is
--           refused loudly with a permission error
--   service the service role holds everything. It is the identity of the
--           seed engine, the reset job, the seed's receipts, the proposal
--           expiry job, and the operator's cost total across firms. The
--           agent records its own receipts

-- ------------------------------------------------------------ role_permissions

create table public.role_permissions (
  role       public.member_role not null,
  permission text not null check (permission in (
    'claims.create',
    'appointments.book',
    'appointments.reschedule',
    'appointments.confirm',
    'appointments.complete',
    'appointments.cancel',
    'proposals.create',
    'proposals.decide',
    'policies.update',
    'handoffs.create',
    'handoffs.manage',
    'receipts.create',
    'conversations.record',
    'channel_conversations.record',
    'intelligence_events.record'
  )),
  primary key (role, permission),
  -- The automated agent may confirm, reschedule within policy, file
  -- proposals, record a handoff, record a receipt for its own turn, keep
  -- its conversation state and processed events, record which Twilio
  -- conversation belongs to its firm, and store the Conversation
  -- Intelligence results routed to its firm, and nothing else. In
  -- particular it can never decide a proposal, change the firm's policy, or
  -- claim or close a handoff. The isolation suite checks that this CHECK
  -- refuses such a row.
  constraint role_permissions_agent_limited check (
    role <> 'agent'
    or permission in (
      'appointments.confirm',
      'appointments.reschedule',
      'proposals.create',
      'handoffs.create',
      'receipts.create',
      'conversations.record',
      'channel_conversations.record',
      'intelligence_events.record'
    )
  )
);

-- Viewers hold no permissions. They read through RLS like every member.
-- Adjusters and the agent may propose a cancellation but not cancel
-- directly.
insert into public.role_permissions (role, permission) values
  ('admin',      'claims.create'),
  ('admin',      'appointments.book'),
  ('admin',      'appointments.reschedule'),
  ('admin',      'appointments.confirm'),
  ('admin',      'appointments.complete'),
  ('admin',      'appointments.cancel'),
  ('admin',      'proposals.create'),
  ('admin',      'proposals.decide'),
  ('admin',      'policies.update'),
  ('supervisor', 'claims.create'),
  ('supervisor', 'appointments.book'),
  ('supervisor', 'appointments.reschedule'),
  ('supervisor', 'appointments.confirm'),
  ('supervisor', 'appointments.complete'),
  ('supervisor', 'appointments.cancel'),
  ('supervisor', 'proposals.create'),
  ('supervisor', 'proposals.decide'),
  ('adjuster',   'appointments.book'),
  ('adjuster',   'appointments.reschedule'),
  ('adjuster',   'appointments.confirm'),
  ('adjuster',   'appointments.complete'),
  ('adjuster',   'proposals.create'),
  ('admin',      'handoffs.manage'),
  ('supervisor', 'handoffs.manage'),
  ('adjuster',   'handoffs.manage'),
  ('agent',      'appointments.confirm'),
  ('agent',      'appointments.reschedule'),
  ('agent',      'proposals.create'),
  ('agent',      'handoffs.create'),
  ('agent',      'receipts.create'),
  ('agent',      'conversations.record'),
  ('agent',      'channel_conversations.record'),
  ('agent',      'intelligence_events.record');

-- Read only by require_permission (SECURITY DEFINER) and the service role.
alter table public.role_permissions enable row level security;

-- ------------------------------------------------------------ table grants

grant select on all tables in schema public to anon, authenticated;

-- The local default ACL also hands the API roles TRUNCATE, REFERENCES,
-- TRIGGER, and MAINTAIN on every new table, and UPDATE on every new
-- sequence. None of those go through RLS, so they are revoked here, and
-- the defaults are changed so a table added later starts without them.
-- The isolation suite reads table_security_report to check the result.
revoke truncate, references, trigger, maintain on all tables in schema public from anon, authenticated;
revoke all on all sequences in schema public from anon, authenticated;
alter default privileges in schema public
  revoke truncate, references, trigger, maintain on tables from anon, authenticated;
alter default privileges in schema public
  revoke all on sequences from anon, authenticated;

grant all on all tables    in schema public to service_role;
grant all on all sequences in schema public to service_role;

-- ------------------------------------------------------------ function grants

revoke execute on all functions in schema public from public, anon, authenticated;

-- Policy helpers run inside RLS for whoever queries, anon included. For
-- anon they resolve to "no scope" and yield zero rows.
grant execute on function public.is_firm_member(uuid)                       to anon, authenticated, service_role;
grant execute on function public.has_firm_role(uuid, public.member_role[])  to anon, authenticated, service_role;
grant execute on function public.is_active_member()                         to anon, authenticated, service_role;
grant execute on function public.appointment_transition_allowed(public.appointment_status, public.appointment_status)
                                                                            to anon, authenticated, service_role;

-- The internal helpers in the audited functions migration are granted to
-- no API role. The audited functions run as their owner and call them
-- directly.

-- Audited functions and policy_check: signed-in users may call them, and
-- each one refuses the wrong caller loudly. anon cannot call them at all.
grant execute on function public.require_permission(uuid, text) to authenticated, service_role;
grant execute on function public.policyholder_create(uuid, text, text, text, boolean, public.consent_source, text)
  to authenticated, service_role;
grant execute on function public.claim_create(uuid, text, uuid, public.line_of_business, date, timestamptz, uuid)
  to authenticated, service_role;
grant execute on function public.appointment_book(uuid, public.appointment_kind, timestamptz, timestamptz, uuid, text, text)
  to authenticated, service_role;
grant execute on function public.policy_check(uuid, timestamptz, timestamptz, uuid, boolean)
  to authenticated, service_role;
grant execute on function public.appointment_reschedule(uuid, timestamptz, timestamptz, uuid)
  to authenticated, service_role;
grant execute on function public.appointment_confirm(uuid)  to authenticated, service_role;
grant execute on function public.appointment_complete(uuid) to authenticated, service_role;
grant execute on function public.appointment_cancel(uuid)   to authenticated, service_role;
grant execute on function public.proposal_create(uuid, public.proposal_change, public.proposal_decision, timestamptz, timestamptz, uuid, jsonb)
  to authenticated, service_role;
grant execute on function public.proposal_decide(uuid, public.proposal_decision)
  to authenticated, service_role;
grant execute on function public.firm_policy_update(uuid, integer, time, time, boolean, boolean, time, time, integer, public.proposal_decision, public.request_topic[])
  to authenticated, service_role;
grant execute on function public.receipt_record(uuid, uuid, public.receipt_channel, text, integer, integer, integer, integer, integer, public.receipt_outcome, integer, integer, integer, integer, integer, integer, integer, integer, integer, integer, integer, integer, integer, integer)
  to authenticated, service_role;
grant execute on function public.handoff_record(uuid, uuid, uuid, public.request_topic, public.handoff_reason, text, public.receipt_channel)
  to authenticated, service_role;
grant execute on function public.handoff_claim(uuid) to authenticated, service_role;
grant execute on function public.handoff_close(uuid) to authenticated, service_role;
grant execute on function public.conversation_state_load(uuid, text) to authenticated, service_role;
grant execute on function public.conversation_state_save(uuid, text, uuid, jsonb, integer)
  to authenticated, service_role;
grant execute on function public.inbound_event_claim(uuid, text, public.receipt_channel)
  to authenticated, service_role;
grant execute on function public.inbound_event_complete(uuid, text, text)
  to authenticated, service_role;
grant execute on function public.handoff_record_unmatched(uuid, text, public.receipt_channel, text)
  to authenticated, service_role;
grant execute on function public.channel_conversation_record(uuid, text, public.receipt_channel, text, text)
  to authenticated, service_role;
grant execute on function public.intelligence_event_record(uuid, text, text, text, text, double precision, text, jsonb)
  to authenticated, service_role;

-- The cost functions. receipt_cost and its helpers are pure reads of the
-- public price list, so any signed-in user may call them. cost_report runs
-- as the caller under row-level security and refuses anyone who is not an
-- admin or supervisor of the firm.
grant execute on function public.price_list_version_at(timestamptz) to authenticated, service_role;
grant execute on function public.cost_round(bigint, bigint, bigint) to authenticated, service_role;
grant execute on function public.receipt_cost(text, text, integer, integer, integer, integer, integer, integer, integer, integer, integer, integer, integer, integer)
  to authenticated, service_role;
grant execute on function public.receipt_saves_inspection(public.receipt_outcome, public.appointment_kind, public.appointment_status, public.proposal_change, public.proposal_status)
  to authenticated, service_role;
grant execute on function public.cost_report(uuid, date, date) to authenticated, service_role;

-- Service role only. The isolation suite checks that an authenticated
-- call fails with a permission error.
grant execute on function public.proposals_expire_due()  to service_role;
grant execute on function public.receipt_write(uuid, uuid, uuid, public.receipt_channel, text, integer, integer, integer, integer, integer, public.receipt_outcome, integer, integer, integer, integer, integer, integer, integer, integer, integer, integer, integer, integer, integer, integer)
  to service_role;
grant execute on function public.cost_report_all_firms(date, date) to service_role;
grant execute on function public.table_security_report() to service_role;
grant execute on function public.firm_wipe()             to service_role;
