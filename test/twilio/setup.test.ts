import { readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";

import type { RunDependencies } from "../../scripts/twilio/cli";
import { readEnvironmentFile } from "../../scripts/twilio/env-file";
import { runSetup, type SetupOptions } from "../../scripts/twilio/setup";
import {
  FAKE_AUTH_TOKEN,
  FAKE_PHONE_NUMBERS,
  FAKE_PUBLIC_DOMAIN,
  FIRMS,
  createFakeTwilio,
  createTemporaryEnvironment,
  describeCall,
  isCreateCall,
  type FakeTwilio,
} from "./fake-twilio";

const CREATE: SetupOptions = { dryRun: false, firm: null, updateWebhooksDomain: null };

const harness = (environmentPath: string, fake: FakeTwilio = createFakeTwilio()) => {
  const lines: string[] = [];
  const dependencies: RunDependencies = {
    http: fake.http,
    wait: fake.wait,
    write: (line) => lines.push(line),
    environmentPath,
    firms: FIRMS,
  };
  return { fake, lines, dependencies, output: () => lines.join("\n") };
};

const createSteps = (fake: FakeTwilio): string[] =>
  fake.calls.filter(isCreateCall).map(describeCall);

describe("a clean setup run", () => {
  it("creates the shared resources, then a store and a configuration per firm, in order", async () => {
    const path = createTemporaryEnvironment();
    const run = harness(path);

    expect(await runSetup(CREATE, run.dependencies)).toBe(0);

    expect(createSteps(run.fake)).toEqual([
      `POST api.twilio.com/2010-04-01/Accounts/AC${"0".repeat(32)}/Keys.json`,
      "POST webhooks.twilio.com/v1/Webhooks/SharedKeys",
      "POST webhooks.twilio.com/v1/Webhooks/Settings",
      "POST webhooks.twilio.com/v1/Webhooks/Rules",
      "POST intelligence.twilio.com/v3/ControlPlane/Configurations",
      ...FIRMS.flatMap(() => [
        "POST memory.twilio.com/v1/ControlPlane/Stores",
        "POST conversations.twilio.com/v2/ControlPlane/Configurations",
      ]),
    ]);

    const values = readEnvironmentFile(path);
    expect(values.get("TWILIO_WEBHOOK_SIGNING_KEY_ID")).toMatch(/^webhooks_sharedkey_[0-9]{26}$/);
    expect(values.get("TWILIO_WEBHOOK_SIGNING_SECRET")).toMatch(/^fake-shared-signing-secret-/);
    expect(values.get("TWILIO_WEBHOOK_SIGNING_SETTING_ID")).toMatch(/^webhooks_setting_/);
    expect(values.get("TWILIO_WEBHOOK_SIGNING_RULE_ID")).toMatch(/^webhooks_rule_/);
    expect(values.get("TWILIO_WEBHOOK_SIGNING_CREATED_BY_SETUP")).toBe("key,setting,rule");
    expect(values.get("TWILIO_API_KEY")).toMatch(/^SK/);
    expect(values.get("TWILIO_API_SECRET")).toMatch(/^FAKEsecret/);
    expect(values.get("TWILIO_INTELLIGENCE_CONFIGURATION_ID")).toMatch(/^intelligence_configuration_fake/);
    for (const suffix of ["HARBOR_RIDGE", "BLUE_HERON", "QUILLFEN_MUTUAL", "CORROWIND"]) {
      expect(values.get(`TWILIO_MEMORY_STORE_ID_${suffix}`)).toMatch(/^mem_store_fake/);
      expect(values.get(`TWILIO_CONVERSATION_CONFIGURATION_ID_${suffix}`)).toMatch(/^conv_configuration_fake/);
    }
    expect(run.fake.memoryStores.size).toBe(4);
    expect(run.fake.conversationConfigurations.size).toBe(4);
  });

  it("links each firm's configuration to that firm's store and number only", async () => {
    const path = createTemporaryEnvironment();
    const run = harness(path);
    await runSetup(CREATE, run.dependencies);
    const values = readEnvironmentFile(path);

    for (const [slug, suffix] of [
      ["harbor-ridge", "HARBOR_RIDGE"],
      ["corrowind", "CORROWIND"],
    ] as const) {
      const configuration = run.fake.conversationConfigurations.get(
        values.get(`TWILIO_CONVERSATION_CONFIGURATION_ID_${suffix}`) ?? "",
      );
      expect(configuration?.memoryStoreId).toBe(values.get(`TWILIO_MEMORY_STORE_ID_${suffix}`));
      expect(configuration?.intelligenceConfigurationIds).toEqual([
        values.get("TWILIO_INTELLIGENCE_CONFIGURATION_ID"),
      ]);
      expect(JSON.stringify(configuration?.channelSettings)).toContain(FAKE_PHONE_NUMBERS[slug]);
      expect(configuration?.displayName).toBe(`demo-${slug}-orch`);
      // A call's conversation closes when the call ends.
      expect((configuration?.channelSettings as Record<string, unknown>).VOICE).toHaveProperty("statusTimeouts", null);
    }
  });

  it("names resources from the project name and firm slug only", async () => {
    const path = createTemporaryEnvironment({ PROJECT_NAME: "sample" });
    const run = harness(path);
    await runSetup(CREATE, run.dependencies);
    const names = [
      ...Array.from(run.fake.apiKeys.values(), (key) => key.friendlyName),
      ...Array.from(run.fake.intelligenceConfigurations.values(), (body) => body.displayName),
      ...Array.from(run.fake.memoryStores.values(), (body) => body.displayName),
      ...Array.from(run.fake.conversationConfigurations.values(), (body) => body.displayName),
    ];
    expect(names).toHaveLength(10);
    for (const name of names) {
      expect(name).toMatch(
        /^sample-(api-key|intelligence|(harbor-ridge|blue-heron|quillfen-mutual|corrowind)-(memory|orch))$/,
      );
    }
  });

  it("prints numbered progress and leaves .env at mode 600", async () => {
    const path = createTemporaryEnvironment();
    const run = harness(path);
    await runSetup(CREATE, run.dependencies);
    expect(run.output()).toContain("[1/13] Creating the API key demo-api-key");
    expect(run.output()).toContain("[2/13] Creating the webhook signing key demo-signing-key");
    expect(run.output()).toContain("[6/13] Creating the Conversation Memory store demo-harbor-ridge-memory");
    expect(run.output()).toContain("[13/13] Creating the Conversation Configuration demo-corrowind-orch");
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });
});

describe("rerunning setup", () => {
  it("makes zero create calls when .env records every id", async () => {
    const path = createTemporaryEnvironment();
    const fake = createFakeTwilio();
    await runSetup(CREATE, harness(path, fake).dependencies);
    const before = readFileSync(path, "utf8");

    const second = harness(path, fake);
    fake.calls.length = 0;
    expect(await runSetup(CREATE, second.dependencies)).toBe(0);

    expect(fake.calls).toEqual([]);
    expect(readFileSync(path, "utf8")).toBe(before);
    expect(second.output()).toContain("already recorded");
  });

  it("resumes after an interruption at the third firm without recreating anything", async () => {
    const path = createTemporaryEnvironment();
    const fake = createFakeTwilio();
    let storesCreated = 0;
    fake.setOverride((call) => {
      if (call.method === "POST" && call.url.endsWith("/v1/ControlPlane/Stores")) {
        storesCreated += 1;
        if (storesCreated === 3) return { status: 503, body: { message: "Service unavailable" } };
      }
      return undefined;
    });
    const first = harness(path, fake);
    expect(await runSetup(CREATE, first.dependencies)).toBe(1);
    expect(first.output()).toContain("Create Conversation Memory store failed with HTTP 503: Service unavailable");

    const afterFailure = readEnvironmentFile(path);
    expect(afterFailure.get("TWILIO_CONVERSATION_CONFIGURATION_ID_BLUE_HERON")).not.toBe("");
    expect(afterFailure.get("TWILIO_MEMORY_STORE_ID_QUILLFEN_MUTUAL")).toBe("");

    fake.setOverride(() => undefined);
    fake.calls.length = 0;
    expect(await runSetup(CREATE, harness(path, fake).dependencies)).toBe(0);
    expect(createSteps(fake)).toEqual([
      "POST memory.twilio.com/v1/ControlPlane/Stores",
      "POST conversations.twilio.com/v2/ControlPlane/Configurations",
      "POST memory.twilio.com/v1/ControlPlane/Stores",
      "POST conversations.twilio.com/v2/ControlPlane/Configurations",
    ]);
    expect(fake.apiKeys.size).toBe(1);
    expect(fake.intelligenceConfigurations.size).toBe(1);
    expect(fake.memoryStores.size).toBe(4);
  });
});

describe("a failed asynchronous operation", () => {
  it("stops with an error naming the call and leaves .env consistent", async () => {
    const path = createTemporaryEnvironment();
    const fake = createFakeTwilio();
    fake.setOverride((call) =>
      call.method === "GET" && call.url.includes("/ControlPlane/Operations/")
        ? { status: 200, body: { status: "FAILED", error: { detail: "Store quota reached" } } }
        : undefined,
    );
    const run = harness(path, fake);

    expect(await runSetup(CREATE, run.dependencies)).toBe(1);

    expect(run.output()).toContain(
      "Create Conversation Memory store demo-harbor-ridge-memory failed: the operation failed (Store quota reached)",
    );
    expect(run.output()).toContain("run make setup-twilio again");
    const values = readEnvironmentFile(path);
    expect(values.get("TWILIO_API_KEY")).not.toBe("");
    expect(values.get("TWILIO_INTELLIGENCE_CONFIGURATION_ID")).not.toBe("");
    expect(values.get("TWILIO_MEMORY_STORE_ID_HARBOR_RIDGE")).toBe("");
    expect(values.get("TWILIO_CONVERSATION_CONFIGURATION_ID_HARBOR_RIDGE")).toBe("");
    expect(fake.calls.some((call) => call.url.endsWith("/v2/ControlPlane/Configurations"))).toBe(false);
  });

  it("gives up after the configured number of checks", async () => {
    const path = createTemporaryEnvironment();
    const fake = createFakeTwilio();
    fake.pollsBeforeCompletion = 1000;
    const run = harness(path, fake);
    const waits: number[] = [];
    const exitCode = await runSetup({ ...CREATE, skipSigningKey: true }, {
      ...run.dependencies,
      wait: async (milliseconds) => {
        waits.push(milliseconds);
      },
      pollMaxAttempts: 3,
      pollIntervalMilliseconds: 2000,
    });
    expect(exitCode).toBe(1);
    expect(run.output()).toContain("the operation did not finish after 3 checks (about 6 seconds)");
    expect(waits).toEqual([2000, 2000]);
  });

  it("stops when a completed Conversation Configuration can't be found by name", async () => {
    const path = createTemporaryEnvironment();
    const fake = createFakeTwilio();
    fake.setOverride((call) =>
      call.method === "GET" && call.url.endsWith("/v2/ControlPlane/Configurations")
        ? { status: 200, body: { configurations: [] } }
        : undefined,
    );
    const run = harness(path, fake);
    expect(await runSetup(CREATE, run.dependencies)).toBe(1);
    expect(run.output()).toContain(
      "Create Conversation Configuration demo-harbor-ridge-orch failed: the operation finished without an id",
    );
    expect(readEnvironmentFile(path).get("TWILIO_CONVERSATION_CONFIGURATION_ID_HARBOR_RIDGE")).toBe("");
  });
});

describe("dry run", () => {
  it("prints the plan and makes zero calls", async () => {
    const path = createTemporaryEnvironment();
    const run = harness(path);
    const before = readFileSync(path, "utf8");

    expect(await runSetup({ ...CREATE, dryRun: true }, run.dependencies)).toBe(0);

    expect(run.fake.calls).toEqual([]);
    expect(readFileSync(path, "utf8")).toBe(before);
    expect(run.output()).toContain("[1/13] API key demo-api-key: create with the auth token, then write TWILIO_API_KEY");
    expect(run.output()).toContain("[2/13] Webhook signing key demo-signing-key: create with the API key, then write TWILIO_WEBHOOK_SIGNING_KEY_ID");
    expect(run.output()).toContain("[3/13] Webhook signing setting demo-signing: create with the API key, then write TWILIO_WEBHOOK_SIGNING_SETTING_ID");
    expect(run.output()).toContain("[4/13] Webhook signing rule demo-signing-rule: create with the API key, then write TWILIO_WEBHOOK_SIGNING_RULE_ID");
    expect(run.output()).toContain(`every webhook URL that starts with https://${FAKE_PUBLIC_DOMAIN}/ is signed with the signing key, using HMAC_SHA256`);
    expect(run.output()).toContain("13 of 13 resources would be created.");
    expect(run.output()).toContain("Conversation Configurations: voice conversations close when the call ends (VOICE statusTimeouts null)");
  });

  it("makes zero calls for a webhook update either", async () => {
    const path = createTemporaryEnvironment();
    const fake = createFakeTwilio();
    await runSetup(CREATE, harness(path, fake).dependencies);
    fake.calls.length = 0;
    const run = harness(path, fake);
    expect(
      await runSetup({ ...CREATE, dryRun: true, updateWebhooksDomain: FAKE_PUBLIC_DOMAIN }, run.dependencies),
    ).toBe(0);
    expect(fake.calls).toEqual([]);
    // The plan names each number's call status callback next to its voice webhook.
    expect(run.output()).toContain(`call status callback https://${FAKE_PUBLIC_DOMAIN}/twilio/call-events/status (API key)`);
    expect(run.output()).toContain(
      `Conversation Configuration for harbor-ridge: status callback https://${FAKE_PUBLIC_DOMAIN}/webhook, voice conversations close when the call ends (VOICE statusTimeouts null), and the name demo-harbor-ridge-orch with setup's description (API key)`,
    );
  });
});

describe("pre-flight checks", () => {
  it("fails with zero calls when .env is missing", async () => {
    const run = harness(join(tmpdir(), "no-such-directory-for-twilio-tests", ".env"));
    expect(await runSetup(CREATE, run.dependencies)).toBe(1);
    expect(run.fake.calls).toEqual([]);
    expect(run.output()).toContain("No .env file at");
  });

  it("reports every missing value at once with zero calls", async () => {
    const path = createTemporaryEnvironment({
      TWILIO_ACCOUNT_SID: "",
      TWILIO_AUTH_TOKEN: "",
      PROJECT_NAME: "Not Valid",
      TWILIO_PHONE_NUMBER_BLUE_HERON: "",
      TWILIO_PHONE_NUMBER_CORROWIND: "5555550104",
    });
    const run = harness(path);
    expect(await runSetup(CREATE, run.dependencies)).toBe(1);
    expect(run.fake.calls).toEqual([]);
    expect(run.output()).toContain("Fix these 4 problems");
    expect(run.output()).toContain("TWILIO_ACCOUNT_SID is empty");
    expect(run.output()).toContain("No credential is set");
    expect(run.output()).toContain("PROJECT_NAME should be 1 to 9 lowercase letters");
    expect(run.output()).toContain("TWILIO_PHONE_NUMBER_CORROWIND should be in E.164 format");
    expect(run.output()).not.toContain("TWILIO_PHONE_NUMBER_BLUE_HERON");
  });

  it("refuses before any call when the firms would exceed 15 memory stores", async () => {
    const sixteenFirms = Array.from({ length: 16 }, (_, index) => `firm-${index + 1}`);
    const phoneNumbers = Object.fromEntries(
      sixteenFirms.map((slug, index) => [
        `TWILIO_PHONE_NUMBER_${slug.toUpperCase().replace(/-/g, "_")}`,
        `+1555555${String(100 + index).padStart(4, "0")}`,
      ]),
    );
    const path = createTemporaryEnvironment(phoneNumbers);
    const { appendFileSync } = await import("node:fs");
    appendFileSync(
      path,
      Object.entries(phoneNumbers)
        .map(([key, value]) => `${key}=${value}`)
        .join("\n") + "\n",
    );
    const run = harness(path);
    expect(await runSetup(CREATE, { ...run.dependencies, firms: sixteenFirms })).toBe(1);
    expect(run.fake.calls).toEqual([]);
    expect(run.output()).toContain("16 Conversation Memory stores");
    expect(run.output()).toContain("Twilio allows 15 per account");
  });

  it("allows exactly 15 stores", async () => {
    const fifteenFirms = Array.from({ length: 15 }, (_, index) => `firm-${index + 1}`);
    const lines = fifteenFirms.map(
      (slug, index) =>
        `TWILIO_PHONE_NUMBER_${slug.toUpperCase().replace(/-/g, "_")}=+1555555${String(100 + index).padStart(4, "0")}`,
    );
    const path = createTemporaryEnvironment();
    const { appendFileSync } = await import("node:fs");
    appendFileSync(path, lines.join("\n") + "\n");
    const run = harness(path);
    expect(await runSetup({ ...CREATE, dryRun: true }, { ...run.dependencies, firms: fifteenFirms })).toBe(0);
  });

  it("rejects an unknown firm", async () => {
    const run = harness(createTemporaryEnvironment());
    expect(await runSetup({ ...CREATE, firm: "no-such-firm" }, run.dependencies)).toBe(1);
    expect(run.fake.calls).toEqual([]);
    expect(run.output()).toContain('Unknown firm "no-such-firm"');
  });
});

describe("firms without a phone number", () => {
  const ONE_NUMBER = {
    TWILIO_PHONE_NUMBER_BLUE_HERON: "",
    TWILIO_PHONE_NUMBER_QUILLFEN_MUTUAL: "",
    TWILIO_PHONE_NUMBER_CORROWIND: "",
  };
  const capturedNumbers = (configuration: Record<string, unknown> | undefined): string[] =>
    JSON.stringify(configuration?.channelSettings ?? {}).match(/\+1555555\d{4}/g) ?? [];

  it("still get a store and a configuration, with no capture rules", async () => {
    const path = createTemporaryEnvironment(ONE_NUMBER);
    const run = harness(path);
    expect(await runSetup(CREATE, run.dependencies)).toBe(0);
    expect(run.fake.memoryStores.size).toBe(4);
    expect(run.fake.conversationConfigurations.size).toBe(4);

    const values = readEnvironmentFile(path);
    const configurationFor = (suffix: string) =>
      run.fake.conversationConfigurations.get(values.get(`TWILIO_CONVERSATION_CONFIGURATION_ID_${suffix}`) ?? "");
    expect(capturedNumbers(configurationFor("HARBOR_RIDGE"))).toContain("+15555550101");
    for (const suffix of ["BLUE_HERON", "QUILLFEN_MUTUAL", "CORROWIND"]) {
      const configuration = configurationFor(suffix);
      expect(capturedNumbers(configuration), suffix).toEqual([]);
      const channels = configuration?.channelSettings as Record<string, { captureRules: unknown[] }>;
      expect(channels.VOICE?.captureRules).toEqual([]);
      expect(channels.SMS?.captureRules).toEqual([]);
    }
  });

  it("are named in a warning on a real run and on a dry run", async () => {
    const realRun = harness(createTemporaryEnvironment(ONE_NUMBER));
    await runSetup(CREATE, realRun.dependencies);
    const dryRun = harness(createTemporaryEnvironment(ONE_NUMBER));
    await runSetup({ ...CREATE, dryRun: true }, dryRun.dependencies);
    for (const run of [realRun, dryRun]) {
      expect(run.output()).toContain(
        "[warning] 3 of 4 firms have no phone number: blue-heron, quillfen-mutual, corrowind.",
      );
    }
    expect(realRun.output()).toContain("blue-heron has no phone number, so this configuration has no capture rules yet.");
  });

  it("get only a status callback on update-webhooks, and the one number is bound", async () => {
    const path = createTemporaryEnvironment(ONE_NUMBER);
    const fake = createFakeTwilio();
    await runSetup(CREATE, harness(path, fake).dependencies);
    fake.calls.length = 0;
    const run = harness(path, fake);

    expect(await runSetup({ ...CREATE, updateWebhooksDomain: FAKE_PUBLIC_DOMAIN }, run.dependencies)).toBe(0);

    const lookups = fake.calls.filter((call) => call.url.includes("IncomingPhoneNumbers.json"));
    expect(lookups.map((call) => new URL(call.url).searchParams.get("PhoneNumber"))).toEqual(["+15555550101"]);
    const updatedNumbers = fake.phoneNumbers.filter((number) => number.voice_url.startsWith(`https://${FAKE_PUBLIC_DOMAIN}/`));
    expect(updatedNumbers.map((number) => number.phone_number)).toEqual(["+15555550101"]);

    const values = readEnvironmentFile(path);
    const corrowind = fake.conversationConfigurations.get(
      values.get("TWILIO_CONVERSATION_CONFIGURATION_ID_CORROWIND") ?? "",
    );
    expect(corrowind?.statusCallbacks).toEqual([{ url: `https://${FAKE_PUBLIC_DOMAIN}/webhook`, method: "POST" }]);
    expect(capturedNumbers(corrowind)).toEqual([]);
    expect(run.output()).toContain("[1/7] Pointing webhook signing rule");
    expect(run.output()).toContain("corrowind has no phone number. Its capture rules and voice webhook are left as they are.");
  });

  it("are bound by update-webhooks once a number is added", async () => {
    const path = createTemporaryEnvironment(ONE_NUMBER);
    const fake = createFakeTwilio();
    await runSetup(CREATE, harness(path, fake).dependencies);
    const { updateEnvironmentFile } = await import("../../scripts/twilio/env-file");
    updateEnvironmentFile(path, { TWILIO_PHONE_NUMBER_CORROWIND: "+15555550104" });

    expect(
      await runSetup({ ...CREATE, updateWebhooksDomain: FAKE_PUBLIC_DOMAIN }, harness(path, fake).dependencies),
    ).toBe(0);

    const corrowind = fake.conversationConfigurations.get(
      readEnvironmentFile(path).get("TWILIO_CONVERSATION_CONFIGURATION_ID_CORROWIND") ?? "",
    );
    expect(new Set(capturedNumbers(corrowind))).toEqual(new Set(["+15555550104"]));
    const channels = corrowind?.channelSettings as Record<string, { captureRules: unknown[] }>;
    expect(channels.VOICE?.captureRules).toHaveLength(1);
    expect(channels.SMS?.captureRules).toHaveLength(2);
    expect(channels.RCS?.captureRules).toHaveLength(2);
  });
});

describe("--firm", () => {
  it("creates the shared resources and that one firm's resources only", async () => {
    const path = createTemporaryEnvironment({ TWILIO_PHONE_NUMBER_BLUE_HERON: "" });
    const run = harness(path);
    expect(await runSetup({ ...CREATE, firm: "corrowind" }, run.dependencies)).toBe(0);
    expect(run.fake.memoryStores.size).toBe(1);
    const values = readEnvironmentFile(path);
    expect(values.get("TWILIO_MEMORY_STORE_ID_CORROWIND")).not.toBe("");
    expect(values.get("TWILIO_MEMORY_STORE_ID_HARBOR_RIDGE")).toBe("");
  });
});

describe("secrets in output", () => {
  it("never prints the auth token, the API key secret, or an Authorization header", async () => {
    const path = createTemporaryEnvironment();
    const fake = createFakeTwilio();
    const run = harness(path, fake);
    await runSetup(CREATE, run.dependencies);
    await runSetup({ ...CREATE, updateWebhooksDomain: FAKE_PUBLIC_DOMAIN }, run.dependencies);
    fake.setOverride(() => ({ status: 401, body: { message: `bad token ${FAKE_AUTH_TOKEN}` } }));
    await runSetup({ ...CREATE, updateWebhooksDomain: FAKE_PUBLIC_DOMAIN }, run.dependencies);

    const secret = readEnvironmentFile(path).get("TWILIO_API_SECRET") ?? "";
    const authorizationValues = fake.calls.map((call) => call.headers.Authorization ?? "");
    expect(secret.length).toBeGreaterThan(0);
    expect(run.lines.length).toBeGreaterThan(20);

    const printed = run.output();
    expect(printed).not.toContain(FAKE_AUTH_TOKEN);
    expect(printed).not.toContain(secret);
    expect(printed).not.toMatch(/Basic\s+[A-Za-z0-9+/=]{8,}/);
    for (const value of authorizationValues) expect(printed).not.toContain(value.slice(6));
    expect(printed).toContain("HTTP 401");
    expect(printed).toContain("Created API key demo-api-key.");
    expect(printed).not.toMatch(/SK[0-9]{32}/);
  });
});

describe("credentials only go to twilio.com", () => {
  it("refuses an operation status URL on another host", async () => {
    const path = createTemporaryEnvironment();
    const fake = createFakeTwilio();
    fake.setOverride((call) =>
      call.method === "POST" && call.url.endsWith("/v1/ControlPlane/Stores")
        ? { status: 202, body: { statusUrl: "https://collector.example.net/steal" } }
        : undefined,
    );
    const run = harness(path, fake);
    expect(await runSetup(CREATE, run.dependencies)).toBe(1);
    expect(fake.calls.some((call) => call.url.includes("example.net"))).toBe(false);
    expect(run.output()).toContain("refused to send credentials to a host outside twilio.com");
  });
});

describe("update-webhooks", () => {
  const setUpFully = async () => {
    const path = createTemporaryEnvironment();
    const fake = createFakeTwilio();
    await runSetup(CREATE, harness(path, fake).dependencies);
    return { path, fake };
  };

  it("does get, merge, and put for each configuration and keeps unrelated settings", async () => {
    const { path, fake } = await setUpFully();
    const values = readEnvironmentFile(path);
    const configurationId = values.get("TWILIO_CONVERSATION_CONFIGURATION_ID_HARBOR_RIDGE") ?? "";
    const stored = fake.conversationConfigurations.get(configurationId) ?? {};
    fake.conversationConfigurations.set(configurationId, {
      ...stored,
      customSetting: { keep: true },
      channelSettings: {
        ...(stored.channelSettings as Record<string, unknown>),
        WHATSAPP: { captureRules: [{ from: "*", to: "whatsapp:+15555550199" }] },
      },
    });
    fake.calls.length = 0;
    const run = harness(path, fake);

    expect(await runSetup({ ...CREATE, updateWebhooksDomain: FAKE_PUBLIC_DOMAIN }, run.dependencies)).toBe(0);

    const configurationCalls = fake.calls
      .filter((call) => call.url.endsWith(configurationId))
      .map((call) => call.method);
    expect(configurationCalls).toEqual(["GET", "PUT"]);

    const put = fake.calls.find((call) => call.method === "PUT" && call.url.endsWith(configurationId));
    const body = JSON.parse(put?.body ?? "{}") as Record<string, unknown>;
    expect(body.statusCallbacks).toEqual([{ url: `https://${FAKE_PUBLIC_DOMAIN}/webhook`, method: "POST" }]);
    expect(body.customSetting).toEqual({ keep: true });
    expect(body.memoryStoreId).toBe(values.get("TWILIO_MEMORY_STORE_ID_HARBOR_RIDGE"));
    expect(JSON.stringify(body.channelSettings)).toContain("whatsapp:+15555550199");
    for (const readOnly of ["id", "createdAt", "updatedAt", "version", "conversationsV1Bridge"]) {
      expect(body).not.toHaveProperty(readOnly);
    }
    const smsRules = (body.channelSettings as { SMS: { captureRules: unknown[] } }).SMS.captureRules;
    expect(smsRules).toHaveLength(2);

    expect(fake.phoneNumbers.every((number) => number.voice_url === `https://${FAKE_PUBLIC_DOMAIN}/twiml`)).toBe(true);
    expect(
      fake.phoneNumbers.every(
        (number) => number.status_callback === `https://${FAKE_PUBLIC_DOMAIN}/twilio/call-events/status` && number.status_callback_method === "POST",
      ),
    ).toBe(true);
    expect(readEnvironmentFile(path).get("TWILIO_VOICE_PUBLIC_DOMAIN")).toBe(FAKE_PUBLIC_DOMAIN);
    expect(fake.calls.filter(isCreateCall)).toEqual([]);
    expect(fake.calls.some((call) => call.method === "DELETE")).toBe(false);
  });

  it("brings a configuration with the callback window to voice conversations that close when the call ends, and a rerun changes nothing more", async () => {
    const { path, fake } = await setUpFully();
    const values = readEnvironmentFile(path);
    const configurationId = values.get("TWILIO_CONVERSATION_CONFIGURATION_ID_HARBOR_RIDGE") ?? "";
    const stored = fake.conversationConfigurations.get(configurationId) ?? {};
    const storedChannels = stored.channelSettings as Record<string, Record<string, unknown>>;
    // The setting setup used to create.
    fake.conversationConfigurations.set(configurationId, {
      ...stored,
      channelSettings: { ...storedChannels, VOICE: { ...storedChannels.VOICE, statusTimeouts: { inactive: 5, closed: 30 } } },
    });
    fake.calls.length = 0;
    const run = harness(path, fake);

    expect(await runSetup({ ...CREATE, updateWebhooksDomain: FAKE_PUBLIC_DOMAIN }, run.dependencies)).toBe(0);

    const put = fake.calls.find((call) => call.method === "PUT" && call.url.endsWith(configurationId));
    const body = JSON.parse(put?.body ?? "{}") as { channelSettings: Record<string, Record<string, unknown>> };
    expect(body.channelSettings.VOICE).toHaveProperty("statusTimeouts", null);
    expect(body.channelSettings.VOICE?.captureRules).toEqual(storedChannels.VOICE?.captureRules);
    expect(body.channelSettings.SMS?.statusTimeouts).toEqual({ inactive: 2, closed: 3 });
    expect(run.output()).toContain(
      "harbor-ridge: voice conversations go inactive 5 minutes and close 30 minutes after the last communication until now. " +
        "From this update, voice conversations close when the call ends (VOICE statusTimeouts null). A conversation already open keeps the setting it started with.",
    );
    // The other firms were created with null already.
    expect(run.output()).toContain("blue-heron: voice conversations already close when the call ends. Kept.");

    const again = harness(path, fake);
    const before = JSON.stringify(fake.conversationConfigurations.get(configurationId));
    expect(await runSetup({ ...CREATE, updateWebhooksDomain: FAKE_PUBLIC_DOMAIN }, again.dependencies)).toBe(0);
    expect(JSON.stringify(fake.conversationConfigurations.get(configurationId))).toBe(before);
    expect(again.output()).toContain("harbor-ridge: voice conversations already close when the call ends. Kept.");
    expect(fake.calls.filter(isCreateCall)).toEqual([]);
  });

  it("points the shared intelligence webhooks at the new host", async () => {
    const { path, fake } = await setUpFully();
    await runSetup({ ...CREATE, updateWebhooksDomain: FAKE_PUBLIC_DOMAIN }, harness(path, fake).dependencies);
    const [configuration] = Array.from(fake.intelligenceConfigurations.values());
    expect(JSON.stringify(configuration)).toContain(`https://${FAKE_PUBLIC_DOMAIN}/intelligence-webhook`);
    expect(JSON.stringify(configuration)).not.toContain("placeholder.example.com");
    expect(configuration).not.toHaveProperty("accountId");
  });

  it("uses the API key for every configuration and phone number call", async () => {
    const { path, fake } = await setUpFully();
    fake.calls.length = 0;
    await runSetup({ ...CREATE, updateWebhooksDomain: FAKE_PUBLIC_DOMAIN }, harness(path, fake).dependencies);
    const apiKeySid = readEnvironmentFile(path).get("TWILIO_API_KEY") ?? "";
    const userOf = (header: string | undefined) =>
      Buffer.from((header ?? "").replace("Basic ", ""), "base64").toString().split(":")[0];
    expect(fake.calls.some((call) => call.url.includes("IncomingPhoneNumbers"))).toBe(true);
    for (const call of fake.calls) {
      expect(userOf(call.headers.Authorization), describeCall(call)).toBe(apiKeySid);
    }
  });

  it("stops when a number isn't in the account and never buys one", async () => {
    const { path, fake } = await setUpFully();
    fake.phoneNumbers.splice(0, fake.phoneNumbers.length);
    fake.calls.length = 0;
    const run = harness(path, fake);
    expect(await runSetup({ ...CREATE, updateWebhooksDomain: FAKE_PUBLIC_DOMAIN }, run.dependencies)).toBe(1);
    expect(run.output()).toContain("is not a number in this account");
    expect(fake.calls.every((call) => !call.url.includes("AvailablePhoneNumbers"))).toBe(true);
    expect(fake.calls.filter((call) => call.method === "POST")).toEqual([]);
  });

  it("rejects a domain with a scheme or a path", async () => {
    const { path, fake } = await setUpFully();
    fake.calls.length = 0;
    const run = harness(path, fake);
    expect(
      await runSetup({ ...CREATE, updateWebhooksDomain: "https://app.example.com/x" }, run.dependencies),
    ).toBe(1);
    expect(fake.calls).toEqual([]);
    expect(run.output()).toContain("host name only");
  });

  it("requires the ids setup writes", async () => {
    const run = harness(createTemporaryEnvironment());
    expect(await runSetup({ ...CREATE, updateWebhooksDomain: FAKE_PUBLIC_DOMAIN }, run.dependencies)).toBe(1);
    expect(run.fake.calls).toEqual([]);
    expect(run.output()).toContain("TWILIO_API_KEY is empty. Run make setup-twilio first,");
    expect(run.output()).toContain("TWILIO_CONVERSATION_CONFIGURATION_ID_CORROWIND is empty");
  });
});

describe("temporary files", () => {
  it("leaves no temporary file next to .env", async () => {
    const path = createTemporaryEnvironment();
    await runSetup(CREATE, harness(path).dependencies);
    const { readdirSync } = await import("node:fs");
    const directory = path.slice(0, -"/.env".length);
    expect(readdirSync(directory)).toEqual([".env"]);
    rmSync(directory, { recursive: true });
  });
});
