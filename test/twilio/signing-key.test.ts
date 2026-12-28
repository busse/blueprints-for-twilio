// The webhook signing key in setup, status, update-webhooks, and destroy,
// against the fake Webhooks configuration API. Every id and secret is
// fictional, and nothing here opens a socket.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import type { RunDependencies } from "../../scripts/twilio/cli";
import { runDestroy } from "../../scripts/twilio/destroy";
import { readEnvironmentFile, updateEnvironmentFile } from "../../scripts/twilio/env-file";
import { runSetup, type SetupOptions } from "../../scripts/twilio/setup";
import { signingPartsCreatedBySetup } from "../../scripts/twilio/signing";
import { runStatus } from "../../scripts/twilio/status";
import {
  BROUGHT_API_KEY_SECRET,
  BROUGHT_API_KEY_SID,
  FAKE_PUBLIC_DOMAIN,
  FIRMS,
  createFakeTwilio,
  createTemporaryEnvironment,
  credentialUsed,
  describeCall,
  type FakeTwilio,
} from "./fake-twilio";

const CREATE: SetupOptions = { dryRun: false, firm: null, updateWebhooksDomain: null };
const OTHER_PUBLIC_DOMAIN = "visitline-tests-moved.trycloudflare.com";
const BROUGHT_KEY = { TWILIO_API_KEY: BROUGHT_API_KEY_SID, TWILIO_API_SECRET: BROUGHT_API_KEY_SECRET, TWILIO_AUTH_TOKEN: "" };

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

const broughtKeyAccount = (): FakeTwilio => {
  const fake = createFakeTwilio();
  fake.addBroughtApiKey();
  return fake;
};

const webhooksCalls = (fake: FakeTwilio) => fake.calls.filter((call) => call.url.startsWith("https://webhooks.twilio.com/"));

const jsonOf = (body: string | undefined): unknown => JSON.parse(body ?? "{}");

/** Every secret the fake ever handed out, plus the one .env holds. */
const expectNoSigningSecret = (printed: string, fake: FakeTwilio, path: string): void => {
  for (const { secret } of fake.sharedKeys.values()) expect(printed).not.toContain(secret);
  const recorded = readEnvironmentFile(path).get("TWILIO_WEBHOOK_SIGNING_SECRET") ?? "";
  if (recorded.length > 0) expect(printed).not.toContain(recorded);
  expect(printed).not.toMatch(/fake-shared-signing-secret/);
};

