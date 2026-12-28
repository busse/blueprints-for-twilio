// The reset suite. It changes the seeded data, then runs the reset job
// through the Worker's dispatch route and through the scheduled handler,
// and checks that both restore the exact baseline and write a job_runs
// receipt. It wipes and reseeds, so it runs last and leaves the test stack
// at the fresh baseline.
import { beforeAll, describe, expect, it } from "vitest";

import { worker } from "../../src/worker";
import { MAX_RESET_DEFERRAL_MS, runScheduledDemoReset, type DemoResetEnv } from "../../src/jobs/demo-reset";
import { demoLineClient } from "../../src/channels/voice/demo-line-counter";
import { fakeDemoLineNamespace } from "../channels/voice/demo-line-fakes";
import type { JobEnv } from "../../src/jobs/reset";
import type { FirmExpectations } from "../../src/seed/scenario";
import {
  SERVICE_ROLE_KEY,
  SUPABASE_ANON_KEY,
  SUPABASE_URL,
  countRows,
  escapeHtml,
  firmIdOf,
  firstUserWith,
  get,
  harborRidge,
  plan,
  service,
  signInClient,
  signInThroughApp,
} from "./harness";

const DISPATCH_TOKEN = "stack-test-dispatch-token";

const jobEnv: JobEnv = {
  SUPABASE_URL,
  SUPABASE_ANON_KEY,
  APP_BUILD_ID: "stack-test",
  SUPABASE_SERVICE_ROLE_KEY: SERVICE_ROLE_KEY,
  RESET_DISPATCH_TOKEN: DISPATCH_TOKEN,
};

const executionContext = {
  waitUntil: () => {},
  passThroughOnException: () => {},
  props: {},
} as unknown as ExecutionContext;

const dispatch = (token: string) =>
  worker.fetch(
    new Request("https://worker.test/jobs/reset", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    }),
    jobEnv,
    executionContext,
  );

type JobRun = { id: number; job: string; ok: boolean; detail: Record<string, unknown> };

const lastResetRun = async (): Promise<JobRun | undefined> => {
  const { data, error } = await service
    .from("job_runs")
    .select("id, job, ok, detail")
    .eq("job", "reset")
    .order("id", { ascending: false })
    .limit(1);
  expect(error).toBeNull();
  return (data ?? [])[0] as JobRun | undefined;
};

const supervisor = firstUserWith(harborRidge, (user) => user.active && user.role === "supervisor");
const viewer = firstUserWith(harborRidge, (user) => user.active && user.role === "viewer");
let harborRidgeId = "";

/** Asserts every firm is at its exact baseline, as the service role sees it. */
const expectBaseline = async (): Promise<void> => {
  for (const firm of plan.firms) {
    const firmId = await firmIdOf(firm);
    const count = async (table: string): Promise<number> => {
      const { count: rows, error } = await service
        .from(table)
        .select("*", { count: "exact", head: true })
        .eq("firm_id", firmId);
      expect(error).toBeNull();
      return rows ?? 0;
    };
    for (const [table, column] of Object.entries(TABLE_EXPECTATION)) {
      expect(await count(table), `${firm.slug} ${table}`).toBe(firm.expected[column]);
    }
  }
};

/** Every firm-scoped table and the expectation that counts it. */
const TABLE_EXPECTATION: Record<string, Exclude<keyof FirmExpectations, "appointmentsByStatus" | "proposalsByStatus">> = {
  offices: "offices",
  memberships: "memberships",
  territories: "territories",
  territory_adjusters: "territoryAdjusters",
  policyholders: "policyholders",
  claims: "claims",
  appointments: "appointments",
  firm_policies: "firmPolicies",
  proposals: "proposals",
  receipts: "receipts",
  audit_log: "auditRows",
};

