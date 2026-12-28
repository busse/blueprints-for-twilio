// Shared setup for the suites that run against a local Supabase stack.
// Run them through scripts/run-stack-tests.sh, which resets the test stack
// (supabase/test-stack) and reads its URL and keys from `supabase status`.
// Before any suite runs, this module checks the test database marker
// through the same URL and key, and throws without it, so a suite never
// writes to the working database a person tests with.

import { expect } from "vitest";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

import { app } from "../../src/index";
import type { Env } from "../../src/env";
import { buildScenario, type FirmPlan, type SeedUser } from "../../src/seed/scenario";
import { requireTestDatabase } from "../../scripts/test-database";

const supabaseUrl = process.env["SUPABASE_URL"] ?? "";
const supabaseAnonKey = process.env["SUPABASE_ANON_KEY"] ?? "";
const serviceRoleKey = process.env["SUPABASE_SERVICE_ROLE_KEY"] ?? "";

if (!supabaseUrl || !supabaseAnonKey || !serviceRoleKey) {
  throw new Error("run through scripts/run-stack-tests.sh (it reads the local stack's keys)");
}

await requireTestDatabase(supabaseUrl, serviceRoleKey);

/**
 * Several suites write times from this computer's clock that the database
 * compares with its own now(), such as a reminder due now. Docker's virtual
 * machine clock can drift from the computer's, for example after a sleep,
 * and then those comparisons fail in ways that look like hour-of-day bugs.
 * So the suites stop first when the two clocks disagree by more than a
 * minute. The API gateway's Date header carries the stack's clock, to the
 * second.
 */
const CLOCK_TOLERANCE_MS = 60_000;
const stackClockOffsetMs = async (): Promise<number | null> => {
  const sentAt = Date.now();
  const response = await fetch(`${supabaseUrl}/rest/v1/`, { headers: { apikey: supabaseAnonKey } });
  const receivedAt = Date.now();
  await response.body?.cancel();
  const header = response.headers.get("date");
  return header ? Date.parse(header) - (sentAt + receivedAt) / 2 : null;
};
const clockOffsetMs = await stackClockOffsetMs();
if (clockOffsetMs !== null && Math.abs(clockOffsetMs) > CLOCK_TOLERANCE_MS) {
  throw new Error(
    `the test stack's clock is ${Math.round(clockOffsetMs / 1000)} seconds off this computer's. Restart Docker, then run the suites again.`,
  );
}

export const SUPABASE_URL = supabaseUrl;
export const SUPABASE_ANON_KEY = supabaseAnonKey;
export const SERVICE_ROLE_KEY = serviceRoleKey;

const clientOptions = { auth: { persistSession: false, autoRefreshToken: false } };

/**
 * The bindings the app gets. The service-role key is absent, so a request
 * path cannot reach it.
 */
export const appEnv: Env = {
  SUPABASE_URL,
  SUPABASE_ANON_KEY,
  APP_BUILD_ID: "stack-test",
};

export const service = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, clientOptions);
export const anon = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, clientOptions);

export const plan = buildScenario();
export const [harborRidge, blueHeron, quillfenMutual, corrowind] = plan.firms as [
  FirmPlan,
  FirmPlan,
  FirmPlan,
  FirmPlan,
];

export const userOf = (firm: FirmPlan, key: string): SeedUser => {
  const user = firm.users.find((candidate) => candidate.key === key);
  if (!user) throw new Error(`no seeded user ${firm.slug}/${key}`);
  return user;
};

export const firstUserWith = (
  firm: FirmPlan,
  predicate: (user: SeedUser) => boolean,
): SeedUser => {
  const user = firm.users.find(predicate);
  if (!user) throw new Error(`no matching seeded user in ${firm.slug}`);
  return user;
};

/** Signs in directly against Supabase Auth and returns the user's client. */
export const signInClient = async (
  user: SeedUser,
): Promise<{ client: SupabaseClient; userId: string }> => {
  const client = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, clientOptions);
  const { data, error } = await client.auth.signInWithPassword({
    email: user.email,
    password: user.password,
  });
  if (error || !data.user) throw new Error(`sign-in failed for ${user.email}: ${error?.message}`);
  return { client, userId: data.user.id };
};

export const firmIdOf = async (firm: FirmPlan): Promise<string> => {
  const { data, error } = await service.from("firms").select("id").eq("slug", firm.slug).single();
  if (error || !data) {
    throw new Error(`firm ${firm.slug} is not seeded. Run npm run test:stack, which resets and seeds the test stack.`);
  }
  return (data as { id: string }).id;
};

/** Counts rows as the given client sees them, and asserts the read succeeded. */
export const countRows = async (client: SupabaseClient, table: string): Promise<number> => {
  const { count, error } = await client.from(table).select("*", { count: "exact", head: true });
  expect(error, `count ${table}: ${error?.message}`).toBeNull();
  return count ?? 0;
};

/** Ids of a firm's rows in a table, as the service role sees them, oldest first. */
export const idsOf = async (table: string, firmId: string): Promise<string[]> => {
  const { data, error } = await service
    .from(table)
    .select("id")
    .eq("firm_id", firmId)
    .order("created_at", { ascending: true });
  expect(error, `ids of ${table}: ${error?.message}`).toBeNull();
  return (data ?? []).map((row) => (row as { id: string }).id);
};

export const appointmentIdsOf = (firmId: string): Promise<string[]> => idsOf("appointments", firmId);

/** One column of every row in a table for a firm, as the service role sees it. */
export const valuesOf = async (table: string, column: string, firmId: string): Promise<string[]> => {
  const { data, error } = await service.from(table).select(column).eq("firm_id", firmId);
  expect(error, `${column} of ${table}: ${error?.message}`).toBeNull();
  return ((data ?? []) as unknown as Record<string, string>[]).map((row) => String(row[column]));
};

/** The membership id of a seeded user, as the service role sees it. */
export const membershipIdOf = async (firm: FirmPlan, key: string): Promise<string> => {
  const firmId = await firmIdOf(firm);
  const { data, error } = await service
    .from("memberships")
    .select("id")
    .eq("firm_id", firmId)
    .eq("display_name", userOf(firm, key).displayName)
    .single();
  expect(error).toBeNull();
  return (data as { id: string }).id;
};

// ------------------------------------------------------------ through the app

export const get = (path: string, cookie?: string): Promise<Response> =>
  Promise.resolve(app.request(path, cookie ? { headers: { cookie } } : {}, appEnv));

export const postForm = (
  path: string,
  fields: Record<string, string>,
  cookie?: string,
  extraHeaders: Record<string, string> = {},
): Promise<Response> =>
  Promise.resolve(
    app.request(
      path,
      {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          ...(cookie ? { cookie } : {}),
          ...extraHeaders,
        },
        body: new URLSearchParams(fields).toString(),
      },
      appEnv,
    ),
  );

/** Signs in through the app's own login route and returns its cookie header. */
export const signInThroughApp = async (user: SeedUser): Promise<string> => {
  const response = await postForm("/login", { email: user.email, password: user.password });
  expect(response.status, `login ${user.email} returned ${response.status}`).toBe(303);
  const pairs = response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(";")[0])
    .filter(Boolean);
  expect(pairs.length, `login ${user.email} set no cookies`).toBeGreaterThan(0);
  return pairs.join("; ");
};

/**
 * Hono escapes text on render, so compare against the escaped form. A
 * `not.toContain` on a raw name with an ampersand would pass for the
 * wrong reason.
 */
export const escapeHtml = (text: string): string =>
  text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
