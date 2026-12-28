-- Removes storm rescheduling, contractor links, and the service operator.
-- The console no longer has pages for them, and a function that no page
-- calls is only something else to keep safe. The migrations that made them
-- stay in place, so a database made before this one upgrades cleanly.
--
-- Contractor availability stays, because the supervision loop uses it. The
-- audited functions for offices, territories, and memberships stay too:
-- they are the only way those rows change, with or without a page. Audit
-- rows an earlier batch wrote stay, so the audit trail's list of allowed
-- actions is unchanged.

-- ------------------------------------------------------------ storm rescheduling

drop function public.storm_batch_stop(uuid);
drop function public.storm_batch_continue(uuid, integer);
drop function public.storm_item_record(uuid, text, text, uuid);
drop function public.storm_batch_finish_if_done(uuid);
drop function public.storm_batch_start(uuid, date, date, text);
drop function public.storm_preview(uuid, date, date);
drop function public.storm_require_range(date, date);
drop function public.storm_territory_for_caller(uuid);
drop function public.storm_plan_fingerprint(uuid, uuid, date, date);
drop function public.storm_plan(uuid, uuid, date, date);
drop function public.storm_search_days();

alter table public.reminders drop column storm_batch_id;
drop table public.storm_batch_items;
drop table public.storm_batches;

delete from public.role_permissions where permission = 'storm.reschedule';
alter table public.role_permissions drop constraint role_permissions_permission_check;
alter table public.role_permissions add constraint role_permissions_permission_check check (permission in (
  'claims.create', 'appointments.book', 'appointments.reschedule', 'appointments.confirm',
  'appointments.complete', 'appointments.cancel', 'proposals.create', 'proposals.decide',
  'policies.update', 'handoffs.create', 'handoffs.manage', 'receipts.create', 'conversations.record',
  'channel_conversations.record', 'intelligence_events.record',
  'supervision_flags.record', 'supervision.flag', 'supervision.rule', 'guidance.publish',
  'reminders.manage', 'contacts.opt_out', 'reminders.record',
  'firm.administer'
));

-- ------------------------------------------------------------ contractor links

drop function public.contractor_visits(text);
drop function public.contractor_link_create(uuid, text);
drop table public.contractor_links;

-- ------------------------------------------------------------ the service operator

drop function public.operator_service_status();
drop function public.operator_reminder_reasons(integer);
drop function public.operator_outcome_counts(integer);
drop function public.operator_firm_health(integer);
drop function public.operator_days(integer);
drop function public.service_operator_whoami();
drop function public.require_service_operator();
drop trigger memberships_not_operator on public.memberships;
drop table public.service_operators;
drop function public.service_operator_separate();

-- ------------------------------------------------------------ who changed a visit

-- The same answer as before without the storm batch column. Its result type
-- changes, so the function is dropped and made again, with its grants.
drop function public.appointment_changes(uuid[]);
create function public.appointment_changes(p_appointment_ids uuid[])
returns table (
  appointment_id uuid,
  action         text,
  actor_name     text,
  actor_kind     text,
  changed_at     timestamptz)
language sql stable security definer set search_path = public, pg_temp as $$
  select
    case when l.entity_type = 'appointment' then l.entity_id else (l.detail ->> 'appointment_id')::uuid end,
    l.action,
    case when l.actor_id is null then null else coalesce(m.display_name, 'A former member of the firm') end,
    case when l.actor_id is null then 'job' when m.role = 'agent' then 'assistant' else 'person' end,
    l.created_at
  from audit_log l
  left join memberships m on m.firm_id = l.firm_id and m.user_id = l.actor_id
  where has_firm_role(l.firm_id, array['admin', 'supervisor', 'adjuster', 'viewer']::public.member_role[])
    and l.created_at >= now() - interval '14 days'
    and (
      (l.entity_type = 'appointment' and l.entity_id = any (coalesce(p_appointment_ids, array[]::uuid[])))
      or (l.entity_type = 'proposal'
          and l.detail ->> 'appointment_id' ~ '^[0-9a-f-]{36}$'
          and (l.detail ->> 'appointment_id')::uuid = any (coalesce(p_appointment_ids, array[]::uuid[])))
    )
  order by l.created_at desc, l.id desc
  limit 500
$$;

revoke execute on function public.appointment_changes(uuid[]) from public, anon;
grant execute on function public.appointment_changes(uuid[]) to authenticated, service_role;

-- ------------------------------------------------------------ reset

-- The reset primitive without the storm tables. Children go before parents.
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
