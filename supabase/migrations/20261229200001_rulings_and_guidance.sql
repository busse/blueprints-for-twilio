-- Two faults in rulings on supervision flags.
--
-- 1. Guidance ended while a ruling in force still asked for it. Two flags can
--    each get a ruling that publishes the same guidance, and the second
--    version replaces the first. When the second ruling was changed, its
--    guidance was withdrawn and nothing took its place, and the assistant
--    went back to offering any time. Now guidance ends with a ruling only when
--    no other ruling in force asks for the same kind and scope. Otherwise the
--    newest such version is active again, with a guidance.restored audit row.
--    Withdrawing guidance on purpose ends it for every ruling that asked for
--    it, so changing one of them later doesn't bring it back.
-- 2. A ruling from an outdated page replaced a colleague's, unseen.
--    supervision_rule_if_unchanged refuses it with VL017.
--
-- It also corrects guidance that the old rule had already ended by mistake,
-- so the assistant follows that guidance at once.
--
-- supervision_rule and guidance_withdraw are restated in full from
-- 20261212100001_supervision_loop.sql. Replacing a function keeps its grants.
--
-- What the statuses mean for a ruling in force:
--   active     its version is the one the assistant follows
--   replaced   it asked for guidance that a newer ruling asked for too
--   withdrawn  someone withdrew the guidance on purpose

alter table public.audit_log drop constraint audit_log_action_check;
alter table public.audit_log add constraint audit_log_action_check check (action in (
  'policyholder.created', 'claim.created', 'appointment.booked', 'appointment.rescheduled',
  'appointment.confirmed', 'appointment.completed', 'appointment.cancelled', 'proposal.created',
  'proposal.approved', 'proposal.declined', 'proposal.expired', 'receipt.written', 'policy.updated',
  'handoff.recorded', 'handoff.claimed', 'handoff.closed', 'conversation_state.saved',
  'inbound_event.claimed', 'inbound_event.completed', 'channel_conversation.recorded',
  'intelligence_event.recorded', 'passkey.registered', 'approval_texts.updated', 'passkey.removed',
  'supervision_flag.recorded', 'supervision_flag.raised', 'supervision_ruling.recorded',
  'guidance.published', 'guidance.withdrawn', 'guidance.restored',
  'contact_consent.recorded', 'contact_consent.opted_out', 'reminder.cancelled', 'reminder.call_recorded',
  'receipt.direction_recorded',
  'office.saved', 'territory.saved', 'territory.coverage_set', 'membership.updated',
  'policy.reminders_updated',
  'storm_batch.started', 'storm_batch.stopped', 'storm_batch.completed',
  'policy.daily_visits_updated'
));

-- Held until the transaction ends. Every function that changes guidance takes
-- it before it reads guidance or rulings.
create or replace function public.guidance_lock(p_firm_id uuid)
returns void
language sql volatile set search_path = public, pg_temp as $$
  select pg_advisory_xact_lock(hashtextextended('guidance:' || p_firm_id::text, 0))
$$;

-- Makes the newest version active again that a ruling in force still asks for,
-- with the same kind and scope as one that ended. p_ruling_id is the ruling
-- that ended it, or null when this migration corrects an earlier one. Then
-- nobody did it, so the audit row has no actor.
create or replace function public.guidance_restore(p_ended public.guidance_entries, p_ruling_id uuid)
returns void
language sql volatile set search_path = public, pg_temp as $$
  with restored as (
    update guidance_entries set status = 'active', ended_at = null, ended_by = null
    where id = (
      select g.id from guidance_entries g
      join supervision_rulings r on r.id = g.ruling_id and r.superseded_by is null
      where g.firm_id = p_ended.firm_id and g.kind = p_ended.kind and g.scope_key = p_ended.scope_key
        and g.status = 'replaced'
      order by g.version desc limit 1)
    returning *)
  insert into audit_log (firm_id, actor_id, action, entity_type, entity_id, detail)
  select firm_id, auth.uid(), 'guidance.restored', 'guidance', id,
         jsonb_build_object('kind', kind, 'version', version, 'reason', 'still_asked_for', 'ruling_id', p_ruling_id)
  from restored
$$;

create or replace function public.supervision_rule(
  p_flag_id             uuid,
  p_verdict             public.supervision_verdict,
  p_note                text,
  p_guidance_kind       public.guidance_kind,
  p_guidance_parameters jsonb,
  p_guidance_note       text)
returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  flag          supervision_flags%rowtype;
  current_rule  supervision_rulings%rowtype;
  new_ruling    uuid;
  new_guidance  uuid;
  scope         text;
  next_version  integer;
  previous      guidance_entries%rowtype;
  replaced_id   uuid;
