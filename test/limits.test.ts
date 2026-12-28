// The rate limiter and the job plane's closed-by-default dispatch route.
// Neither needs a database.
import { describe, expect, it } from "vitest";

import { createLimiter } from "../src/limits";
import { tokenMatches, worker } from "../src/worker";
import type { JobEnv } from "../src/jobs/reset";

describe("the limiter", () => {
  it("allows up to the limit in a window, then refuses", () => {
    const limiter = createLimiter({ limit: 2, windowMilliseconds: 1000 });
    expect(limiter.take("a", 0)).toBe(true);
    expect(limiter.take("a", 10)).toBe(true);
    expect(limiter.take("a", 20)).toBe(false);
    expect(limiter.take("b", 20)).toBe(true);
  });

  it("opens a new window after the old one ends", () => {
    const limiter = createLimiter({ limit: 1, windowMilliseconds: 1000 });
    expect(limiter.take("a", 0)).toBe(true);
    expect(limiter.take("a", 500)).toBe(false);
    expect(limiter.retryAfterSeconds("a", 500)).toBe(1);
    expect(limiter.take("a", 1000)).toBe(true);
  });
});

const executionContext = {
  waitUntil: () => {},
  passThroughOnException: () => {},
  props: {},
} as unknown as ExecutionContext;

const baseEnv: JobEnv = { SUPABASE_URL: "", SUPABASE_ANON_KEY: "", APP_BUILD_ID: "test" };

const post = (path: string, env: JobEnv, authorization?: string) =>
  worker.fetch(
    new Request(`https://worker.test${path}`, {
      method: "POST",
      headers: authorization ? { authorization } : {},
    }),
    env,
    executionContext,
  );

describe("the job plane", () => {
  it("answers 404 for /jobs/reset when no dispatch token is set", async () => {
    const response = await post("/jobs/reset", baseEnv, "Bearer anything");
    expect(response.status).toBe(404);
  });

  it("refuses a wrong token and an unknown job route", async () => {
    const env = { ...baseEnv, RESET_DISPATCH_TOKEN: "expected-token" };
    expect((await post("/jobs/reset", env, "Bearer wrong")).status).toBe(403);
    expect((await post("/jobs/reset", env)).status).toBe(403);
    expect((await post("/jobs/other", env, "Bearer expected-token")).status).toBe(404);
  });

  it("refuses GET on the dispatch route", async () => {
    const env = { ...baseEnv, RESET_DISPATCH_TOKEN: "expected-token" };
    const response = await worker.fetch(
      new Request("https://worker.test/jobs/reset"),
      env,
      executionContext,
    );
    expect(response.status).toBe(405);
  });

  it("answers 503 with a correct token when the service-role key is missing", async () => {
    const env = { ...baseEnv, RESET_DISPATCH_TOKEN: "expected-token" };
    const response = await post("/jobs/reset", env, "Bearer expected-token");
    expect(response.status).toBe(503);
  });

  it("fails a scheduled run when the service-role key is missing", async () => {
    await expect(
      worker.scheduled({ cron: "0 8 * * *" } as ScheduledController, baseEnv),
    ).rejects.toThrow("not provisioned");
  });

  it("compares tokens by value", async () => {
    expect(await tokenMatches("Bearer same", "same")).toBe(true);
    expect(await tokenMatches("Bearer different", "same")).toBe(false);
    expect(await tokenMatches("same", "same")).toBe(false);
    expect(await tokenMatches(null, "same")).toBe(false);
  });

  it("passes every other path to the app", async () => {
    const response = await worker.fetch(
      new Request("https://worker.test/healthz"),
      baseEnv,
      executionContext,
    );
    expect(response.status).toBe(200);
  });
});
