// Prepares a plain Postgres database the way a Supabase one starts out, and
// applies this repository's migrations to it.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { Client } from "pg";

import { PATHS, PORTS } from "./settings";

export const databaseUrl = (role: string): string => `postgres://${role}@127.0.0.1:${PORTS.database}/postgres`;

export const connect = async (role: string, timeoutMs = 20_000): Promise<Client> => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const client = new Client({ connectionString: databaseUrl(role) });
    // A connection that ends while Postgres stops must not end this process.
    client.on("error", () => undefined);
    try {
      await client.connect();
      return client;
    } catch (error) {
      if (Date.now() > deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
};

/**
 * The roles, schemas, and default privileges the migrations expect. The
 * migrations run as postgres, which isn't a superuser, as on Supabase. New
 * tables get no privileges for the API roles by default, as in the Supabase
 * version CI uses. New functions and sequences do.
 */
const PREPARE_ROLES = `
create role postgres login createdb createrole replication bypassrls;
create role anon nologin noinherit;
create role authenticated nologin noinherit;
create role service_role nologin noinherit bypassrls;
create role authenticator login noinherit;
create role supabase_auth_admin login noinherit createrole;
grant anon, authenticated, service_role to authenticator;
grant anon, authenticated, service_role to postgres with admin option;
grant supabase_auth_admin to postgres;
alter database postgres owner to postgres;
alter schema public owner to postgres;
create schema extensions authorization postgres;
create schema auth authorization supabase_auth_admin;
create schema graphql_public;
grant usage on schema auth to postgres, anon, authenticated, service_role;
grant usage on schema public, extensions, graphql_public to anon, authenticated, service_role;
create extension pgcrypto schema extensions;
create extension "uuid-ossp" schema extensions;
alter role supabase_auth_admin set search_path = auth;
alter role postgres set search_path = "$user", public, extensions;
alter default privileges for role postgres in schema public grant all on functions to anon, authenticated, service_role;
alter default privileges for role postgres in schema public grant all on sequences to anon, authenticated, service_role;
`;

/** Runs after Supabase Auth has created its own tables. */
const PREPARE_AUTH = `
create or replace function auth.jwt() returns jsonb language sql stable as $$
  select coalesce(
    nullif(current_setting('request.jwt.claim', true), ''),
    nullif(current_setting('request.jwt.claims', true), '')
  )::jsonb
$$;
alter function auth.jwt() owner to supabase_auth_admin;
grant all on all tables in schema auth to postgres;
grant execute on all functions in schema auth to public;
`;

const runAs = async (role: string, sql: string): Promise<void> => {
  const client = await connect(role);
  try {
    await client.query(sql);
  } finally {
    await client.end();
  }
};

export const prepareRoles = (): Promise<void> => runAs("supabase_admin", PREPARE_ROLES);
export const prepareAuth = (): Promise<void> => runAs("supabase_admin", PREPARE_AUTH);

export type Migration = { version: string; name: string; file: string };

/** The migrations not yet recorded, oldest first. Throws when the database has one this checkout lacks. */
export const pendingMigrations = (files: readonly string[], recorded: readonly string[]): Migration[] => {
  const migrations = files
    .filter((file) => /^\d+_.+\.sql$/.test(file))
    .sort()
    .map((file) => ({ version: file.slice(0, file.indexOf("_")), name: file.slice(file.indexOf("_") + 1, -4), file }));
  const known = new Set(migrations.map((migration) => migration.version));
  const unknown = recorded.filter((version) => !known.has(version));
  if (unknown.length > 0) {
    throw new Error(
      `The database has migrations this checkout does not: ${unknown.join(", ")}. Merge main into your branch, or switch back to the branch you ran last.`,
    );
  }
  const applied = new Set(recorded);
  return migrations.filter((migration) => !applied.has(migration.version));
};

/** Applies each new migration in a transaction of its own, and records it where the Supabase CLI does. */
export const applyMigrations = async (): Promise<number> => {
  const client = await connect("postgres");
  try {
    await client.query(`
      create schema if not exists supabase_migrations;
      create table if not exists supabase_migrations.schema_migrations (version text primary key, statements text[], name text);
    `);
    const { rows } = await client.query<{ version: string }>("select version from supabase_migrations.schema_migrations");
    const pending = pendingMigrations(readdirSync(PATHS.migrations), rows.map((row) => row.version));
    for (const migration of pending) {
      const sql = readFileSync(join(PATHS.migrations, migration.file), "utf8");
      try {
        await client.query("begin");
        await client.query(sql);
        await client.query("reset all");
        await client.query("insert into supabase_migrations.schema_migrations (version, statements, name) values ($1, $2, $3)", [
          migration.version,
          [sql],
          migration.name,
        ]);
        await client.query("commit");
      } catch (error) {
        await client.query("rollback");
        throw new Error(`Migration ${migration.file} failed and changed nothing: ${(error as Error).message}`);
      }
      console.log(`Applied ${migration.file}.`);
    }
    // PostgREST reads the tables and functions again when it hears this.
    await client.query("notify pgrst, 'reload schema'");
    return pending.length;
  } finally {
    await client.end();
  }
};
