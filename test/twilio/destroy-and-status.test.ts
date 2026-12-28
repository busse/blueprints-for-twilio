import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import type { RunDependencies } from "../../scripts/twilio/cli";
import { runDestroy } from "../../scripts/twilio/destroy";
import { readEnvironmentFile } from "../../scripts/twilio/env-file";
import { runSetup } from "../../scripts/twilio/setup";
import { runStatus } from "../../scripts/twilio/status";
import {
  FIRMS,
  createFakeTwilio,
  createTemporaryEnvironment,
  describeCall,
  type FakeTwilio,
} from "./fake-twilio";

const harness = (environmentPath: string, fake: FakeTwilio) => {
  const lines: string[] = [];
  const dependencies: RunDependencies = {
    http: fake.http,
    wait: fake.wait,
    write: (line) => lines.push(line),
    environmentPath,
    firms: FIRMS,
  };
  return { lines, dependencies, output: () => lines.join("\n") };
};

const setUpFully = async () => {
  const path = createTemporaryEnvironment();
  const fake = createFakeTwilio();
  await runSetup({ dryRun: false, firm: null, updateWebhooksDomain: null }, harness(path, fake).dependencies);
  fake.calls.length = 0;
  return { path, fake };
};

const RECORDED_ID_KEYS = [
  "TWILIO_API_KEY",
  "TWILIO_API_SECRET",
  "TWILIO_INTELLIGENCE_CONFIGURATION_ID",
  "TWILIO_WEBHOOK_SIGNING_KEY_ID",
  "TWILIO_WEBHOOK_SIGNING_SECRET",
  "TWILIO_WEBHOOK_SIGNING_SETTING_ID",
  "TWILIO_WEBHOOK_SIGNING_RULE_ID",
  "TWILIO_WEBHOOK_SIGNING_CREATED_BY_SETUP",
  ...["HARBOR_RIDGE", "BLUE_HERON", "QUILLFEN_MUTUAL", "CORROWIND"].flatMap((suffix) => [
    `TWILIO_MEMORY_STORE_ID_${suffix}`,
    `TWILIO_CONVERSATION_CONFIGURATION_ID_${suffix}`,
  ]),
];

describe("destroy", () => {
  it("refuses without --yes and makes zero calls", async () => {
    const { path, fake } = await setUpFully();
    const before = readFileSync(path, "utf8");
    const run = harness(path, fake);

    expect(await runDestroy({ yes: false }, run.dependencies)).toBe(1);

    expect(fake.calls).toEqual([]);
    expect(readFileSync(path, "utf8")).toBe(before);
    expect(run.output()).toContain("Nothing was deleted. Run again with --yes");
    expect(run.output()).toContain("[10/13] Webhook signing rule webhooks_rule_");
    expect(run.output()).toContain("[12/13] Webhook signing key webhooks_sharedkey_");
  });

  it("deletes in the reverse of setup order and clears each id", async () => {
    const { path, fake } = await setUpFully();
    const run = harness(path, fake);

    expect(await runDestroy({ yes: true }, run.dependencies)).toBe(0);

    expect(fake.calls.map(describeCall).map((label) => label.replace(/\/[^/]+$/, "/{id}"))).toEqual([
      ...FIRMS.flatMap(() => [
        "DELETE conversations.twilio.com/v2/ControlPlane/Configurations/{id}",
        "DELETE memory.twilio.com/v1/ControlPlane/Stores/{id}",
      ]),
      "DELETE intelligence.twilio.com/v3/ControlPlane/Configurations/{id}",
      "DELETE webhooks.twilio.com/v1/Webhooks/Rules/{id}",
      "GET webhooks.twilio.com/v1/Webhooks/Operations/{id}",
      "GET webhooks.twilio.com/v1/Webhooks/Operations/{id}",
      "GET webhooks.twilio.com/v1/Webhooks/Operations/{id}",
      "GET webhooks.twilio.com/v1/Webhooks/Operations/{id}",
      "DELETE webhooks.twilio.com/v1/Webhooks/Settings/{id}",
      "DELETE webhooks.twilio.com/v1/Webhooks/SharedKeys/{id}",
      `DELETE api.twilio.com/2010-04-01/Accounts/AC${"0".repeat(32)}/Keys/{id}`,
    ]);
    expect(fake.sharedKeys.size + fake.webhookSettings.size + fake.webhookRules.size).toBe(0);
    expect(fake.apiKeys.size + fake.memoryStores.size).toBe(0);
    expect(fake.intelligenceConfigurations.size + fake.conversationConfigurations.size).toBe(0);
    const values = readEnvironmentFile(path);
    for (const key of RECORDED_ID_KEYS) expect(values.get(key), key).toBe("");
    expect(values.get("TWILIO_PHONE_NUMBER_HARBOR_RIDGE")).toBe("+15555550101");
    expect(fake.phoneNumbers).toHaveLength(4);
  });

  it("visits the last firm first", async () => {
    const { path, fake } = await setUpFully();
    const values = readEnvironmentFile(path);
    await runDestroy({ yes: true }, harness(path, fake).dependencies);
    const configurationOrder = fake.calls
      .filter((call) => call.url.includes("conversations.twilio.com"))
      .map((call) => call.url.split("/").pop());
    expect(configurationOrder).toEqual(
      ["CORROWIND", "QUILLFEN_MUTUAL", "BLUE_HERON", "HARBOR_RIDGE"].map((suffix) =>
        values.get(`TWILIO_CONVERSATION_CONFIGURATION_ID_${suffix}`),
      ),
    );
  });

  it("never calls a phone number endpoint", async () => {
    const { path, fake } = await setUpFully();
    await runDestroy({ yes: true }, harness(path, fake).dependencies);
    expect(fake.calls.some((call) => call.url.includes("IncomingPhoneNumbers"))).toBe(false);
  });

  it("treats a resource Twilio no longer has as deleted", async () => {
    const { path, fake } = await setUpFully();
    fake.memoryStores.clear();
    const run = harness(path, fake);
    expect(await runDestroy({ yes: true }, run.dependencies)).toBe(0);
    expect(run.output()).toContain("Twilio has no such resource. Treating it as deleted.");
    expect(readEnvironmentFile(path).get("TWILIO_MEMORY_STORE_ID_HARBOR_RIDGE")).toBe("");
  });

  it("stops on a failure, keeps the rest recorded, and finishes on a rerun", async () => {
    const { path, fake } = await setUpFully();
    fake.setOverride((call) =>
      call.method === "DELETE" && call.url.includes("memory.twilio.com")
        ? { status: 409, body: { detail: "Store is in use" } }
        : undefined,
    );
    const first = harness(path, fake);
    expect(await runDestroy({ yes: true }, first.dependencies)).toBe(1);
    expect(first.output()).toContain("Delete Conversation Memory store failed with HTTP 409: Store is in use");

    const afterFailure = readEnvironmentFile(path);
    expect(afterFailure.get("TWILIO_CONVERSATION_CONFIGURATION_ID_CORROWIND")).toBe("");
    expect(afterFailure.get("TWILIO_MEMORY_STORE_ID_CORROWIND")).not.toBe("");
    expect(afterFailure.get("TWILIO_API_KEY")).not.toBe("");

    fake.setOverride(() => undefined);
    expect(await runDestroy({ yes: true }, harness(path, fake).dependencies)).toBe(0);
    const values = readEnvironmentFile(path);
    for (const key of RECORDED_ID_KEYS) expect(values.get(key), key).toBe("");

    fake.calls.length = 0;
    const third = harness(path, fake);
    expect(await runDestroy({ yes: true }, third.dependencies)).toBe(0);
    expect(fake.calls).toEqual([]);
    expect(third.output()).toContain("Nothing to delete");
  });
});

