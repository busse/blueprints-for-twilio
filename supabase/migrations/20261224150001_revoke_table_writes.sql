-- No API role may write a table directly, whichever defaults a project has.
--
-- Older Supabase projects grant INSERT, UPDATE, and DELETE on every new
-- table in public to anon and authenticated. Newer ones don't, and the
-- permissions migration was written against a newer one. Row-level security
-- already blocks every direct write, because no table has a write policy.
-- This adds the second barrier, so a direct write is refused with 42501
-- instead of changing nothing.
--
-- Every write goes through the audited functions, which run as their owner
-- and don't need these privileges.

revoke insert, update, delete on all tables in schema public from anon, authenticated;
alter default privileges in schema public
  revoke insert, update, delete on tables from anon, authenticated;