/** Changes data and account state so a reset has something to undo. */
const deface = async (): Promise<void> => {
  const { client } = await signInClient(supervisor);
  const created = await client.rpc("policyholder_create", {
    p_firm_id: harborRidgeId,
    p_full_name: "Reset Suite Policyholder",
    p_phone: "+12915550151",
    p_postal_code: "00011",
    p_messaging_consent: false,
    p_consent_source: "phone_call",
  });
  expect(created.error).toBeNull();
  const { data: scheduled } = await service
    .from("appointments")
    .select("id")
    .eq("firm_id", harborRidgeId)
    .eq("status", "scheduled")
    .limit(1)
    .single();
  const cancelled = await client.rpc("appointment_cancel", { p_appointment_id: scheduled!.id });
  expect(cancelled.error).toBeNull();
  const demoted = await service
    .from("memberships")
    .update({ active: false })
    .eq("firm_id", harborRidgeId)
    .eq("display_name", viewer.displayName);
  expect(demoted.error).toBeNull();
};

beforeAll(async () => {
  harborRidgeId = await firmIdOf(harborRidge);
});

describe("the dispatch route", () => {
  it("refuses a wrong token and changes nothing", async () => {
    const before = await lastResetRun();
    const response = await dispatch("wrong-token");
    expect(response.status).toBe(403);
    expect((await lastResetRun())?.id).toBe(before?.id);
  });

  it("restores data and account state, with a receipt", async () => {
    await deface();
    const viewerClient = (await signInClient(viewer)).client;
    expect(await countRows(viewerClient, "appointments")).toBe(0);

    const response = await dispatch(DISPATCH_TOKEN);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { ok: boolean; firms: { slug: string }[] };
    expect(body.ok).toBe(true);
    expect(body.firms.map((firm) => firm.slug)).toEqual(plan.firms.map((firm) => firm.slug));

    await expectBaseline();
    expect(await countRows(viewerClient, "appointments")).toBe(harborRidge.expected.appointments);

    const receipt = await lastResetRun();
    expect(receipt?.ok).toBe(true);
    expect(receipt?.detail["trigger"]).toBe("dispatch");
  }, 60_000);

  it("leaves seed-relative times current after a reset", async () => {
    const { data, error } = await service
      .from("appointments")
      .select("starts_at, status")
      .in("status", ["scheduled", "confirmed"]);
    expect(error).toBeNull();
    expect((data ?? []).length).toBeGreaterThan(0);
    for (const row of data ?? []) {
      expect(Date.parse(row.starts_at)).toBeGreaterThan(Date.now());
    }
    // Seeded pending proposals wait a day or more, so the Approvals page
    // isn't empty a few hours after a reset, unless the time asked for comes
    // sooner. A deadline is never past that time.
    const pending = await service.from("proposals").select("expires_at, requested_starts_at").eq("status", "pending");
    expect((pending.data ?? []).length).toBeGreaterThan(0);
    for (const row of pending.data ?? []) {
      const deadline = Date.parse(row.expires_at as string);
      const requested = row.requested_starts_at ? Date.parse(row.requested_starts_at as string) : Number.POSITIVE_INFINITY;
      expect(deadline).toBeLessThanOrEqual(requested);
      expect(deadline).toBeGreaterThan(Math.min(Date.now() + 24 * 3_600_000, requested - 1));
    }
  });
});

describe("the scheduled handler", () => {
  it("restores the baseline with a cron receipt", async () => {
    await deface();
    await worker.scheduled({ cron: "0 8 * * *" } as ScheduledController, jobEnv);
    await expectBaseline();
    const receipt = await lastResetRun();
    expect(receipt?.ok).toBe(true);
    expect(receipt?.detail["trigger"]).toBe("cron");
  }, 60_000);
});

