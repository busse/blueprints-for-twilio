-- Schema. Every table that holds a firm's data carries firm_id. A row that
-- points at another row in the same firm uses a composite foreign key on
-- (id, firm_id), so no row can reference a row in another firm, even one
-- the service role writes.

create table public.firms (
  id         uuid primary key default gen_random_uuid(),
  slug       text not null unique check (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  name       text not null,
  time_zone  text not null
);

-- An agent is the automated assistant: a normal auth user with one
-- membership in one firm. Staff accounts would hold the staff role.
create table public.memberships (
  user_id  uuid not null references auth.users (id) on delete cascade,
  firm_id  uuid not null references public.firms (id) on delete cascade,
  role     text not null check (role in ('agent', 'staff')),
  active   boolean not null default true,
  primary key (user_id, firm_id)
);

-- The people a firm serves. They have no login.
create table public.clients (
  id       uuid primary key default gen_random_uuid(),
  firm_id  uuid not null references public.firms (id) on delete cascade,
  name     text not null,
  phone    text not null check (phone ~ '^\+[1-9][0-9]{7,14}$'),
  unique (id, firm_id),
  unique (firm_id, phone)
);

create table public.appointments (
  id         uuid primary key default gen_random_uuid(),
  firm_id    uuid not null references public.firms (id) on delete cascade,
  client_id  uuid not null,
  service    text not null,
  starts_at  timestamptz not null,
  foreign key (client_id, firm_id) references public.clients (id, firm_id)
);

create index appointments_client_starts on public.appointments (client_id, starts_at);