describe("setup creates the signing key before the other resources", () => {
  it("creates the SharedKey, then a Setting that signs with it, then a Rule for the host, all with the API key", async () => {
    const path = createTemporaryEnvironment(BROUGHT_KEY);
    const fake = broughtKeyAccount();
    const run = harness(path, fake);

    expect(await runSetup(CREATE, run.dependencies)).toBe(0);

    const calls = webhooksCalls(fake);
    expect(calls.map(describeCall).map((label) => label.replace(/webhooks_operation_\w+$/, "{operation}"))).toEqual([
      "POST webhooks.twilio.com/v1/Webhooks/SharedKeys",
      "POST webhooks.twilio.com/v1/Webhooks/Settings",
      "POST webhooks.twilio.com/v1/Webhooks/Rules",
      "GET webhooks.twilio.com/v1/Webhooks/Operations/{operation}",
      "GET webhooks.twilio.com/v1/Webhooks/Operations/{operation}",
      "GET webhooks.twilio.com/v1/Webhooks/Operations/{operation}",
      "GET webhooks.twilio.com/v1/Webhooks/Operations/{operation}",
    ]);
    for (const call of calls) expect(credentialUsed(call), describeCall(call)).toBe("API key");
    // The signing calls come before the first Conversation Intelligence call.
    const firstIntelligence = fake.calls.findIndex((call) => call.url.includes("intelligence.twilio.com"));
    expect(fake.calls.indexOf(calls.at(-1)!)).toBeLessThan(firstIntelligence);

    const values = readEnvironmentFile(path);
    const keyId = values.get("TWILIO_WEBHOOK_SIGNING_KEY_ID") ?? "";
    const settingId = values.get("TWILIO_WEBHOOK_SIGNING_SETTING_ID") ?? "";
    expect(jsonOf(calls[0]?.body)).toEqual({ friendlyName: "demo-signing-key" });
    expect(jsonOf(calls[1]?.body)).toEqual({
      friendlyName: "demo-signing",
      auth: { source: "INLINE", value: { scheme: "NONE" } },
      signature: { type: "SHARED_KEY", sharedKeyId: keyId, algorithm: "HMAC_SHA256" },
    });
    expect(jsonOf(calls[2]?.body)).toEqual({
      friendlyName: "demo-signing-rule",
      matchType: "PREFIX_MATCH",
      prefix: `https://${FAKE_PUBLIC_DOMAIN}/`,
      settings: [{ settingId, percentage: 100 }],
    });
    expect(values.get("TWILIO_WEBHOOK_SIGNING_SECRET")).toBe(fake.sharedKeys.get(keyId)?.secret);
    expect(values.get("TWILIO_WEBHOOK_SIGNING_RULE_ID")).toBe([...fake.webhookRules.keys()][0]);
    expect(values.get("TWILIO_WEBHOOK_SIGNING_CREATED_BY_SETUP")).toBe("key,setting,rule");
    expect(run.output()).toContain("[2/13] Creating the webhook signing key demo-signing-key");
    expect(run.output()).toContain("[4/13] Creating the webhook signing rule demo-signing-rule for https://visitline-tests.trycloudflare.com/");
    expect(run.output()).toContain("Its secret goes to .env only and is never printed.");
    expectNoSigningSecret(run.output(), fake, path);
  });

  it("saves the key id and secret before the Setting is requested", async () => {
    const path = createTemporaryEnvironment(BROUGHT_KEY);
    const fake = broughtKeyAccount();
    let secretOnDiskWhenSettingSent = "";
    fake.setOverride((call) => {
      if (call.method === "POST" && call.url.endsWith("/v1/Webhooks/Settings")) {
        secretOnDiskWhenSettingSent = readEnvironmentFile(path).get("TWILIO_WEBHOOK_SIGNING_SECRET") ?? "";
      }
      return undefined;
    });
    await runSetup(CREATE, harness(path, fake).dependencies);
    expect(secretOnDiskWhenSettingSent).toMatch(/^fake-shared-signing-secret-/);
  });

  it("reads the Rule id from the finished Operation when the 202 body has no Rule", async () => {
    const path = createTemporaryEnvironment(BROUGHT_KEY);
    const fake = broughtKeyAccount();
    fake.ruleBodyShape = "operation-only";
    expect(await runSetup(CREATE, harness(path, fake).dependencies)).toBe(0);
    expect(readEnvironmentFile(path).get("TWILIO_WEBHOOK_SIGNING_RULE_ID")).toBe([...fake.webhookRules.keys()][0]);
  });
});

