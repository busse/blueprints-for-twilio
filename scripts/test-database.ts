// The marker that tells the test database apart from the working one.
//
// The automated stack suites write, wipe, and reseed, so they run only
// against the test stack (supabase/test-stack). That stack's own seed file
// creates one row in automated_tests.marker, a schema only that stack's
// API exposes. The suites and the test seed read the marker through the
// same URL and key they're about to use, and refuse to run when it's
// missing. The working database never has it, so a suite pointed at the
// working database stops before it changes anything.

import { createClient } from "@supabase/supabase-js";

export const TEST_DATABASE_SCHEMA = "automated_tests";
export const TEST_DATABASE_PURPOSE = "automated stack suites";

/** Whether the database behind this API carries the test database marker. */
export const isTestDatabase = async (url: string, serviceRoleKey: string): Promise<boolean> => {
  if (!url || !serviceRoleKey) return false;
  const client = createClient(url, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  try {
    const { data, error } = await client.schema(TEST_DATABASE_SCHEMA).from("marker").select("purpose");
    if (error || !data) return false;
    return (data as { purpose: string }[]).some((row) => row.purpose === TEST_DATABASE_PURPOSE);
  } catch {
    return false;
  }
};

export const NOT_THE_TEST_DATABASE =
  "Refusing to run. The database at SUPABASE_URL has no test database marker, so it may be the working " +
  "database a person tests with. Run the stack suites with npm run test:stack, which starts and resets " +
  "the separate test stack (supabase/test-stack) and points the suites at it.";

/** Throws unless the database behind this API carries the test database marker. */
export const requireTestDatabase = async (url: string, serviceRoleKey: string): Promise<void> => {
  if (!(await isTestDatabase(url, serviceRoleKey))) throw new Error(NOT_THE_TEST_DATABASE);
};

/**
 * Waits for the marker while the test stack's API restarts after a reset,
 * then throws if it never appears. scripts/run-stack-tests.sh seeds right
 * after `supabase db reset`, when the API may still be starting.
 */
export const waitForTestDatabase = async (url: string, serviceRoleKey: string, timeoutMs = 90_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await isTestDatabase(url, serviceRoleKey)) return;
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  throw new Error(NOT_THE_TEST_DATABASE);
};
