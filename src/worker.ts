// The Worker entry point. One deployable with two planes.
//
// The app plane is every user-facing route, handled by src/index.tsx. Its
// bindings (src/env.ts) have no field a service-role client could be built
// from.
//
// The job plane has two jobs. The approvals job (src/approvals/jobs.ts)
// expires proposals past their deadline and delivers approval texts. The
// `scheduled` handler below runs it on the one cron wrangler.toml
// registers, every minute. The reminders job (src/reminders/jobs.ts)
// runs after it on the same cron: it schedules reminders, takes the due
// ones the database releases, and places them through the voice and text
// ports. Outbound calls are off unless OUTBOUND_CALLS_ENABLED is "true",
// and no text sender is wired. Before both, the same cron sweeps reminders
// and approval texts a run left in `sending` (src/reminders/stuck-sends.ts).
//
// The reset job (src/jobs/reset.ts) has three entry points. With
// DEMO_LINE="true", the one-minute cron also runs the hosted demo's
// scheduled reset (src/jobs/demo-reset.ts), which resets the data every
// DEMO_RESET_INTERVAL_MINUTES and waits while a demo call is running. The
// `scheduled` handler runs it for any other cron, and no cron for it is
// registered in wrangler.toml. POST /jobs/reset runs
// it on demand and exists only when RESET_DISPATCH_TOKEN is set. Without
// that token the route answers 404.
//
// Same-origin checks do not apply to /jobs/* (no cookies, no forms). The
// bearer token is the whole authorization, compared as SHA-256 digests so
// a mismatch takes the same time wherever it occurs.
//
// The channel plane is POST /webhook, the Twilio Conversation Orchestrator
// status callback for the SMS channel (src/channels/sms/). It is routed here,
// ahead of the app, so the app's cookie session, same-origin check, and form
// body limits never apply to it. The Twilio signature is its authorization,
// and it has its own body limit. It gets the bindings it reads by name and
// never reads the service-role key.
//
// POST /intelligence-webhook takes Twilio Conversation Intelligence results
// (src/channels/intelligence/). It's routed the same way, with its own
// signature check and body limit, and finds the firm an event belongs to
// from the conversations the channels recorded, under each firm's agent
// session.
//
// The voice channel (src/channels/voice/) adds four routes to the channel
// plane: POST /twiml (the incoming-call webhook), GET /ws (the Twilio
// Conversation Relay socket), and the action and status callbacks. They are
// routed the same way, before the app, with their own signature checks and
// body limit. Each call is held in one Durable Object, CallSessionObject
// below, named by the call's CallSid. The object gets the same filtered
// bindings, so it never sees the service-role key either.

import { app } from "./index";
import { handleIntelligenceRequest, INTELLIGENCE_WEBHOOK_PATH } from "./channels/intelligence";
import { handleSmsRequest, SMS_WEBHOOK_PATH } from "./channels/sms";
import { callSessionDependencies, createCallSession, handleVoiceRequest, isVoiceRoute, VOICE_ROUTES, type CallSession } from "./channels/voice";
import type { VoiceBindings } from "./env";
import { NOT_PROVISIONED, runReset, type JobEnv } from "./jobs/reset";
import { APPROVAL_JOBS_CRON, approvalTextSenderOf, runApprovalJobs } from "./approvals/jobs";
import { serviceClient } from "./seed/runner";
import { runReminderJobs } from "./reminders/jobs";
import { sweepStuckSends } from "./reminders/stuck-sends";
import { textPortOf, voicePortOf } from "./reminders/voice-port";
import { runScheduledDemoReset } from "./jobs/demo-reset";
import { createDemoLineCounter, handleDemoLineRequest, type CounterStorage, type DemoLineCounter } from "./channels/voice/demo-line-counter";

// workerd reads every named export of this entry module and refuses to
// start when one is a string or a number, so the cron constant lives in
// src/approvals/jobs.ts. test/approvals/jobs.test.ts checks this.

/** Runs the approvals job on the job plane, with the service role. Throws on failure so the cron run fails. */
const runScheduledApprovals = async (env: WorkerEnv) => {
  const sender = approvalTextSenderOf(env);
  if (!env.SUPABASE_SERVICE_ROLE_KEY) {
    throw new Error(`scheduled approvals failed: ${NOT_PROVISIONED}`);
  }
  const database = serviceClient({ url: env.SUPABASE_URL, anonKey: env.SUPABASE_ANON_KEY, serviceRoleKey: env.SUPABASE_SERVICE_ROLE_KEY });
  return runApprovalJobs({
    database,
    sender,
    appOrigin: env.APP_ORIGIN?.trim() || null,
    now: new Date(),
    log: (line) => console.log(line),
  });
};