describe("rerunning and resuming", () => {
  it("makes no signing call when .env records all three", async () => {
    const path = createTemporaryEnvironment(BROUGHT_KEY);
    const fake = broughtKeyAccount();
    await runSetup(CREATE, harness(path, fake).dependencies);
    fake.calls.length = 0;
    const run = harness(path, fake);

    expect(await runSetup(CREATE, run.dependencies)).toBe(0);

    expect(fake.calls).toEqual([]);
    expect(run.output()).toContain("[2/13] The webhook signing key is already recorded as webhooks_sharedkey_");
    expect(run.output()).toContain("[4/13] The webhook signing rule is already recorded as webhooks_rule_");
    expectNoSigningSecret(run.output(), fake, path);
  });

  it("continues from the Setting when the first run stopped after the key, and never makes a second key", async () => {
    const path = createTemporaryEnvironment(BROUGHT_KEY);
    const fake = broughtKeyAccount();
    fake.setOverride((call) =>
      call.method === "POST" && call.url.endsWith("/v1/Webhooks/Settings") ? { status: 503, body: { message: "Service unavailable" } } : undefined,
    );
    const first = harness(path, fake);
    expect(await runSetup(CREATE, first.dependencies)).toBe(1);
    expect(first.output()).toContain("Create webhook signing setting failed with HTTP 503: Service unavailable");
    const afterFirst = readEnvironmentFile(path);
    expect(afterFirst.get("TWILIO_WEBHOOK_SIGNING_KEY_ID")).toMatch(/^webhooks_sharedkey_/);
    expect(afterFirst.get("TWILIO_WEBHOOK_SIGNING_SETTING_ID")).toBe("");
    expect(afterFirst.get("TWILIO_INTELLIGENCE_CONFIGURATION_ID")).toBe("");

    fake.setOverride(() => undefined);
    fake.calls.length = 0;
    const second = harness(path, fake);
    expect(await runSetup(CREATE, second.dependencies)).toBe(0);
    expect(webhooksCalls(fake).filter((call) => call.method === "POST").map(describeCall)).toEqual([
      "POST webhooks.twilio.com/v1/Webhooks/Settings",
      "POST webhooks.twilio.com/v1/Webhooks/Rules",
    ]);
    expect(fake.sharedKeys.size).toBe(1);
    expect(readEnvironmentFile(path).get("TWILIO_WEBHOOK_SIGNING_CREATED_BY_SETUP")).toBe("key,setting,rule");
    expectNoSigningSecret(first.output() + second.output(), fake, path);
  });

  it("keeps the Rule id when its Operation fails, so a rerun doesn't make a second Rule", async () => {
    const path = createTemporaryEnvironment(BROUGHT_KEY);
    const fake = broughtKeyAccount();
    fake.setOverride((call) =>
      call.method === "GET" && call.url.includes("/v1/Webhooks/Operations/")
        ? { status: 200, body: { status: "FAILED", error: { detail: "Propagation failed" } } }
        : undefined,
    );
    const run = harness(path, fake);
    expect(await runSetup(CREATE, run.dependencies)).toBe(1);
    expect(run.output()).toContain("Create webhook signing rule failed: the operation ended as FAILED (Propagation failed)");
    expect(readEnvironmentFile(path).get("TWILIO_WEBHOOK_SIGNING_RULE_ID")).toMatch(/^webhooks_rule_/);
  });

  it("stops before any request when .env has a key id without its secret", async () => {
    const path = createTemporaryEnvironment({ ...BROUGHT_KEY, TWILIO_WEBHOOK_SIGNING_KEY_ID: `webhooks_sharedkey_${"3".repeat(26)}` });
    const fake = broughtKeyAccount();
    const run = harness(path, fake);
    expect(await runSetup(CREATE, run.dependencies)).toBe(1);
    expect(fake.calls).toEqual([]);
    expect(run.output()).toContain("TWILIO_WEBHOOK_SIGNING_KEY_ID is set but TWILIO_WEBHOOK_SIGNING_SECRET is empty.");
    expect(run.output()).toContain("cannot be read back");
  });
});

describe("rejected requests", () => {
  it("stops on a 401 that isn't the terms gate, naming the call, with no auth token to fall back to", async () => {
    const path = createTemporaryEnvironment(BROUGHT_KEY);
    const fake = broughtKeyAccount();
    fake.setOverride((call) =>
      call.url.endsWith("/v1/Webhooks/SharedKeys") ? { status: 401, body: { message: "Authenticate", status: 401 } } : undefined,
    );
    const run = harness(path, fake);
    expect(await runSetup(CREATE, run.dependencies)).toBe(1);
    expect(run.output()).toContain("[error] Create webhook signing key failed with HTTP 401: Authenticate");
    expect(fake.calls.filter((call) => call.url.includes("intelligence.twilio.com"))).toEqual([]);
  });

  it("stops on a 403 with the auth token in .env and explains the opt-in, without retrying", async () => {
    const path = createTemporaryEnvironment({ TWILIO_API_KEY: BROUGHT_API_KEY_SID, TWILIO_API_SECRET: BROUGHT_API_KEY_SECRET });
    const fake = broughtKeyAccount();
    fake.setOverride((call) => (call.url.endsWith("/v1/Webhooks/Settings") ? { status: 403, body: { message: "Forbidden", status: 403 } } : undefined));
    const run = harness(path, fake);
    expect(await runSetup(CREATE, run.dependencies)).toBe(1);
    expect(run.output()).toContain("Create webhook signing setting failed: rejected with HTTP 403 when it used the API key.");
    expect(fake.calls.filter((call) => credentialUsed(call) === "auth token")).toEqual([]);
  });

  it("reports Twilio's limit of 50 SharedKeys by its message", async () => {
    const path = createTemporaryEnvironment(BROUGHT_KEY);
    const fake = broughtKeyAccount();
    for (let index = 0; index < 50; index += 1) fake.sharedKeys.set(`webhooks_sharedkey_${String(index).padStart(26, "9")}`, { friendlyName: "other", secret: "other" });
    const run = harness(path, fake);
    expect(await runSetup(CREATE, run.dependencies)).toBe(1);
    expect(run.output()).toContain("Create webhook signing key failed with HTTP 400: Resource limit reached");
  });
});

