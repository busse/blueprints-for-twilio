// How the scripts wait for Webhooks configuration Operations. A real
// account took about 75 seconds to finish a Rule create and answered with
// retry-after: 60. The fake's clock moves only when the scripts wait, so
// nothing here sleeps.

import { describe, expect, it } from "vitest";

import type { RunDependencies } from "../../scripts/twilio/cli";
import { readEnvironmentFile } from "../../scripts/twilio/env-file";
import { runSetup, type SetupOptions } from "../../scripts/twilio/setup";
import { WEBHOOK_OPERATION_BUDGET_MILLISECONDS, WEBHOOK_OPERATION_WAITING_NOTE } from "../../scripts/twilio/twilio-api";
import {
  BROUGHT_API_KEY_SECRET,
  BROUGHT_API_KEY_SID,
  FAKE_PUBLIC_DOMAIN,
  FIRMS,
  createFakeTwilio,
  createTemporaryEnvironment,
  type FakeTwilio,
} from "./fake-twilio";

const CREATE: SetupOptions = { dryRun: false, firm: null, updateWebhooksDomain: null };
const MOVED = "visitline-tests-moved.trycloudflare.com";
const BROUGHT_KEY = { TWILIO_API_KEY: BROUGHT_API_KEY_SID, TWILIO_API_SECRET: BROUGHT_API_KEY_SECRET, TWILIO_AUTH_TOKEN: "" };

const harness = (environmentPath: string, fake: FakeTwilio) => {
  const lines: string[] = [];
  const dependencies: RunDependencies = { http: fake.http, wait: fake.wait, write: (line) => lines.push(line), environmentPath, firms: FIRMS };
  return { dependencies, output: () => lines.join("\n") };
};

const account = (): FakeTwilio => {
  const fake = createFakeTwilio();
  fake.addBroughtApiKey();
  return fake;
};

/** The waits made for the Rule's Operation: everything before the Conversation Intelligence create. */
const ruleWaits = (fake: FakeTwilio): number[] => fake.waits.slice(0, fake.waits.findIndex((wait) => wait === 2000) === -1 ? undefined : fake.waits.indexOf(2000));

const setUp = async (fake: FakeTwilio = account()) => {
  const path = createTemporaryEnvironment(BROUGHT_KEY);
  expect(await runSetup(CREATE, harness(path, fake).dependencies)).toBe(0);
  fake.calls.length = 0;
  fake.waits.length = 0;
  return { path, fake };
};

describe("a Rule create that takes 75 seconds", () => {
  it("finishes, waiting Twilio's retry-after first and then 5 seconds at a time, with one note while it waits", async () => {
    const fake = account();
    const path = createTemporaryEnvironment(BROUGHT_KEY);
    const run = harness(path, fake);

    expect(await runSetup(CREATE, run.dependencies)).toBe(0);

    expect(ruleWaits(fake)).toEqual([60_000, 5000, 5000, 5000]);
    expect(run.output().split(WEBHOOK_OPERATION_WAITING_NOTE)).toHaveLength(2);
    expect(run.output()).toContain("Twilio finished the rule.");
    expect(readEnvironmentFile(path).get("TWILIO_WEBHOOK_SIGNING_RULE_ID")).toMatch(/^webhooks_rule_/);
  });

  it("honours a shorter retry-after, holds a long one to 90 seconds, and waits 5 seconds without one", async () => {
    for (const [header, first] of [["20", 20_000], ["600", 90_000], [null, 5000]] as const) {
      const fake = account();
      fake.webhookRetryAfter = header;
      expect(await runSetup(CREATE, harness(createTemporaryEnvironment(BROUGHT_KEY), fake).dependencies)).toBe(0);
      expect(fake.waits[0], String(header)).toBe(first);
    }
  });

  it("warns and carries on when Twilio is still applying it after 4 minutes, with the Rule recorded", async () => {
    const fake = account();
    fake.webhookOperationMilliseconds = 10 * 60 * 1000;
    const path = createTemporaryEnvironment(BROUGHT_KEY);
    const run = harness(path, fake);

    expect(await runSetup(CREATE, run.dependencies)).toBe(0);

    expect(ruleWaits(fake).reduce((total, wait) => total + wait, 0)).toBe(WEBHOOK_OPERATION_BUDGET_MILLISECONDS);
    expect(run.output()).toMatch(/\[warning\] The webhook signing rule webhooks_rule_\w+ was created and recorded in \.env, and Twilio is still applying it\./);
    expect(run.output()).toContain("Run make twilio-status in a few minutes to check it.");
    expect(readEnvironmentFile(path).get("TWILIO_WEBHOOK_SIGNING_RULE_ID")).toMatch(/^webhooks_rule_/);
    expect(readEnvironmentFile(path).get("TWILIO_CONVERSATION_CONFIGURATION_ID_CORROWIND")).not.toBe("");
  });

  it.each(["FAILED", "CANCELLED"] as const)("stops with exit 1 when the Operation reports %s", async (ending) => {
    const fake = account();
    fake.webhookOperationEnds = ending;
    const path = createTemporaryEnvironment(BROUGHT_KEY);
    const run = harness(path, fake);
    expect(await runSetup(CREATE, run.dependencies)).toBe(1);
    expect(run.output()).toContain(`Create webhook signing rule failed: the operation ended as ${ending}`);
    expect(fake.calls.some((call) => call.url.includes("intelligence.twilio.com"))).toBe(false);
  });
});

