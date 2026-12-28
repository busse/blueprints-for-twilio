-- Plain names for the four demonstration personas.
--
-- The seed used to name each firm's demonstration persona "Demo caller"
-- and a name, and a reminder call says the policyholder's name aloud. The
-- seed now gives each one a plain fictional name, and the persona is marked
-- by its seed key, which is never spoken.
--
-- The seed only adds rows, so an existing database keeps the old names.
-- This renames those four rows, matched by firm slug and the old exact
-- name, and changes nothing else. A firm that already has a policyholder
-- with the new name is left as it is. A database without these rows is
-- unchanged.

update public.policyholders as holder
set full_name = renamed.new_name
from (
  values
    ('harbor-ridge', 'Demo caller Avery Lindqvist', 'Avery Lindqvist'),
    ('blue-heron', 'Demo caller Robin Castellane', 'Robin Castellane'),
    ('quillfen-mutual', 'Demo caller Morgan Ashbury', 'Morgan Ashbury'),
    ('corrowind', 'Demo caller Jordan Pellwright', 'Jordan Pellwright')
) as renamed (firm_slug, old_name, new_name)
join public.firms as firm on firm.slug = renamed.firm_slug
where holder.firm_id = firm.id
  and holder.full_name = renamed.old_name
  and not exists (
    select 1
    from public.policyholders as other
    where other.firm_id = firm.id
      and other.full_name = renamed.new_name
  );