describe("the dry run", () => {
  it("shows the three signing steps and the rule prefix, and makes no call", async () => {
    const path = createTemporaryEnvironment(BROUGHT_KEY);
    const fake = broughtKeyAccount();
    const before = readFileSync(path, "utf8");
    const run = harness(path, fake);
    expect(await runSetup({ ...CREATE, dryRun: true }, run.dependencies)).toBe(0);
    expect(fake.calls).toEqual([]);
    expect(readFileSync(path, "utf8")).toBe(before);
    expect(run.output()).toContain("[2/13] Webhook signing key demo-signing-key: create with the API key, then write TWILIO_WEBHOOK_SIGNING_KEY_ID");
    expect(run.output()).toContain("  demo-signing-rule (17 characters, Webhook signing rule)");
  });

  it("names the recorded key by id and never prints its secret", async () => {
    const recorded = {
      ...BROUGHT_KEY,
      TWILIO_WEBHOOK_SIGNING_KEY_ID: `webhooks_sharedkey_${"4".repeat(26)}`,
      TWILIO_WEBHOOK_SIGNING_SECRET: "fake-recorded-signing-secret-value",
    };
    const path = createTemporaryEnvironment(recorded);
    const run = harness(path, broughtKeyAccount());
    expect(await runSetup({ ...CREATE, dryRun: true }, run.dependencies)).toBe(0);
    expect(run.output()).toContain(`[2/13] Webhook signing key: skip, TWILIO_WEBHOOK_SIGNING_KEY_ID records webhooks_sharedkey_${"4".repeat(26)}`);
    expect(run.output()).not.toContain("fake-recorded-signing-secret-value");
  });

  it("shows the rule update in a dry run of update-webhooks", async () => {
    const path = createTemporaryEnvironment(BROUGHT_KEY);
    const fake = broughtKeyAccount();
    await runSetup(CREATE, harness(path, fake).dependencies);
    fake.calls.length = 0;
    const run = harness(path, fake);
    expect(await runSetup({ ...CREATE, dryRun: true, updateWebhooksDomain: OTHER_PUBLIC_DOMAIN }, run.dependencies)).toBe(0);
    expect(fake.calls).toEqual([]);
    expect(run.output()).toMatch(/\[1\/10\] Webhook signing rule webhooks_rule_\w+: prefix https:\/\/visitline-tests-moved\.trycloudflare\.com\/, unless it already has it \(API key\)/);
  });
});

describe("--skip-signing-key", () => {
  it("makes no signing call, says the auth token signs webhooks, and keeps the old step count", async () => {
    const path = createTemporaryEnvironment(BROUGHT_KEY);
    const fake = broughtKeyAccount();
    const run = harness(path, fake);
    expect(await runSetup({ ...CREATE, skipSigningKey: true }, run.dependencies)).toBe(0);
    expect(webhooksCalls(fake)).toEqual([]);
    expect(run.output()).toContain("Skipping the webhook signing key (--skip-signing-key). Twilio signs webhooks with the account auth token");
    expect(run.output()).toContain("[10/10] Creating the Conversation Configuration demo-corrowind-orch");
    expect(readEnvironmentFile(path).get("TWILIO_WEBHOOK_SIGNING_KEY_ID")).toBe("");
  });
});