describe("update-webhooks and the Rule", () => {
  it("sends no PATCH when the Rule already points at the host, and says so", async () => {
    const { path, fake } = await setUp();
    const run = harness(path, fake);
    expect(await runSetup({ ...CREATE, updateWebhooksDomain: FAKE_PUBLIC_DOMAIN }, run.dependencies)).toBe(0);
    expect(fake.calls.filter((call) => call.method === "PATCH")).toEqual([]);
    expect(fake.calls.some((call) => call.method === "GET" && call.url.includes("/v1/Webhooks/Rules/"))).toBe(true);
    expect(run.output()).toContain(`The webhook signing rule already points at https://${FAKE_PUBLIC_DOMAIN}/. Skipping.`);
  });

  it("moves the Rule and waits the 75 seconds Twilio takes", async () => {
    const { path, fake } = await setUp();
    const run = harness(path, fake);
    expect(await runSetup({ ...CREATE, updateWebhooksDomain: MOVED }, run.dependencies)).toBe(0);
    expect(fake.calls.filter((call) => call.method === "PATCH")).toHaveLength(1);
    expect(fake.waits).toEqual([60_000, 5000, 5000, 5000]);
    expect([...fake.webhookRules.values()][0]?.prefix).toBe(`https://${MOVED}/`);
  });

  it("warns when the move is still propagating after 4 minutes, and still updates every other webhook", async () => {
    const { path, fake } = await setUp();
    fake.webhookOperationMilliseconds = 10 * 60 * 1000;
    const run = harness(path, fake);

    expect(await runSetup({ ...CREATE, updateWebhooksDomain: MOVED }, run.dependencies)).toBe(0);

    expect(run.output()).toContain(`[warning] Twilio accepted the move of the webhook signing rule to https://${MOVED}/ and is still applying it.`);
    expect(run.output()).toContain("Run make twilio-status in a few minutes");
    expect(fake.phoneNumbers.filter((number) => number.voice_url === `https://${MOVED}/twiml`)).toHaveLength(4);
    expect(fake.phoneNumbers.filter((number) => number.status_callback === `https://${MOVED}/twilio/call-events/status`)).toHaveLength(4);
    expect(readEnvironmentFile(path).get("TWILIO_VOICE_PUBLIC_DOMAIN")).toBe(MOVED);
    expect(fake.waits.reduce((total, wait) => total + wait, 0)).toBe(WEBHOOK_OPERATION_BUDGET_MILLISECONDS);
  });

  it("stops when the move reports FAILED", async () => {
    const { path, fake } = await setUp();
    fake.webhookOperationEnds = "FAILED";
    const run = harness(path, fake);
    expect(await runSetup({ ...CREATE, updateWebhooksDomain: MOVED }, run.dependencies)).toBe(1);
    expect(run.output()).toContain("Update webhook signing rule failed: the operation ended as FAILED");
  });

  it("leaves the Rule alone with --skip-signing-key", async () => {
    const { path, fake } = await setUp();
    const run = harness(path, fake);
    expect(await runSetup({ ...CREATE, updateWebhooksDomain: MOVED, skipSigningKey: true }, run.dependencies)).toBe(0);
    expect(fake.calls.filter((call) => call.url.startsWith("https://webhooks.twilio.com/"))).toEqual([]);
    expect(run.output()).toContain("Skipping the webhook signing key (--skip-signing-key).");
    expect(run.output()).toContain("[1/9] Pointing Conversation Intelligence");
  });
});