describe("status", () => {
  it("reads only and reports each recorded resource", async () => {
    const { path, fake } = await setUpFully();
    fake.memoryStores.clear();
    const before = readFileSync(path, "utf8");
    const run = harness(path, fake);

    expect(await runStatus(run.dependencies)).toBe(0);

    expect(fake.calls.length).toBeGreaterThan(0);
    expect(fake.calls.every((call) => call.method === "GET")).toBe(true);
    expect(readFileSync(path, "utf8")).toBe(before);
    expect(run.output()).toContain("API key: set in .env, exists");
    expect(run.output()).not.toMatch(/SK[0-9]{32}/);
    expect(run.output()).toMatch(/Conversation Memory store \(harbor-ridge\): mem_store_fake[0-9]+ not found in Twilio/);
    expect(run.output()).toMatch(/Phone number \(corrowind\): \+15555550104 exists/);
    expect(run.output()).toMatch(
      /Conversation Configuration \(harbor-ridge\): conv_configuration_fake[0-9]+ exists, voice conversations close when the call ends/,
    );
  });

  it("says when a configuration's voice conversations still wait for a timeout, and which command changes it", async () => {
    const { path, fake } = await setUpFully();
    const configurationId = readEnvironmentFile(path).get("TWILIO_CONVERSATION_CONFIGURATION_ID_CORROWIND") ?? "";
    const stored = fake.conversationConfigurations.get(configurationId) ?? {};
    const channels = stored.channelSettings as Record<string, Record<string, unknown>>;
    fake.conversationConfigurations.set(configurationId, {
      ...stored,
      channelSettings: { ...channels, VOICE: { ...channels.VOICE, statusTimeouts: { inactive: 5, closed: 30 } } },
    });
    fake.calls.length = 0;
    const run = harness(path, fake);
    expect(await runStatus(run.dependencies)).toBe(0);
    expect(fake.calls.every((call) => call.method === "GET")).toBe(true);
    expect(run.output()).toContain(
      "voice conversations go inactive 5 minutes and close 30 minutes after the last communication. Run make update-webhooks DOMAIN=<host> to close them when the call ends",
    );
  });

  it("lists ids that are not recorded and makes no call without an API key", async () => {
    const path = createTemporaryEnvironment();
    const fake = createFakeTwilio();
    const run = harness(path, fake);
    expect(await runStatus(run.dependencies)).toBe(0);
    expect(run.output()).toContain("API key: not recorded (TWILIO_API_KEY is empty)");
    expect(run.output()).toContain("Credentials: auth token only until the key exists.");
    expect(fake.calls).toEqual([]);
  });

  it("exits 1 when a check fails and names the call", async () => {
    const { path, fake } = await setUpFully();
    fake.setOverride(() => ({ status: 500, body: { message: "Internal error" } }));
    const run = harness(path, fake);
    expect(await runStatus(run.dependencies)).toBe(1);
    expect(run.output()).toContain("Get API key failed with HTTP 500: Internal error");
  });

  it("fails with zero calls when the account values are missing", async () => {
    const path = createTemporaryEnvironment({ TWILIO_AUTH_TOKEN: "" });
    const fake = createFakeTwilio();
    const run = harness(path, fake);
    expect(await runStatus(run.dependencies)).toBe(1);
    expect(fake.calls).toEqual([]);
  });
});
