-- A ruling posted from a page can't replace one its author never saw.
--
-- supervision_rule lets a later ruling supersede the one in force, and
-- withdraws the guidance that one published. That's right for a supervisor
-- who read it. It's wrong for a page opened before somebody else ruled, and
-- for the second of two posts from a double click: either would undo a
-- ruling without a word. The page can't check this itself, because two posts
-- can both look before either one writes.
--
-- This function locks the flag, compares the ruling in force with the one
-- the page showed (null for none), and calls supervision_rule, which is
-- unchanged and still decides everything else.
--
-- Error code:
--   VL017  the ruling in force isn't the one the caller saw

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
  perform require_role(flag_firm, array['supervisor']);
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
