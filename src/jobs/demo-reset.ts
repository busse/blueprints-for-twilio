// The hosted demo's scheduled reset. With DEMO_LINE="true", every run of
// the Worker's one-minute cron asks whether the data is due to go back to
// the seed baseline, and resets it when it is. The interval comes from
// DEMO_RESET_INTERVAL_MINUTES (src/channels/voice/demo-line.ts), so changing
// it needs no new cron.
//
// The reset is due when the last successful reset or seed, as job_runs
// records it, finished at least one interval ago. A reset wipes and
// rebuilds every firm's data, so it waits while a demo call is running:
// the demo line counter says how many admitted calls haven't ended. It
// waits at most MAX_RESET_DEFERRAL_MS past the due time, then runs anyway,
// so a steady stream of calls can't hold stale data forever. A call that
// is running when that happens keeps its connection. Its next turn reads
// the rebuilt data, and a turn that fails mid-rebuild ends the call with
// the voice channel's short apology.

import { serviceClient } from "../seed/runner";
import { demoLineSettingsFrom } from "../channels/voice/demo-line";
import { demoLineClientOf } from "../channels/voice/demo-line-counter";
import { runReset, NOT_PROVISIONED, type JobEnv, type ResetOutcome } from "./reset";

/** How long past its due time a reset waits for running calls to end. */
export const MAX_RESET_DEFERRAL_MS = 15 * 60_000;

export type DemoResetDecision = "off" | "not_due" | "deferred" | "run";

/** Decides whether this cron run resets the data. Pure, so every branch is tested. */
export const demoResetDecision = (input: {
  enabled: boolean;
  nowMs: number;
  intervalMs: number;
  /** When the last successful reset or seed finished, or null when none is on record. */
  lastBaselineAtMs: number | null;
  /** Admitted demo calls still running, or null when the counter couldn't say. */
  activeCalls: number | null;
}): DemoResetDecision => {
  if (!input.enabled) return "off";
  if (input.lastBaselineAtMs === null) return "run";
  const sinceBaseline = input.nowMs - input.lastBaselineAtMs;
  if (sinceBaseline < input.intervalMs) return "not_due";
  const busy = input.activeCalls === null || input.activeCalls > 0;
  if (busy && sinceBaseline < input.intervalMs + MAX_RESET_DEFERRAL_MS) return "deferred";
  return "run";
};

export type DemoResetEnv = JobEnv & { DEMO_LINE_COUNTER?: DurableObjectNamespace };

export type DemoResetRun = { decision: DemoResetDecision; activeCalls: number | null; reset: ResetOutcome | null };

/** The finish time of the last successful reset or seed, from job_runs, under the service role. */
const lastBaselineAt = async (env: DemoResetEnv & { SUPABASE_SERVICE_ROLE_KEY: string }): Promise<number | null> => {
  const database = serviceClient({ url: env.SUPABASE_URL, anonKey: env.SUPABASE_ANON_KEY, serviceRoleKey: env.SUPABASE_SERVICE_ROLE_KEY });
  const { data, error } = await database
    .from("job_runs")
    .select("finished_at")
    .in("job", ["reset", "seed"])
    .eq("ok", true)
    .order("finished_at", { ascending: false })
    .limit(1);
  if (error) throw new Error(`job_runs could not be read (${error.code ?? "unknown"})`);
  const finishedAt = (data ?? [])[0] as { finished_at: string | null } | undefined;
  return finishedAt?.finished_at ? Date.parse(finishedAt.finished_at) : null;
};

/** One cron run's check, and the reset when it's due. Throws when the reset fails, so the cron run fails. */
export const runScheduledDemoReset = async (env: DemoResetEnv, now: Date, log: (line: string) => void): Promise<DemoResetRun> => {
  const bindings = env as unknown as Readonly<Record<string, unknown>>;
  const settings = demoLineSettingsFrom(bindings);
  if (!settings.enabled) return { decision: "off", activeCalls: null, reset: null };
  const serviceRoleKey = env.SUPABASE_SERVICE_ROLE_KEY;
  if (!serviceRoleKey) throw new Error(`scheduled demo reset failed: ${NOT_PROVISIONED}`);

  const counter = demoLineClientOf(env.DEMO_LINE_COUNTER);
  let activeCalls: number | null = 0;
  if (counter) {
    activeCalls = await counter.active(settings.maxCallSeconds * 1000).catch(() => null);
  }
  const decision = demoResetDecision({
    enabled: true,
    nowMs: now.getTime(),
    intervalMs: settings.resetIntervalMinutes * 60_000,
    lastBaselineAtMs: await lastBaselineAt({ ...env, SUPABASE_SERVICE_ROLE_KEY: serviceRoleKey }),
    activeCalls,
  });
  if (decision === "deferred") log(`demo reset: due, waiting for ${activeCalls ?? "an unknown number of"} running calls`);
  if (decision !== "run") return { decision, activeCalls, reset: null };

  const reset = await runReset(env, "cron");
  if (!reset.ok) throw new Error(`scheduled demo reset failed: ${reset.error}`);
  log(`demo reset: baseline restored with ${activeCalls ?? "an unknown number of"} calls running`);
  return { decision, activeCalls, reset };
};
