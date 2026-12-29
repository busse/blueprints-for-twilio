-- Guidance stays in force while any ruling in force asks for it.
--
-- Two flags can each get a ruling that publishes the same guidance. The
-- second version replaces the first. When the second ruling was changed, its
-- guidance was withdrawn and nothing took its place, although the first
-- ruling still asked for it. The assistant went back to booking any time.
--
-- 1. Changing a ruling ends its guidance only when no other ruling in force
--    asks for the same. Otherwise the newest such version is active again.
-- 2. Withdrawing guidance on purpose ends it for every ruling that asked for
--    it, so changing one of them later doesn't bring it back.
-- 3. VL008 refuses a ruling that changes nothing. A different note, or a
--    problem ruled again without the guidance it asked for, is a change.
-- 4. Guidance the old rule had already ended by mistake is active again.
--
-- No earlier migration is edited. supervision_rule and guidance_withdraw are
-- restated in full from 20261212300004_functions.sql. Replacing a function
-- keeps its grants.
--
-- What the statuses mean for a ruling in force:
--   active     its version is the one the assistant follows
--   replaced   it asked for guidance that a newer ruling asked for too
--   withdrawn  someone withdrew the guidance on purpose

-- Held until the transaction ends. Every function that changes guidance takes
-- it before it reads guidance or rulings.
create or replace function public.guidance_lock(p_firm_id uuid)
returns void
language sql volatile set search_path = public, pg_temp as $$
  select pg_advisory_xact_lock(hashtextextended('guidance:' || p_firm_id::text, 0))
$$;

-- Makes the newest version active again that a ruling in force still asks for,
-- with the same kind and scope as one that ended.
create or replace function public.guidance_restore(p_ended public.guidance_entries)
returns void
language sql volatile set search_path = public, pg_temp as $$
  update guidance_entries set status = 'active', ended_at = null
  where id = (
    select g.id from guidance_entries g
    join supervision_rulings r on r.id = g.ruling_id and r.superseded_by is null
    where g.firm_id = p_ended.firm_id and g.kind = p_ended.kind and g.scope_key = p_ended.scope_key
      and g.status = 'replaced'
    order by g.version desc limit 1)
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
  new_ruling    uuid := gen_random_uuid();
  new_guidance  uuid;
  scope         text;
  ended         guidance_entries%rowtype;
  next_version  integer;
begin
  select * into flag from supervision_flags
  where id = p_flag_id and is_firm_member(firm_id)
  for update;
  if not found then
    raise exception 'flag not found' using errcode = 'P0002';
  end if;
  perform require_role(flag.firm_id, array['supervisor']);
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
  if found and current_rule.verdict = p_verdict and p_guidance_kind is null
     and nullif(trim(p_note), '') is not distinct from current_rule.note
     and not exists (select 1 from guidance_entries where ruling_id = current_rule.id and status in ('active', 'replaced')) then
    raise exception 'the flag is already ruled %', p_verdict using errcode = 'VL008';
  end if;
  if current_rule.id is not null then
    update supervision_rulings set superseded_by = new_ruling where id = current_rule.id;
    update guidance_entries set status = 'withdrawn', ended_at = now()
    where ruling_id = current_rule.id and status = 'active'
    returning * into ended;
    -- Another ruling in force may have asked for the same guidance.
    if ended.id is not null then
      perform guidance_restore(ended);
    end if;
  end if;

  insert into supervision_rulings (id, firm_id, flag_id, verdict, note, supersedes, decided_by)
  values (new_ruling, flag.firm_id, flag.id, p_verdict, nullif(trim(p_note), ''), current_rule.id, auth.uid());
  update supervision_flags set state = 'ruled' where id = flag.id;

  if p_guidance_kind is not null then
    scope := guidance_scope_key(p_guidance_kind, p_guidance_parameters);
    update guidance_entries set status = 'replaced', ended_at = now()
    where firm_id = flag.firm_id and kind = p_guidance_kind and scope_key = scope and status = 'active';
    select coalesce(max(version), 0) + 1 into next_version from guidance_entries
    where firm_id = flag.firm_id and kind = p_guidance_kind and scope_key = scope;
    insert into guidance_entries (firm_id, kind, parameters, scope_key, version, ruling_id, published_by)
    values (flag.firm_id, p_guidance_kind, p_guidance_parameters, scope, next_version, new_ruling, auth.uid())
    returning id into new_guidance;
    if p_guidance_note is not null then
      insert into guidance_notes (guidance_id, firm_id, note) values (new_guidance, flag.firm_id, trim(p_guidance_note));
    end if;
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
  perform require_role(target_firm, array['supervisor']);
  perform guidance_lock(target_firm);
  select * into target from guidance_entries where id = p_guidance_id for update;
  if target.status <> 'active' then
    raise exception 'the guidance is already %', target.status using errcode = '22023';
  end if;
  update guidance_entries g set status = 'withdrawn', ended_at = now()
  where g.id = target.id
     or (g.firm_id = target.firm_id and g.kind = target.kind and g.scope_key = target.scope_key
         and g.status = 'replaced'
         and exists (select 1 from supervision_rulings r where r.id = g.ruling_id and r.superseded_by is null));
end $$;

-- Rulings from before this migration, in two steps. A version whose own ruling
-- was superseded at the instant it ended was ended by the ruling. Any other
-- withdrawn version was withdrawn on purpose.
--
-- First, a withdrawal on purpose covers the earlier versions that a ruling in
-- force asked for, as guidance_withdraw does now.
update guidance_entries g set status = 'withdrawn', ended_at = later.ended_at
from (
  select distinct on (w.firm_id, w.kind, w.scope_key) w.firm_id, w.kind, w.scope_key, w.version, w.ended_at
  from guidance_entries w
  join supervision_rulings own_ruling on own_ruling.id = w.ruling_id
  left join supervision_rulings next_ruling on next_ruling.id = own_ruling.superseded_by
  where w.status = 'withdrawn' and next_ruling.decided_at is distinct from w.ended_at
  order by w.firm_id, w.kind, w.scope_key, w.version desc
) later
where g.status = 'replaced'
  and g.firm_id = later.firm_id and g.kind = later.kind and g.scope_key = later.scope_key and g.version < later.version
  and exists (select 1 from supervision_rulings r where r.id = g.ruling_id and r.superseded_by is null);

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
    perform guidance_restore(ended);
  end loop;
end $$;

-- Only the functions above call these two, as their owner.
revoke execute on function public.guidance_lock(uuid) from public, anon, authenticated;
revoke execute on function public.guidance_restore(public.guidance_entries) from public, anon, authenticated;