begin
  select * into flag from supervision_flags
  where id = p_flag_id and is_firm_member(firm_id)
  for update;
  if not found then
    raise exception 'flag not found' using errcode = 'P0002';
  end if;
  perform require_permission(flag.firm_id, 'supervision.rule');
  if flag.source = 'person' and flag.raised_by = auth.uid() then
    raise exception 'the person who raised a flag cannot rule on it. Another supervisor or an admin must rule'
      using errcode = '42501', hint = 'own_flag';
  end if;
  if p_verdict is null then
    raise exception 'a verdict is required';
  end if;
  if p_note is not null and length(trim(p_note)) not between 1 and 300 then
    raise exception 'the note must be 1 to 300 characters' using errcode = '23514';
  end if;
  if p_guidance_kind is null and (p_guidance_parameters is not null or p_guidance_note is not null) then
    raise exception 'guidance parameters and a note need a guidance kind';
  end if;
  if p_guidance_kind is not null then
    if p_verdict <> 'problem' then
      raise exception 'only a ruling of problem can publish guidance';
    end if;
    perform require_permission(flag.firm_id, 'guidance.publish');
    if p_guidance_parameters is null or not guidance_parameters_valid(p_guidance_kind, p_guidance_parameters) then
      raise exception 'the guidance parameters do not fit the guidance kind' using errcode = '23514';
    end if;
    if p_guidance_note is not null and length(trim(p_guidance_note)) not between 1 and 300 then
      raise exception 'the guidance note must be 1 to 300 characters' using errcode = '23514';
    end if;
  end if;

  -- One ruling or withdrawal at a time in a firm. Without this, two rulings on
  -- two flags could each miss what the other one is changing.
  perform guidance_lock(flag.firm_id);
  select * into current_rule from supervision_rulings
  where flag_id = flag.id and superseded_by is null
  for update;
  if found and current_rule.verdict = p_verdict and p_guidance_kind is null then
    raise exception 'the flag is already ruled %', p_verdict using errcode = 'VL008';
  end if;

  new_ruling := gen_random_uuid();
  if current_rule.id is not null then
    -- One ruling is in force per flag (a unique index), so the one in force
    -- names its successor first. That foreign key is deferred to commit.
    update supervision_rulings set superseded_by = new_ruling where id = current_rule.id;
    for previous in
      select * from guidance_entries
      where ruling_id = current_rule.id and status = 'active'
      for update
    loop
      update guidance_entries set status = 'withdrawn', ended_by = auth.uid(), ended_at = now()
      where id = previous.id;
      insert into audit_log (firm_id, actor_id, action, entity_type, entity_id, detail)
      values (flag.firm_id, auth.uid(), 'guidance.withdrawn', 'guidance', previous.id,
              jsonb_build_object('kind', previous.kind, 'version', previous.version,
                                 'reason', 'ruling_superseded', 'ruling_id', new_ruling));
      -- Another ruling in force may have asked for the same guidance.
      perform guidance_restore(previous, new_ruling);
    end loop;
  end if;

  insert into supervision_rulings (id, firm_id, flag_id, verdict, note, supersedes, decided_by)
  values (new_ruling, flag.firm_id, flag.id, p_verdict, nullif(trim(p_note), ''), current_rule.id, auth.uid());

  update supervision_flags set state = 'ruled' where id = flag.id;

  insert into audit_log (firm_id, actor_id, action, entity_type, entity_id, detail)
  values (flag.firm_id, auth.uid(), 'supervision_ruling.recorded', 'supervision_ruling', new_ruling,
          jsonb_build_object('flag_id', flag.id, 'verdict', p_verdict,
                             'supersedes', current_rule.id, 'guidance_kind', p_guidance_kind));

  if p_guidance_kind is not null then
    scope := guidance_scope_key(p_guidance_kind, p_guidance_parameters);
    for previous in
      select * from guidance_entries
      where firm_id = flag.firm_id and kind = p_guidance_kind and scope_key = scope and status = 'active'
      for update
    loop
      update guidance_entries set status = 'replaced', ended_by = auth.uid(), ended_at = now()
      where id = previous.id;
      replaced_id := previous.id;
    end loop;
    select coalesce(max(version), 0) + 1 into next_version from guidance_entries
    where firm_id = flag.firm_id and kind = p_guidance_kind and scope_key = scope;

    insert into guidance_entries (firm_id, kind, parameters, scope_key, version, ruling_id, published_by)
    values (flag.firm_id, p_guidance_kind, p_guidance_parameters, scope, next_version, new_ruling, auth.uid())
    returning id into new_guidance;
    if p_guidance_note is not null then
      insert into guidance_notes (guidance_id, firm_id, note) values (new_guidance, flag.firm_id, trim(p_guidance_note));
    end if;

    insert into audit_log (firm_id, actor_id, action, entity_type, entity_id, detail)
    values (flag.firm_id, auth.uid(), 'guidance.published', 'guidance', new_guidance,
            jsonb_build_object('kind', p_guidance_kind, 'parameters', p_guidance_parameters,
                               'version', next_version, 'ruling_id', new_ruling,
                               'replaced', replaced_id));
  end if;
  return new_ruling;
end $$;

-- Withdraws active guidance, for every ruling in force that asked for it. The
-- assistant stops following it at its next turn.
create or replace function public.guidance_withdraw(p_guidance_id uuid)
returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  target       guidance_entries%rowtype;
  target_firm  uuid;