describe("update-webhooks moves the rule with the host", () => {
  it("patches the Rule's prefix, waits for the Operation, and status then shows it matches", async () => {
    const path = createTemporaryEnvironment(BROUGHT_KEY);
    const fake = broughtKeyAccount();
    await runSetup(CREATE, harness(path, fake).dependencies);
    const ruleId = readEnvironmentFile(path).get("TWILIO_WEBHOOK_SIGNING_RULE_ID") ?? "";
    fake.calls.length = 0;
    const run = harness(path, fake);

    expect(await runSetup({ ...CREATE, updateWebhooksDomain: OTHER_PUBLIC_DOMAIN }, run.dependencies)).toBe(0);

    const patch = fake.calls.find((call) => call.method === "PATCH");
    expect(patch && describeCall(patch)).toBe(`PATCH webhooks.twilio.com/v1/Webhooks/Rules/${ruleId}`);
    expect(jsonOf(patch?.body)).toEqual({ matchType: "PREFIX_MATCH", prefix: `https://${OTHER_PUBLIC_DOMAIN}/` });
    expect(fake.webhookRules.get(ruleId)?.prefix).toBe(`https://${OTHER_PUBLIC_DOMAIN}/`);
    expect(credentialUsed(patch!)).toBe("API key");
    expect(run.output()).toContain(`[1/10] Pointing webhook signing rule ${ruleId} at https://${OTHER_PUBLIC_DOMAIN}/`);

    const status = harness(path, fake);
    expect(await runStatus(status.dependencies)).toBe(0);
    expect(status.output()).toContain(`Webhook signing rule: ${ruleId} exists, prefix https://${OTHER_PUBLIC_DOMAIN}/`);
  });

  it("says the auth token still signs webhooks when no rule is recorded", async () => {
    const path = createTemporaryEnvironment(BROUGHT_KEY);
    const fake = broughtKeyAccount();
    await runSetup({ ...CREATE, skipSigningKey: true }, harness(path, fake).dependencies);
    const run = harness(path, fake);
    expect(await runSetup({ ...CREATE, updateWebhooksDomain: OTHER_PUBLIC_DOMAIN }, run.dependencies)).toBe(0);
    expect(run.output()).toContain("No webhook signing rule is recorded, so Twilio signs these webhooks with the auth token.");
    expect(webhooksCalls(fake)).toEqual([]);
  });
});

describe("status", () => {
  it("reports the key, the Setting, and the Rule as recorded and existing, and never the secret", async () => {
    const path = createTemporaryEnvironment(BROUGHT_KEY);
    const fake = broughtKeyAccount();
    await runSetup(CREATE, harness(path, fake).dependencies);
    const values = readEnvironmentFile(path);
    const run = harness(path, fake);

    expect(await runStatus(run.dependencies)).toBe(0);

    expect(run.output()).toContain(`Webhook signing key: ${values.get("TWILIO_WEBHOOK_SIGNING_KEY_ID")} exists, secret set in .env`);
    expect(run.output()).toContain(`Webhook signing setting: ${values.get("TWILIO_WEBHOOK_SIGNING_SETTING_ID")} exists`);
    expect(run.output()).toContain(`Webhook signing rule: ${values.get("TWILIO_WEBHOOK_SIGNING_RULE_ID")} exists, prefix https://${FAKE_PUBLIC_DOMAIN}/`);
    expectNoSigningSecret(run.output(), fake, path);
  });

  it("flags a Rule whose prefix no longer matches the recorded host, and a missing Setting", async () => {
    const path = createTemporaryEnvironment(BROUGHT_KEY);
    const fake = broughtKeyAccount();
    await runSetup(CREATE, harness(path, fake).dependencies);
    updateEnvironmentFile(path, { TWILIO_VOICE_PUBLIC_DOMAIN: OTHER_PUBLIC_DOMAIN });
    fake.webhookSettings.clear();
    const run = harness(path, fake);
    expect(await runStatus(run.dependencies)).toBe(0);
    expect(run.output()).toContain(`does not match TWILIO_VOICE_PUBLIC_DOMAIN. Run make update-webhooks DOMAIN=<host>`);
    expect(run.output()).toMatch(/Webhook signing setting: webhooks_setting_\w+ not found in Twilio/);
  });
});

