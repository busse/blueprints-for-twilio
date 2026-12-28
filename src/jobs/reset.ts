// The reset-to-baseline job. It runs outside the request path.
//
// This module builds a service-role client from a binding
// (SUPABASE_SERVICE_ROLE_KEY) that the request path cannot see. The app's
// Env (src/env.ts) has no such field, the app router (src/index.tsx) never
// imports this module, and test/source.test.ts checks both facts.
//
// Every run that has credentials writes a job_runs receipt. A run without
// credentials logs an error and does nothing, since the receipt itself
// needs the missing credential.

import type { Env } from "../env";
import { agentPasswordsFromBindings, isPublicDatabase } from "../seed/public-database";
import { restoreBaseline, serviceClient, type FirmSummary, type SeedTarget } from "../seed/runner";

/**
 * The job's bindings: the app's Env plus two secrets. Both are optional by
 * type so the Worker runs without them. An absent binding leaves the job
 * inert and never crashes the Worker.
 */
export interface JobEnv extends Env {
  SUPABASE_SERVICE_ROLE_KEY?: string;
  RESET_DISPATCH_TOKEN?: string;
}

export type ResetTrigger = "cron" | "dispatch";

export type ResetOutcome =
  | { ok: true; firms: FirmSummary[] }
  | { ok: false; error: string };

export const NOT_PROVISIONED = "service credentials not provisioned";

/**
 * The seed target. On a public database (PUBLIC_DATABASE, or DEMO_LINE
 * when that's unset) the agent accounts the Worker holds credentials for
 * keep those passwords, and every other agent gets a fresh random one.
 */
const targetOf = (env: JobEnv): SeedTarget => {
  const bindings = env as unknown as Readonly<Record<string, unknown>>;
  return {
    url: env.SUPABASE_URL,
    anonKey: env.SUPABASE_ANON_KEY,
    serviceRoleKey: env.SUPABASE_SERVICE_ROLE_KEY ?? "",
    log: (line: string) => console.log(`reset: ${line}`),
    ...(isPublicDatabase(bindings) ? { publicDatabase: { agentPasswords: agentPasswordsFromBindings(bindings) } } : {}),
  };
};

const writeReceipt = async (
  env: JobEnv,
  startedAt: string,
  ok: boolean,
  detail: Record<string, unknown>,
): Promise<void> => {
  const { error } = await serviceClient(targetOf(env)).from("job_runs").insert({
    job: "reset",
    started_at: startedAt,
    finished_at: new Date().toISOString(),
    ok,
    detail,
  });
  if (error) {
    // The receipt is the last thing that can fail. The log is the only
    // place left to record it.
    console.error(`reset: receipt failed: ${error.message}`);
  }
};

/** Restores data and account state to the seed baseline, with a receipt. */
export const runReset = async (env: JobEnv, trigger: ResetTrigger): Promise<ResetOutcome> => {
  if (!env.SUPABASE_SERVICE_ROLE_KEY) {
    console.error(`reset (${trigger}): SUPABASE_SERVICE_ROLE_KEY is not set, nothing done`);
    return { ok: false, error: NOT_PROVISIONED };
  }

  const startedAt = new Date().toISOString();
  try {
    const firms = await restoreBaseline(targetOf(env));
    await writeReceipt(env, startedAt, true, { trigger, firms });
    console.log(`reset (${trigger}): baseline restored`);
    return { ok: true, firms };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`reset (${trigger}) failed: ${message}`);
    await writeReceipt(env, startedAt, false, { trigger, error: message });
    return { ok: false, error: message };
  }
};