// The hosted demo's reset rides the one-minute cron. These runs pass a
// clock ahead of the database's, so the reset falls due without waiting.
describe("the hosted demo's scheduled reset", () => {
  const HOUR_MS = 60 * 60_000;
  const CALLER = "+12935550123";

  const demoEnv = (namespace: DurableObjectNamespace): DemoResetEnv =>
    ({ ...jobEnv, DEMO_LINE: "true", DEMO_RESET_INTERVAL_MINUTES: "60", DEMO_LINE_COUNTER: namespace }) as DemoResetEnv;

  const defacedPolicyholders = async (): Promise<number> => {
    const { count, error } = await service
      .from("policyholders")
      .select("*", { count: "exact", head: true })
      .eq("full_name", "Reset Suite Policyholder");
    expect(error).toBeNull();
    return count ?? 0;
  };

  it("leaves the data alone before an interval has passed", async () => {
    const fake = fakeDemoLineNamespace();
    const before = await lastResetRun();
    const run = await runScheduledDemoReset(demoEnv(fake.namespace), new Date(), () => undefined);
    expect(run.decision).toBe("not_due");
    expect((await lastResetRun())?.id).toBe(before?.id);
  });

  it("waits while a demo call is running, then resets once the call ends", async () => {
    const later = new Date(Date.now() + HOUR_MS + 60_000);
    const fake = fakeDemoLineNamespace(() => later.getTime());
    const counter = demoLineClient(fake.namespace.get(fake.namespace.idFromName("demo-line")));
    expect(await counter.admit({ callSid: `CA${"7".repeat(32)}`, callerNumber: CALLER, callsPerCallerPerDay: 3, callsPerDay: 50 })).toBe("admitted");
    await deface();
    const before = await lastResetRun();

    const waiting = await runScheduledDemoReset(demoEnv(fake.namespace), later, () => undefined);
    expect(waiting).toMatchObject({ decision: "deferred", activeCalls: 1, reset: null });
    expect((await lastResetRun())?.id).toBe(before?.id);
    expect(await defacedPolicyholders()).toBe(1);

    await counter.end(`CA${"7".repeat(32)}`);
    const ran = await runScheduledDemoReset(demoEnv(fake.namespace), later, () => undefined);
    expect(ran).toMatchObject({ decision: "run", activeCalls: 0 });
    await expectBaseline();
    expect(await defacedPolicyholders()).toBe(0);
    const receipt = await lastResetRun();
    expect(receipt?.ok).toBe(true);
    expect(receipt?.detail["trigger"]).toBe("cron");
  }, 60_000);

  it("resets anyway once a running call has held it past the longest deferral", async () => {
    const muchLater = new Date(Date.now() + HOUR_MS + MAX_RESET_DEFERRAL_MS + 60_000);
    const fake = fakeDemoLineNamespace(() => muchLater.getTime());
    const counter = demoLineClient(fake.namespace.get(fake.namespace.idFromName("demo-line")));
    await counter.admit({ callSid: `CA${"8".repeat(32)}`, callerNumber: CALLER, callsPerCallerPerDay: 3, callsPerDay: 50 });
    await deface();
    const ran = await runScheduledDemoReset(demoEnv(fake.namespace), muchLater, () => undefined);
    expect(ran).toMatchObject({ decision: "run", activeCalls: 1 });
    await expectBaseline();
  }, 60_000);

  it("runs from the Worker's one-minute cron", async () => {
    const fake = fakeDemoLineNamespace();
    const before = await lastResetRun();
    // Not due: the last test just reset. The cron run succeeds and resets nothing.
    await worker.scheduled({ cron: "* * * * *" } as ScheduledController, { ...demoEnv(fake.namespace) });
    expect((await lastResetRun())?.id).toBe(before?.id);
    expect(fake.requests).toContain("/active");
  }, 60_000);
});

describe("after a reset, the app works", () => {
  it("a seeded user signs in through the app and sees the baseline", async () => {
    const cookie = await signInThroughApp(supervisor);
    const html = await (await get("/console", cookie)).text();
    expect(html).toContain(escapeHtml(harborRidge.name));
  });

  it("job_runs stays service-role only", async () => {
    const { client } = await signInClient(supervisor);
    expect(await countRows(client, "job_runs")).toBe(0);
  });
});