/** Runs the reminders job on the job plane, with the service role. Throws on failure so the cron run fails. */
const runScheduledReminders = async (env: WorkerEnv) => {
  if (!env.SUPABASE_SERVICE_ROLE_KEY) {
    throw new Error(`scheduled reminders failed: ${NOT_PROVISIONED}`);
  }
  const bindings = env as unknown as Readonly<Record<string, unknown>>;
  const database = serviceClient({ url: env.SUPABASE_URL, anonKey: env.SUPABASE_ANON_KEY, serviceRoleKey: env.SUPABASE_SERVICE_ROLE_KEY });
  return runReminderJobs({ database, voice: voicePortOf(bindings), text: textPortOf(bindings), log: (line) => console.log(line) });
};

/** Sweeps sends a run left in `sending`, on the job plane, with the service role. Throws on failure so the cron run fails. */
const runScheduledSweep = async (env: WorkerEnv) => {
  if (!env.SUPABASE_SERVICE_ROLE_KEY) {
    throw new Error(`scheduled sweep failed: ${NOT_PROVISIONED}`);
  }
  const database = serviceClient({ url: env.SUPABASE_URL, anonKey: env.SUPABASE_ANON_KEY, serviceRoleKey: env.SUPABASE_SERVICE_ROLE_KEY });
  return sweepStuckSends(database, (line) => console.log(line));
};

export type { JobEnv };

/** Every binding the Worker reads: the job plane's plus the voice channel's namespace. */
export type WorkerEnv = JobEnv & VoiceBindings;

/** The job plane's routes, exported so tests can name them. */
export const JOB_ROUTES = ["/jobs/reset"] as const;

/** The channel plane's routes, exported so tests can name them. */
export const CHANNEL_ROUTES = [SMS_WEBHOOK_PATH, INTELLIGENCE_WEBHOOK_PATH] as const;

/** The voice channel's routes on the channel plane. */
export const VOICE_CHANNEL_ROUTES = VOICE_ROUTES;

/**
 * The bindings the channels may read: every binding except the
 * service-role key and the reset dispatch token, which stay on the job plane.
 */
export const channelBindings = (env: WorkerEnv): Readonly<Record<string, unknown>> =>
  Object.fromEntries(
    Object.entries(env as unknown as Record<string, unknown>).filter(
      ([key]) =>
        key !== "SUPABASE_SERVICE_ROLE_KEY" &&
        key !== "RESET_DISPATCH_TOKEN" &&
        key !== "CALL_SESSIONS" &&
        key !== "DEMO_LINE_COUNTER" &&
        key !== "PASSKEY_VERIFIER_KEY",
    ),
  );

const json = (body: unknown, status: number): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });

const sha256 = async (value: string): Promise<Uint8Array> =>
  new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));

/** Compares the presented bearer token with the expected one by digest. */
export const tokenMatches = async (header: string | null, expected: string): Promise<boolean> => {
  if (!header || !header.startsWith("Bearer ")) return false;
  const [presentedDigest, expectedDigest] = await Promise.all([
    sha256(header.slice("Bearer ".length)),
    sha256(expected),
  ]);
  let difference = 0;
  for (let index = 0; index < presentedDigest.length; index += 1) {
    difference |= (presentedDigest[index] ?? 0) ^ (expectedDigest[index] ?? 0);
  }
  return difference === 0;
};

const handleJobs = async (request: Request, env: JobEnv): Promise<Response> => {
  const path = new URL(request.url).pathname;

  // No token, no dispatch surface. The answer is 404 so an unconfigured
  // route does not advertise itself.
  if (!env.RESET_DISPATCH_TOKEN) return json({ error: "not found" }, 404);
  if (!(JOB_ROUTES as readonly string[]).includes(path)) return json({ error: "not found" }, 404);
  if (request.method !== "POST") return json({ error: "method not allowed" }, 405);
  if (!(await tokenMatches(request.headers.get("authorization"), env.RESET_DISPATCH_TOKEN))) {
    return json({ error: "forbidden" }, 403);
  }

  const outcome = await runReset(env, "dispatch");
  if (outcome.ok) return json(outcome, 200);
  return json(outcome, outcome.error === NOT_PROVISIONED ? 503 : 500);
};

