-- The test database marker. Only the test stack runs this file, after the
-- migrations, on every `supabase db reset`. The stack suites and the test
-- seed read this row through the API (scripts/test-database.ts) and refuse
-- to run without it, so they can't run against the working database.
--
-- It's one block because the CLI sends a seed file's statements as one
-- batch, and a later statement can't name a table an earlier one creates.
do $marker$
begin
  create schema if not exists automated_tests;
  revoke all on schema automated_tests from public, anon, authenticated;
  grant usage on schema automated_tests to service_role;

  create table automated_tests.marker (purpose text primary key);
  revoke all on table automated_tests.marker from public, anon, authenticated;
  grant select on table automated_tests.marker to service_role;

  insert into automated_tests.marker (purpose) values ('automated stack suites');
end
$marker$;
