// The hosted demo's scheduled reset: when a cron run resets the data, when
// it waits for a running call, and how long it may wait. The runs against
// a real database are in test/stack/reset.test.ts.
import { describe, expect, it } from "vitest";

import { demoResetDecision, MAX_RESET_DEFERRAL_MS, runScheduledDemoReset } from "../../src/jobs/demo-reset";

const HOUR_MS = 60 * 60_000;
const base = { enabled: true, nowMs: 10 * HOUR_MS, intervalMs: HOUR_MS, activeCalls: 0 };

describe("whether a cron run resets the demo", () => {
  it("does nothing when the demo line is off", () => {
    expect(demoResetDecision({ ...base, enabled: false, lastBaselineAtMs: null })).toBe("off");
  });

  it("resets when no reset or seed is on record", () => {
    expect(demoResetDecision({ ...base, lastBaselineAtMs: null, activeCalls: 3 })).toBe("run");
  });

  it("waits until a whole interval has passed since the last baseline", () => {
    expect(demoResetDecision({ ...base, lastBaselineAtMs: base.nowMs - HOUR_MS + 1 })).toBe("not_due");
    expect(demoResetDecision({ ...base, lastBaselineAtMs: base.nowMs - HOUR_MS })).toBe("run");
  });

  it("waits while a demo call is running, or while the counter can't say", () => {
    expect(demoResetDecision({ ...base, lastBaselineAtMs: base.nowMs - HOUR_MS, activeCalls: 1 })).toBe("deferred");
    expect(demoResetDecision({ ...base, lastBaselineAtMs: base.nowMs - HOUR_MS, activeCalls: null })).toBe("deferred");
  });

  it("runs anyway once it has waited the longest deferral, so steady calls can't hold stale data", () => {
    const due = base.nowMs - HOUR_MS;
    expect(demoResetDecision({ ...base, lastBaselineAtMs: due - MAX_RESET_DEFERRAL_MS + 1, activeCalls: 2 })).toBe("deferred");
    expect(demoResetDecision({ ...base, lastBaselineAtMs: due - MAX_RESET_DEFERRAL_MS, activeCalls: 2 })).toBe("run");
  });
});

describe("the scheduled demo reset's guards", () => {
  const env = { SUPABASE_URL: "http://127.0.0.1:9", SUPABASE_ANON_KEY: "dummy-anon-key-for-local-tests", APP_BUILD_ID: "test" };

  it("touches nothing when the demo line is off", async () => {
    expect(await runScheduledDemoReset(env, new Date(), () => undefined)).toEqual({ decision: "off", activeCalls: null, reset: null });
  });

  it("fails the cron run when the demo line is on and the service role isn't provisioned", async () => {
    await expect(runScheduledDemoReset({ ...env, DEMO_LINE: "true" } as typeof env, new Date(), () => undefined)).rejects.toThrow(
      "service credentials not provisioned",
    );
  });
});