/**
 * One phone call. The Workers runtime needs a class here. It's a shell: the
 * call's behavior is createCallSession in src/channels/voice/call-session.ts.
 * It gets the channel's filtered bindings, never the service-role key or
 * the reset token.
 */
export class CallSessionObject {
  private readonly session: CallSession;

  constructor(state: DurableObjectState, env: WorkerEnv) {
    this.session = createCallSession({
      ...callSessionDependencies(channelBindings(env)),
      // What a turn needs is written here, so a restart mid-call reads it back.
      // The alarm closes a call that gets no further callback, so its record doesn't keep the caller's number.
      storage: {
        get: (key) => state.storage.get(key),
        put: (key, value) => state.storage.put(key, value),
        setAlarm: (delayMs) => state.storage.setAlarm(Date.now() + delayMs),
        deleteAlarm: () => state.storage.deleteAlarm(),
      },
    });
  }

  fetch(request: Request): Promise<Response> {
    return this.session.fetch(request);
  }

  alarm(): Promise<void> {
    return this.session.alarm();
  }
}

/**
 * The public demo line's one counter (src/channels/voice/demo-line-counter.ts).
 * Another shell: the Worker names one object, and it holds the two daily
 * caps' records. It gets no bindings at all.
 */
export class DemoLineObject {
  private readonly counter: DemoLineCounter;

  constructor(state: DurableObjectState) {
    const storage: CounterStorage = {
      get: (key) => state.storage.get(key),
      put: (key, value) => state.storage.put(key, value),
      delete: (keys) => state.storage.delete(keys),
      list: (options) => state.storage.list(options),
      setAlarm: (atMs) => state.storage.setAlarm(atMs),
    };
    this.counter = createDemoLineCounter(storage);
  }

  fetch(request: Request): Promise<Response> {
    return handleDemoLineRequest(this.counter, request, Date.now());
  }

  async alarm(): Promise<void> {
    await this.counter.purge(Date.now());
  }
}

export const worker = {
  fetch: (
    request: Request,
    env: WorkerEnv,
    executionContext: ExecutionContext,
  ): Response | Promise<Response> => {
    const path = new URL(request.url).pathname;
    if (path.startsWith("/jobs/")) return handleJobs(request, env);
    if (path === SMS_WEBHOOK_PATH) return handleSmsRequest(request, channelBindings(env), executionContext);
    if (path === INTELLIGENCE_WEBHOOK_PATH) return handleIntelligenceRequest(request, channelBindings(env), executionContext);
    if (isVoiceRoute(path)) return handleVoiceRequest(request, channelBindings(env), env.CALL_SESSIONS, env.DEMO_LINE_COUNTER);
    return app.fetch(request, env, executionContext);
  },

  /**
   * Awaited instead of passed to waitUntil, so a failed run fails the
   * scheduled invocation and shows in the platform's cron metrics. The
   * job_runs receipt records why.
   */
  scheduled: async (controller: ScheduledController, env: WorkerEnv): Promise<void> => {
    if (controller.cron === APPROVAL_JOBS_CRON) {
      // The sweep runs first, so a send it puts back to waiting goes out
      // in this run. Then both jobs run, and a failure in any fails the
      // cron run.
      const sweep = await Promise.allSettled([runScheduledSweep(env)]);
      const [approvals, reminders] = await Promise.allSettled([runScheduledApprovals(env), runScheduledReminders(env)]);
      // The hosted demo's reset runs after both, so it never wipes data
      // under a job that's still writing.
      const [demoReset] = await Promise.allSettled([runScheduledDemoReset(env, new Date(), (line) => console.log(line))]);
      for (const settled of [approvals, reminders, ...sweep, demoReset]) if (settled.status === "rejected") throw settled.reason;
      return;
    }
    console.log(`scheduled reset firing (cron: ${controller.cron})`);
    const outcome = await runReset(env, "cron");
    if (!outcome.ok) throw new Error(`scheduled reset failed: ${outcome.error}`);
  },
} satisfies ExportedHandler<WorkerEnv>;

// The Workers runtime requires a default export for the module entry.
export default worker;