begin
  select firm_id into target_firm from guidance_entries
  where id = p_guidance_id and is_firm_member(firm_id);
  if not found then
    raise exception 'guidance not found' using errcode = 'P0002';
  end if;
  perform require_permission(target_firm, 'guidance.publish');
  perform guidance_lock(target_firm);
  select * into target from guidance_entries where id = p_guidance_id for update;
  if target.status <> 'active' then
    raise exception 'the guidance is already %', target.status using errcode = 'VL003';
  end if;

  with ended as (
    update guidance_entries g set status = 'withdrawn', ended_by = auth.uid(), ended_at = now()
    where g.id = target.id
       or (g.firm_id = target.firm_id and g.kind = target.kind and g.scope_key = target.scope_key
           and g.status = 'replaced'
           and exists (select 1 from supervision_rulings r where r.id = g.ruling_id and r.superseded_by is null))
    returning g.*)
  insert into audit_log (firm_id, actor_id, action, entity_type, entity_id, detail)
  select firm_id, auth.uid(), 'guidance.withdrawn', 'guidance', id,
         jsonb_build_object('kind', kind, 'version', version, 'reason', 'withdrawn')
  from ended order by version;
end $$;

-- supervision_rule, only when the ruling in force is still the one the person
-- saw. Null means that they saw none. Otherwise it's refused with VL017.
create or replace function public.supervision_rule_if_unchanged(
  p_flag_id             uuid,
  p_seen_ruling_id      uuid,
  p_verdict             public.supervision_verdict,
  p_note                text,
  p_guidance_kind       public.guidance_kind,
  p_guidance_parameters jsonb,
  p_guidance_note       text)
returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  flag_firm   uuid;
  current_id  uuid;
begin
  select firm_id into flag_firm from supervision_flags
  where id = p_flag_id and is_firm_member(firm_id)
  for update;
  if not found then
    raise exception 'flag not found' using errcode = 'P0002';
  end if;
  perform require_permission(flag_firm, 'supervision.rule');
  select id into current_id from supervision_rulings
  where flag_id = p_flag_id and superseded_by is null;
  if current_id is distinct from p_seen_ruling_id then
    raise exception 'the flag was ruled on since the caller read it' using errcode = 'VL017';
  end if;
  return supervision_rule(p_flag_id, p_verdict, p_note, p_guidance_kind, p_guidance_parameters, p_guidance_note);
end $$;

revoke execute on function public.supervision_rule_if_unchanged(uuid, uuid, public.supervision_verdict, text, public.guidance_kind, jsonb, text) from public, anon;
grant execute on function public.supervision_rule_if_unchanged(uuid, uuid, public.supervision_verdict, text, public.guidance_kind, jsonb, text)
  to authenticated, service_role;

-- Rulings from before this migration, in two steps. A version whose own ruling
-- was superseded at the instant it ended was ended by the ruling. Any other
-- withdrawn version was withdrawn on purpose.
--
-- First, a withdrawal on purpose covers the earlier versions that a ruling in
-- force asked for, as guidance_withdraw does now. The person and the time are
-- the withdrawal's own. This migration writes the audit row, so it has no actor.
with covered as (
update guidance_entries g set status = 'withdrawn', ended_at = later.ended_at, ended_by = later.ended_by
from (
  select distinct on (w.firm_id, w.kind, w.scope_key) w.firm_id, w.kind, w.scope_key, w.version, w.ended_at, w.ended_by
  from guidance_entries w
  join supervision_rulings own_ruling on own_ruling.id = w.ruling_id
  left join supervision_rulings next_ruling on next_ruling.id = own_ruling.superseded_by
  where w.status = 'withdrawn' and next_ruling.decided_at is distinct from w.ended_at
  order by w.firm_id, w.kind, w.scope_key, w.version desc
) later
where g.status = 'replaced'
  and g.firm_id = later.firm_id and g.kind = later.kind and g.scope_key = later.scope_key and g.version < later.version
  and exists (select 1 from supervision_rulings r where r.id = g.ruling_id and r.superseded_by is null)
returning g.*)
insert into audit_log (firm_id, actor_id, action, entity_type, entity_id, detail)
select firm_id, null, 'guidance.withdrawn', 'guidance', id,
       jsonb_build_object('kind', kind, 'version', version, 'reason', 'covered_by_withdrawal')
from covered;

-- Then guidance that ended by mistake is active again.
do $$
declare
  ended guidance_entries%rowtype;
begin
  for ended in
    select distinct on (g.firm_id, g.kind, g.scope_key) g.* from guidance_entries g
    where not exists (select 1 from guidance_entries a
                      where a.firm_id = g.firm_id and a.kind = g.kind and a.scope_key = g.scope_key and a.status = 'active')
    order by g.firm_id, g.kind, g.scope_key, g.version desc
  loop
    perform guidance_restore(ended, null);
  end loop;
end $$;

-- Only the functions above call these two, as their owner.
revoke execute on function public.guidance_lock(uuid) from public, anon, authenticated;
revoke execute on function public.guidance_restore(public.guidance_entries, uuid) from public, anon, authenticated;
