-- The contractor's view: a contractor named on a firm's visits reads those
-- visits through a link a supervisor or an admin shares with them. The
-- link carries a random token and expires. A contractor has no account,
-- no membership, and no row-level access to any table. docs/firm-console.md
-- describes the pages.
--
-- Where each rule is enforced:
--
--   who may share a link             contractor_link_create checks for an active
--                                    admin or supervisor membership in the firm
--   which contractor                 the number must be a contractor's on one of
--                                    the firm's visits, or the call reads as
--                                    missing (P0002)
--   how long a link lasts            7 days from creation, and a CHECK caps any
--                                    link at 30 days
--   one live link per contractor     creating a link ends every earlier link for
--                                    the same contractor in the firm
--   what a contractor reads          contractor_visits returns, for upcoming
--                                    visits that name the link's contractor, the
--                                    date and time window, the area (postal code
--                                    and the firm's territory names), and the
--                                    adjuster's name. Never the policyholder, the
--                                    claim, a phone number, or a status
--   the stored token                 only its SHA-256 digest is stored. The token
--                                    itself is returned once, to the person who
--                                    created the link
--   the reset                        the link's creator is a membership, and
--                                    firm_wipe deletes memberships, so the
--                                    foreign key's cascade removes every link
--
-- No API role can select from, insert into, update, or delete from
-- contractor_links. The two functions are the only way in.

-- ------------------------------------------------------------ table

create table public.contractor_links (
  id                uuid primary key default gen_random_uuid(),
  firm_id           uuid not null references public.firms (id) on delete cascade,
  contractor_phone  text not null check (contractor_phone ~ '^\+[1-9][0-9]{7,14}$'),
  token_digest      text not null unique check (token_digest ~ '^[0-9a-f]{64}$'),
  created_by        uuid not null,
  created_at        timestamptz not null default now(),
  expires_at        timestamptz not null,
  ended_at          timestamptz,
  foreign key (created_by, firm_id) references public.memberships (id, firm_id) on delete cascade,
  constraint contractor_links_lifetime check (
    expires_at > created_at and expires_at <= created_at + interval '30 days'
  )
);

create index contractor_links_contractor on public.contractor_links (firm_id, contractor_phone);

alter table public.contractor_links enable row level security;

-- ------------------------------------------------------------ contractor_link_create

-- Creates a link for the contractor with this number on the firm's visits,
-- ends every earlier link for that contractor, and returns the token once
-- with the expiry. Admins and supervisors only.
create or replace function public.contractor_link_create(p_firm_id uuid, p_contractor_phone text)
returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  creator uuid;
  fresh   text := public.base64url(extensions.gen_random_bytes(32));
  expires timestamptz := now() + interval '7 days';
begin
  if not public.is_firm_member(p_firm_id) then
    raise exception 'the firm was not found' using errcode = 'P0002';
  end if;
  select id into creator from memberships
  where firm_id = p_firm_id and user_id = auth.uid() and active and role in ('admin', 'supervisor');
  if creator is null then
    raise exception 'only an admin or a supervisor may share a contractor link' using errcode = '42501';
  end if;
  if not exists (
    select 1 from appointments where firm_id = p_firm_id and contractor_phone = p_contractor_phone
  ) then
    raise exception 'no visit in the firm names that contractor' using errcode = 'P0002';
  end if;

  update contractor_links set ended_at = now()
  where firm_id = p_firm_id and contractor_phone = p_contractor_phone and ended_at is null;

  insert into contractor_links (firm_id, contractor_phone, token_digest, created_by, expires_at)
  values (p_firm_id, p_contractor_phone, encode(extensions.digest(convert_to(fresh, 'UTF8'), 'sha256'), 'hex'), creator, expires);

  return jsonb_build_object('token', fresh, 'expires_at', expires);
end $$;

-- ------------------------------------------------------------ contractor_visits

-- What a link's holder reads: the firm's name, the contractor's name, the
-- firm's time zone, when the link expires, and the upcoming visits that
-- name the contractor. A token that is unknown, ended, or expired reads as
-- missing (P0002), the same answer in every case.
create or replace function public.contractor_visits(p_token text)
returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  link      contractor_links%rowtype;
  firm_row  firms%rowtype;
  visits    jsonb;
  name_used text;
begin
  if p_token is null or p_token !~ '^[A-Za-z0-9_-]{43}$' then
    raise exception 'the link was not found' using errcode = 'P0002';
  end if;
  select * into link from contractor_links
  where token_digest = encode(extensions.digest(convert_to(p_token, 'UTF8'), 'sha256'), 'hex')
    and ended_at is null and expires_at > now();
  if not found then
    raise exception 'the link was not found' using errcode = 'P0002';
  end if;
  select * into firm_row from firms where id = link.firm_id;

  select a.contractor_name into name_used from appointments a
  where a.firm_id = link.firm_id and a.contractor_phone = link.contractor_phone
  order by a.starts_at desc limit 1;

  select coalesce(jsonb_agg(jsonb_build_object(
           'starts_at', v.starts_at,
           'ends_at', v.ends_at,
           'postal_code', v.postal_code,
           'territories', v.territories,
           'adjuster_name', v.adjuster_name
         ) order by v.starts_at), '[]'::jsonb)
    into visits
  from (
    select a.starts_at, a.ends_at, h.postal_code, m.display_name as adjuster_name,
           coalesce((select array_agg(t.name order by t.name) from territories t
                     where t.firm_id = a.firm_id and h.postal_code = any (t.postal_codes)), '{}') as territories
    from appointments a
    join claims c        on c.id = a.claim_id and c.firm_id = a.firm_id
    join policyholders h on h.id = c.policyholder_id and h.firm_id = a.firm_id
    join memberships m   on m.id = a.adjuster_id and m.firm_id = a.firm_id
    where a.firm_id = link.firm_id
      and a.contractor_phone = link.contractor_phone
      and a.status in ('scheduled', 'confirmed')
      and a.ends_at > now()
      and a.starts_at < now() + interval '30 days'
    order by a.starts_at
    limit 50
  ) v;

  return jsonb_build_object(
    'firm_name', firm_row.name,
    'time_zone', firm_row.time_zone,
    'contractor_name', name_used,
    'expires_at', link.expires_at,
    'visits', visits
  );
end $$;

-- ------------------------------------------------------------ grants

revoke all on table public.contractor_links from anon, authenticated;
grant all on table public.contractor_links to service_role;

revoke execute on function public.contractor_link_create(uuid, text) from public, anon;
revoke execute on function public.contractor_visits(text) from public;

grant execute on function public.contractor_link_create(uuid, text) to authenticated, service_role;
grant execute on function public.contractor_visits(text) to anon, authenticated, service_role;