describe("destroy", () => {
  it("deletes the Rule, waits for it, then the Setting, then the key, and clears the secret", async () => {
    const path = createTemporaryEnvironment(BROUGHT_KEY);
    const fake = broughtKeyAccount();
    await runSetup(CREATE, harness(path, fake).dependencies);
    fake.calls.length = 0;
    const run = harness(path, fake);

    expect(await runDestroy({ yes: true }, run.dependencies)).toBe(0);

    expect(webhooksCalls(fake).map((call) => describeCall(call).replace(/\/[^/]+$/, "/{id}"))).toEqual([
      "DELETE webhooks.twilio.com/v1/Webhooks/Rules/{id}",
      "GET webhooks.twilio.com/v1/Webhooks/Operations/{id}",
      "GET webhooks.twilio.com/v1/Webhooks/Operations/{id}",
      "GET webhooks.twilio.com/v1/Webhooks/Operations/{id}",
      "GET webhooks.twilio.com/v1/Webhooks/Operations/{id}",
      "DELETE webhooks.twilio.com/v1/Webhooks/Settings/{id}",
      "DELETE webhooks.twilio.com/v1/Webhooks/SharedKeys/{id}",
    ]);
    expect(fake.sharedKeys.size + fake.webhookSettings.size + fake.webhookRules.size).toBe(0);
    const values = readEnvironmentFile(path);
    for (const key of ["KEY_ID", "SECRET", "SETTING_ID", "RULE_ID", "CREATED_BY_SETUP"]) {
      expect(values.get(`TWILIO_WEBHOOK_SIGNING_${key}`), key).toBe("");
    }
    expectNoSigningSecret(run.output(), fake, path);
  });

  it("never deletes a signing key it didn't create, and says so", async () => {
    const path = createTemporaryEnvironment(BROUGHT_KEY);
    const fake = broughtKeyAccount();
    await runSetup(CREATE, harness(path, fake).dependencies);
    // As if the key had been made in the Console and put in .env by hand.
    updateEnvironmentFile(path, { TWILIO_WEBHOOK_SIGNING_CREATED_BY_SETUP: "setting,rule" });
    const keyId = readEnvironmentFile(path).get("TWILIO_WEBHOOK_SIGNING_KEY_ID") ?? "";
    fake.calls.length = 0;
    const run = harness(path, fake);

    expect(await runDestroy({ yes: true }, run.dependencies)).toBe(0);

    expect(fake.calls.some((call) => call.url.includes("/SharedKeys/"))).toBe(false);
    expect(fake.sharedKeys.has(keyId)).toBe(true);
    const values = readEnvironmentFile(path);
    expect(values.get("TWILIO_WEBHOOK_SIGNING_KEY_ID")).toBe(keyId);
    expect(values.get("TWILIO_WEBHOOK_SIGNING_SECRET")).not.toBe("");
    expect(values.get("TWILIO_WEBHOOK_SIGNING_SETTING_ID")).toBe("");
    expect(signingPartsCreatedBySetup(values).size).toBe(0);
    expect(run.output()).toContain(`The webhook signing key ${keyId} in .env was not created by setup, so destroy leaves it in place.`);
  });

  it("never touches a Rule or Setting it didn't create", async () => {
    const path = createTemporaryEnvironment({
      ...BROUGHT_KEY,
      TWILIO_WEBHOOK_SIGNING_KEY_ID: `webhooks_sharedkey_${"5".repeat(26)}`,
      TWILIO_WEBHOOK_SIGNING_SECRET: "fake-hand-made-signing-secret",
      TWILIO_WEBHOOK_SIGNING_SETTING_ID: `webhooks_setting_${"5".repeat(26)}`,
      TWILIO_WEBHOOK_SIGNING_RULE_ID: `webhooks_rule_${"5".repeat(26)}`,
    });
    const fake = broughtKeyAccount();
    const run = harness(path, fake);
    expect(await runDestroy({ yes: true }, run.dependencies)).toBe(0);
    expect(webhooksCalls(fake)).toEqual([]);
    expect(run.output()).toContain("Nothing to delete.");
    expect(run.output()).toContain("The webhook signing rule webhooks_rule_");
    expect(run.output()).not.toContain("fake-hand-made-signing-secret");
  });

  it("stops with a clear error when Twilio refuses to delete a Setting still in use", async () => {
    const path = createTemporaryEnvironment(BROUGHT_KEY);
    const fake = broughtKeyAccount();
    await runSetup(CREATE, harness(path, fake).dependencies);
    fake.setOverride((call) =>
      call.method === "DELETE" && call.url.includes("/v1/Webhooks/Settings/") ? { status: 409, body: { message: "A Rule still references this Setting", status: 409 } } : undefined,
    );
    const run = harness(path, fake);
    expect(await runDestroy({ yes: true }, run.dependencies)).toBe(1);
    expect(run.output()).toContain("Delete webhook signing setting failed with HTTP 409: A Rule still references this Setting");
    const values = readEnvironmentFile(path);
    expect(values.get("TWILIO_WEBHOOK_SIGNING_RULE_ID")).toBe("");
    expect(values.get("TWILIO_WEBHOOK_SIGNING_SETTING_ID")).not.toBe("");
    expect(values.get("TWILIO_WEBHOOK_SIGNING_CREATED_BY_SETUP")).toBe("key,setting");
  });
});
