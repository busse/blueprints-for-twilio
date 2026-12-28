import { describe, expect, it } from "vitest";

import { createMemoryEnvironmentStore, parseEnvironment } from "../scripts/lib/environment-file";
import { intelligenceWithWebhook, orchestratorWithStatusCallback } from "../scripts/lib/twilio-api";
import { parseSetupArguments, runSetup } from "../scripts/setup-twilio";
import {
  FAKE_API_KEY_SID,
  FAKE_API_SECRET,
  FAKE_AUTH_TOKEN,
  FAKE_SIGNING_KEY_ID,
  FAKE_SIGNING_RULE_ID,
  FAKE_SIGNING_SECRET,
  FAKE_SIGNING_SETTING_ID,
  FILLED_SECTION_ONE,
  collectLines,
  createFakeHttp,
  noWait,
  route,
  signingRoutes,
  successfulSetupRoutes,
  type Route,
} from "./helpers/fake-twilio";

const setUp = (environmentText: string, routes: readonly Route[], processEnvironment: Record<string, string> = {}) => {
  const store = createMemoryEnvironmentStore(environmentText);
  const fake = createFakeHttp(routes);
  const output = collectLines();
  const run = (argumentList: readonly string[]) =>
    runSetup(argumentList, { store, http: fake.http, write: output.write, processEnvironment, pollOptions: noWait });
  return { store, fake, output, run, values: () => parseEnvironment(store.text()) };
};

describe("setup-twilio argument parsing", () => {
  it("defaults to create mode", () => {
    expect(parseSetupArguments([])).toEqual({
      ok: true,
      value: { mode: "create", domain: "", dryRun: false, skipWhenUnconfigured: false, skipSigningKey: false },
    });
  });

  it("reads --update-webhooks with a host name", () => {
    const parsed = parseSetupArguments(["--update-webhooks", "Example-Tunnel.trycloudflare.com", "--dry-run"]);
    expect(parsed).toEqual({
      ok: true,
      value: { mode: "update-webhooks", domain: "example-tunnel.trycloudflare.com", dryRun: true, skipWhenUnconfigured: false, skipSigningKey: false },
    });
  });

  it.each([
    [["--update-webhooks"]],
    [["--update-webhooks", "--dry-run"]],
    [["--update-webhooks", "https://example.test/path"]],
    [["--update-webhooks", "example.test:8080"]],
    [["--unknown"]],
  ])("rejects %j", (argumentList) => {
    expect(parseSetupArguments(argumentList).ok).toBe(false);
  });
});

describe("setup-twilio checks before any request", () => {
  it("fails with a clear message and sends nothing when section 1 is empty", async () => {
    const { run, fake, output } = setUp("TWILIO_ACCOUNT_SID=\nTWILIO_AUTH_TOKEN=\nTWILIO_PHONE_NUMBER=\nPROJECT_NAME=\n", []);
    expect(await run([])).toBe(1);
    expect(fake.requests).toHaveLength(0);
    expect(output.lines.join("\n")).toMatch(/TWILIO_ACCOUNT_SID is empty in \.env/);
    expect(output.lines.join("\n")).toMatch(/No request was sent/);
  });

  it("fails when .env does not exist", async () => {
    const { run, fake, output } = setUp("", []);
    expect(await run([])).toBe(1);
    expect(fake.requests).toHaveLength(0);
    expect(output.lines.join("\n")).toMatch(/make setup-environment/);
  });

  it("refuses to run in CI", async () => {
    const { run, fake, output } = setUp(FILLED_SECTION_ONE, successfulSetupRoutes(), { CI: "true" });
    expect(await run([])).toBe(1);
    expect(fake.requests).toHaveLength(0);
    expect(output.lines.join("\n")).toMatch(/does not run in CI/);
  });

  it("skips quietly for make setup when section 1 is blank or CI is set", async () => {
    expect(await setUp("TWILIO_ACCOUNT_SID=\n", []).run(["--skip-when-unconfigured"])).toBe(0);
    const inContinuousIntegration = setUp(FILLED_SECTION_ONE, successfulSetupRoutes(), { CI: "true" });
    expect(await inContinuousIntegration.run(["--skip-when-unconfigured"])).toBe(0);
    expect(inContinuousIntegration.fake.requests).toHaveLength(0);
  });

  it("sends nothing in a dry run", async () => {
    const { run, fake, output, store } = setUp(FILLED_SECTION_ONE, successfulSetupRoutes());
    expect(await run(["--dry-run"])).toBe(0);
    expect(fake.requests).toHaveLength(0);
    expect(store.text()).toBe(FILLED_SECTION_ONE);
    expect(output.lines.filter((line) => line.includes("would run"))).toHaveLength(7);
  });
});

describe("setup-twilio creates resources", () => {
  it("creates the API key, the signing key, and the other resources in order, and saves every id", async () => {
    const { run, fake, values } = setUp(FILLED_SECTION_ONE, successfulSetupRoutes());
    expect(await run([])).toBe(0);
    expect(fake.requests.map((request) => `${request.method} ${new URL(request.url).hostname}`)).toEqual([
      "POST api.twilio.com",
      "POST webhooks.twilio.com",
      "POST webhooks.twilio.com",
      "POST webhooks.twilio.com",
      "POST memory.twilio.com",
      "GET memory.twilio.com",
      "POST intelligence.twilio.com",
      "POST conversations.twilio.com",
      "GET conversations.twilio.com",
      "GET conversations.twilio.com",
    ]);
    expect(values()).toMatchObject({
      TWILIO_API_KEY: FAKE_API_KEY_SID,
      TWILIO_API_SECRET: FAKE_API_SECRET,
      TWILIO_WEBHOOK_SIGNING_KEY_ID: FAKE_SIGNING_KEY_ID,
      TWILIO_WEBHOOK_SIGNING_SECRET: FAKE_SIGNING_SECRET,
      TWILIO_WEBHOOK_SIGNING_SETTING_ID: FAKE_SIGNING_SETTING_ID,
      TWILIO_WEBHOOK_SIGNING_RULE_ID: FAKE_SIGNING_RULE_ID,
      MEMORY_STORE_ID: "mem_store_fake0001",
      CONVERSATION_INTELLIGENCE_CONFIGURATION_ID: "intelligence_configuration_fake0001",
      TWILIO_CONVERSATION_CONFIGURATION_ID: "conv_configuration_fake0001",
    });
  });

  it("links the orchestrator configuration to the store and the intelligence configuration", async () => {
    const { run, fake } = setUp(FILLED_SECTION_ONE, successfulSetupRoutes());
    await run([]);
    const orchestratorRequest = fake.requests.find(
      (request) => request.method === "POST" && request.url.includes("conversations.twilio.com"),
    );
    expect(orchestratorRequest?.json).toMatchObject({
      memoryStoreId: "mem_store_fake0001",
      intelligenceConfigurationIds: ["intelligence_configuration_fake0001"],
    });
  });

  it("sends the auth token only to create the API key, and the API key on every later request", async () => {
    const { run, fake } = setUp(FILLED_SECTION_ONE, successfulSetupRoutes());
    expect(await run([])).toBe(0);
    const [first, ...rest] = fake.requests;
    expect(first?.url).toMatch(/\/Keys\.json$/);
    expect(first?.credentials.password).toBe(FAKE_AUTH_TOKEN);
    expect(rest.length).toBeGreaterThan(0);
    for (const request of rest) expect(request.credentials, request.url).toEqual({ username: FAKE_API_KEY_SID, password: FAKE_API_SECRET });
  });

  it("creates a Conversation Intelligence configuration with only an end-of-conversation summary", async () => {
    const { run, fake } = setUp(FILLED_SECTION_ONE, successfulSetupRoutes());
    await run([]);
    const intelligence = fake.requests.find((request) => request.method === "POST" && request.url.includes("intelligence.twilio.com"));
    expect((intelligence?.json as { rules: unknown[] }).rules).toEqual([
      {
        displayName: "Post-conversation summary",
        operators: [{ id: "intelligence_operator_01kcv35pnkeysaf6z6cqtbpegn" }],
        triggers: [{ on: "CONVERSATION_END" }],
        actions: [{ type: "WEBHOOK", method: "POST", url: "https://example-tunnel.trycloudflare.com/intelligence-webhook" }],
      },
    ]);
  });

  it("captures calls and text messages to the phone number in the Conversation Orchestrator configuration", async () => {
    const { run, fake } = setUp(FILLED_SECTION_ONE, successfulSetupRoutes());
    await run([]);
    const orchestrator = fake.requests.find((request) => request.method === "POST" && request.url.includes("conversations.twilio.com"));
    expect(orchestrator?.json).toMatchObject({
      statusCallbacks: [{ url: "https://example-tunnel.trycloudflare.com/webhook", method: "POST" }],
      channelSettings: {
        VOICE: { captureRules: [{ from: "*", to: "+15555550100", metadata: { callType: "PSTN" } }] },
        SMS: { captureRules: [{ from: "*", to: "+15555550100" }, { from: "+15555550100", to: "*" }] },
      },
    });
  });

  it("closes a call's conversation when the call ends, and keeps a timeout on text messages", async () => {
    const { run, fake } = setUp(FILLED_SECTION_ONE, successfulSetupRoutes());
    await run([]);
    const orchestrator = fake.requests.find((request) => request.method === "POST" && request.url.includes("conversations.twilio.com"));
    const channels = (orchestrator?.json as { channelSettings: Record<string, Record<string, unknown>> }).channelSettings;
    expect(channels["VOICE"]).toHaveProperty("statusTimeouts", null);
    expect(channels["SMS"]?.["statusTimeouts"]).toEqual({ inactive: 2, closed: 3 });
  });

  it("is idempotent: a second run sends no request", async () => {
    const first = setUp(FILLED_SECTION_ONE, successfulSetupRoutes());
    await first.run([]);
    const second = setUp(first.store.text(), successfulSetupRoutes());
    expect(await second.run([])).toBe(0);
    expect(second.fake.requests).toHaveLength(0);
    expect(second.output.lines.filter((line) => line.includes("already done"))).toHaveLength(7);
  });

  it("is resumable: ids saved before a failure are kept, and the next run creates only the rest", async () => {
    const failingIntelligence = route("POST", /intelligence\.twilio\.com/, { status: 500, body: { code: 20500 } });
    const first = setUp(FILLED_SECTION_ONE, [failingIntelligence, ...successfulSetupRoutes()]);
    expect(await first.run([])).toBe(1);
    expect(first.values()).toMatchObject({ TWILIO_API_KEY: FAKE_API_KEY_SID, MEMORY_STORE_ID: "mem_store_fake0001" });
    expect(first.values()["CONVERSATION_INTELLIGENCE_CONFIGURATION_ID"]).toBe("");
    expect(first.output.lines.join("\n")).toMatch(/HTTP 500, Twilio error code 20500/);

    const second = setUp(first.store.text(), successfulSetupRoutes());
    expect(await second.run([])).toBe(0);
    expect(second.fake.requests.filter((request) => request.method === "POST").map((request) => new URL(request.url).hostname)).toEqual([
      "intelligence.twilio.com",
      "conversations.twilio.com",
    ]);
  });

  it("stops when the memory store operation fails", async () => {
    const failedOperation = route("GET", /Operations\/fake-memory-operation$/, {
      status: 200,
      body: { status: "FAILED", error: { detail: "quota reached" } },
    });
    const { run, output, values } = setUp(FILLED_SECTION_ONE, [failedOperation, ...successfulSetupRoutes()]);
    expect(await run([])).toBe(1);
    expect(output.lines.join("\n")).toMatch(/quota reached/);
    expect(values()["MEMORY_STORE_ID"]).toBe("");
  });

  it("refuses to poll a status URL outside twilio.com", async () => {
    const elsewhere = route("POST", /memory\.twilio\.com/, { status: 202, body: { statusUrl: "https://example.test/steal" } });
    const { run, fake } = setUp(FILLED_SECTION_ONE, [elsewhere, ...successfulSetupRoutes()]);
    expect(await run([])).toBe(1);
    expect(fake.requests.some((request) => request.url.startsWith("https://example.test"))).toBe(false);
  });

  it("never prints the auth token, the API key, or the API secret", async () => {
    const { run, output } = setUp(FILLED_SECTION_ONE, successfulSetupRoutes());
    await run([]);
    await run([]);
    const printed = output.lines.join("\n");
    for (const secret of [FAKE_AUTH_TOKEN, FAKE_API_SECRET, FAKE_API_KEY_SID, FAKE_SIGNING_SECRET]) {
      expect(printed).not.toContain(secret);
    }
  });
});

describe("setup-twilio and the webhook signing key", () => {
  it("creates a SharedKey, a Setting that signs with it using HMAC_SHA256, and a Rule for the host", async () => {
    const { run, fake } = setUp(FILLED_SECTION_ONE, successfulSetupRoutes());
    expect(await run([])).toBe(0);
    const signing = fake.requests.filter((request) => request.url.startsWith("https://webhooks.twilio.com/"));
    expect(signing.map((request) => request.json)).toEqual([
      { friendlyName: "bramblewick-signing-key" },
      {
        friendlyName: "bramblewick-signing",
        auth: { source: "INLINE", value: { scheme: "NONE" } },
        signature: { type: "SHARED_KEY", sharedKeyId: FAKE_SIGNING_KEY_ID, algorithm: "HMAC_SHA256" },
      },
      {
        friendlyName: "bramblewick-signing-rule",
        matchType: "PREFIX_MATCH",
        prefix: "https://example-tunnel.trycloudflare.com/",
        settings: [{ settingId: FAKE_SIGNING_SETTING_ID, percentage: 100 }],
      },
    ]);
  });

  it("reads the Rule id from the finished Operation when the 202 body has no Rule", async () => {
    const { run, fake, values } = setUp(FILLED_SECTION_ONE, [...signingRoutes({ ruleInBody: false }), ...successfulSetupRoutes()]);
    expect(await run([])).toBe(0);
    expect(fake.requests.some((request) => request.url.includes("/v1/Webhooks/Operations/"))).toBe(true);
    expect(values()["TWILIO_WEBHOOK_SIGNING_RULE_ID"]).toBe(FAKE_SIGNING_RULE_ID);
  });

  it("keeps the key and secret when the Setting fails, and a rerun creates only the rest", async () => {
    const failingSetting = route("POST", /\/v1\/Webhooks\/Settings$/, { status: 503, body: { message: "Service unavailable" } });
    const first = setUp(FILLED_SECTION_ONE, [failingSetting, ...successfulSetupRoutes()]);
    expect(await first.run([])).toBe(1);
    expect(first.values()["TWILIO_WEBHOOK_SIGNING_KEY_ID"]).toBe(FAKE_SIGNING_KEY_ID);
    expect(first.values()["TWILIO_WEBHOOK_SIGNING_SETTING_ID"]).toBe("");
    const second = setUp(first.store.text(), successfulSetupRoutes());
    expect(await second.run([])).toBe(0);
    expect(second.fake.requests.some((request) => request.url.endsWith("/v1/Webhooks/SharedKeys"))).toBe(false);
    expect(second.values()["TWILIO_WEBHOOK_SIGNING_RULE_ID"]).toBe(FAKE_SIGNING_RULE_ID);
    expect([...first.output.lines, ...second.output.lines].join("\n")).not.toContain(FAKE_SIGNING_SECRET);
  });

  it("names the three steps in a dry run and sends nothing", async () => {
    const { run, fake, output } = setUp(FILLED_SECTION_ONE, successfulSetupRoutes());
    expect(await run(["--dry-run"])).toBe(0);
    expect(fake.requests).toHaveLength(0);
    const printed = output.lines.join("\n");
    expect(printed).toContain("Create the webhook signing key: would run, name it bramblewick-signing-key");
    expect(printed).toContain("every webhook URL under https://example-tunnel.trycloudflare.com/ is signed with the signing key, using HMAC_SHA256");
  });

  it("leaves the signing key out with --skip-signing-key", async () => {
    const { run, fake, output, values } = setUp(FILLED_SECTION_ONE, successfulSetupRoutes());
    expect(await run(["--skip-signing-key"])).toBe(0);
    expect(fake.requests.some((request) => request.url.includes("webhooks.twilio.com"))).toBe(false);
    expect(values()["TWILIO_WEBHOOK_SIGNING_KEY_ID"]).toBe("");
    expect(output.lines.join("\n")).toContain("Twilio signs webhooks with the auth token");
  });

  it("stops on an HTTP 401 from the Webhooks configuration API and names the call", async () => {
    const refused = route("POST", /\/v1\/Webhooks\/SharedKeys$/, { status: 401, body: { message: "Authenticate", code: 20003 } });
    const { run, output } = setUp(FILLED_SECTION_ONE, [refused, ...successfulSetupRoutes()]);
    expect(await run([])).toBe(1);
    expect(output.lines.join("\n")).toContain("Creating the webhook signing key failed with HTTP 401, Twilio error code 20003.");
  });
});

describe("setup-twilio --update-webhooks", () => {
  const configuredEnvironment = (base: string) =>
    base
      .replace("TWILIO_API_KEY=", `TWILIO_API_KEY=${FAKE_API_KEY_SID}`)
      .replace("TWILIO_API_SECRET=", `TWILIO_API_SECRET=${FAKE_API_SECRET}`)
      .replace("MEMORY_STORE_ID=", "MEMORY_STORE_ID=mem_store_fake0001")
      .replace("CONVERSATION_INTELLIGENCE_CONFIGURATION_ID=", "CONVERSATION_INTELLIGENCE_CONFIGURATION_ID=intelligence_configuration_fake0001")
      .replace("TWILIO_CONVERSATION_CONFIGURATION_ID=", "TWILIO_CONVERSATION_CONFIGURATION_ID=conv_configuration_fake0001");

  const webhookRoutes: Route[] = [
    route("GET", /conversations\.twilio\.com\/v2\/ControlPlane\/Configurations\/conv_configuration_fake0001$/, {
      status: 200,
      // A configuration made before voice conversations closed at the end of the call.
      body: {
        id: "conv_configuration_fake0001",
        version: 3,
        displayName: "bramblewick-orch",
        channelSettings: {
          VOICE: { statusTimeouts: { inactive: 5, closed: 30 }, captureRules: [{ from: "*", to: "+15555550100" }] },
          SMS: { statusTimeouts: { inactive: 2, closed: 3 }, captureRules: [] },
        },
      },
    }),
    route("PUT", /conversations\.twilio\.com/, { status: 200, body: {} }),
    route("GET", /intelligence\.twilio\.com\/v3\/ControlPlane\/Configurations\/intelligence_configuration_fake0001$/, {
      status: 200,
      body: { id: "intelligence_configuration_fake0001", rules: [{ id: "rule1", actions: [{ type: "WEBHOOK", url: "https://old.example.test/intelligence-webhook" }] }] },
    }),
    route("PUT", /intelligence\.twilio\.com/, { status: 200, body: {} }),
    route("GET", /IncomingPhoneNumbers\.json\?PhoneNumber=%2B15555550100$/, {
      status: 200,
      body: { incoming_phone_numbers: [{ sid: `PN${"0".repeat(32)}` }] },
    }),
    route("POST", /IncomingPhoneNumbers\/PN0+\.json$/, { status: 200, body: {} }),
  ];

  it("points every webhook at the domain and saves the domain", async () => {
    const { run, fake, values } = setUp(configuredEnvironment(FILLED_SECTION_ONE), webhookRoutes);
    expect(await run(["--update-webhooks", "example-tunnel.trycloudflare.com"])).toBe(0);
    const orchestratorUpdate = fake.requests.find((request) => request.method === "PUT" && request.url.includes("conversations"));
    expect(orchestratorUpdate?.credentials.username).toBe(FAKE_API_KEY_SID);
    expect(orchestratorUpdate?.json).toEqual({
      displayName: "bramblewick-orch",
      statusCallbacks: [{ url: "https://example-tunnel.trycloudflare.com/webhook", method: "POST" }],
      // The voice timeouts become null, and everything else is kept as read.
      channelSettings: {
        VOICE: { statusTimeouts: null, captureRules: [{ from: "*", to: "+15555550100" }] },
        SMS: { statusTimeouts: { inactive: 2, closed: 3 }, captureRules: [] },
      },
    });
    const phoneUpdate = fake.requests.find((request) => request.method === "POST");
    expect(phoneUpdate?.form).toEqual({ VoiceUrl: "https://example-tunnel.trycloudflare.com/twiml", VoiceMethod: "POST" });
    expect(values()["TWILIO_VOICE_PUBLIC_DOMAIN"]).toBe("example-tunnel.trycloudflare.com");
    // The auth token is never sent when the webhooks move.
    for (const request of fake.requests) expect(request.credentials.password, request.url).toBe(FAKE_API_SECRET);
  });

  it("asks for setup first when the resource ids are missing", async () => {
    const { run, fake, output } = setUp(FILLED_SECTION_ONE, webhookRoutes);
    expect(await run(["--update-webhooks", "example-tunnel.trycloudflare.com"])).toBe(1);
    expect(fake.requests).toHaveLength(0);
    expect(output.lines.join("\n")).toMatch(/Run make setup-twilio first/);
  });

  const withRule = () =>
    configuredEnvironment(FILLED_SECTION_ONE).replace("TWILIO_WEBHOOK_SIGNING_RULE_ID=", `TWILIO_WEBHOOK_SIGNING_RULE_ID=${FAKE_SIGNING_RULE_ID}`);

  /** A run whose sleeps are recorded instead of waited. */
  const setUpRecordingSleeps = (routes: readonly Route[]) => {
    const sleeps: number[] = [];
    const store = createMemoryEnvironmentStore(withRule());
    const fake = createFakeHttp(routes);
    const output = collectLines();
    const run = (argumentList: readonly string[]) =>
      runSetup(argumentList, {
        store,
        http: fake.http,
        write: output.write,
        processEnvironment: {},
        pollOptions: { ...noWait, sleep: async (milliseconds) => void sleeps.push(milliseconds) },
      });
    return { fake, output, run, sleeps };
  };

  it("reads the rule, moves it to the new host first, and waits Twilio's retry-after before checking", async () => {
    const { run, fake, sleeps, output } = setUpRecordingSleeps([...signingRoutes(), ...webhookRoutes]);
    expect(await run(["--update-webhooks", "moved-tunnel.trycloudflare.com"])).toBe(0);
    expect(fake.requests[0]?.method).toBe("GET");
    expect(fake.requests[1]?.method).toBe("PATCH");
    expect(fake.requests[1]?.url).toBe(`https://webhooks.twilio.com/v1/Webhooks/Rules/${FAKE_SIGNING_RULE_ID}`);
    expect(fake.requests[1]?.json).toEqual({ matchType: "PREFIX_MATCH", prefix: "https://moved-tunnel.trycloudflare.com/" });
    expect(fake.requests[2]?.url).toMatch(/\/v1\/Webhooks\/Operations\//);
    expect(sleeps[0]).toBe(60_000);
    expect(output.lines.join("\n")).toContain("Twilio's docs say a change takes 30 to 90 seconds to take effect");
  });

  it("sends no PATCH when the rule already points at the host", async () => {
    const { run, fake, output } = setUpRecordingSleeps([...signingRoutes(), ...webhookRoutes]);
    expect(await run(["--update-webhooks", "example-tunnel.trycloudflare.com"])).toBe(0);
    expect(fake.requests.some((request) => request.method === "PATCH")).toBe(false);
    expect(output.lines.join("\n")).toContain("The webhook signing rule already points at https://example-tunnel.trycloudflare.com/. Skipping.");
  });

  it("warns and still updates the other webhooks when the move is still running after 4 minutes", async () => {
    const { run, fake, sleeps, output } = setUpRecordingSleeps([...signingRoutes({ operationStatus: "RUNNING" }), ...webhookRoutes]);
    expect(await run(["--update-webhooks", "moved-tunnel.trycloudflare.com"])).toBe(0);
    expect(sleeps.reduce((total, sleep) => total + sleep, 0)).toBe(4 * 60 * 1000);
    expect(output.lines.join("\n")).toContain("and is still applying it. The other webhooks don't depend on it, so the update carries on.");
    expect(fake.requests.some((request) => request.method === "POST" && request.url.includes("IncomingPhoneNumbers"))).toBe(true);
  });

  it("stops when the move reports FAILED", async () => {
    const { run, output } = setUpRecordingSleeps([...signingRoutes({ operationStatus: "FAILED" }), ...webhookRoutes]);
    expect(await run(["--update-webhooks", "moved-tunnel.trycloudflare.com"])).toBe(1);
    expect(output.lines.join("\n")).toContain("The webhook signing rule update ended as FAILED.");
  });

  it("leaves the rule alone with --skip-signing-key", async () => {
    const { run, fake } = setUpRecordingSleeps([...signingRoutes(), ...webhookRoutes]);
    expect(await run(["--update-webhooks", "moved-tunnel.trycloudflare.com", "--skip-signing-key"])).toBe(0);
    expect(fake.requests.some((request) => request.url.includes("webhooks.twilio.com"))).toBe(false);
  });

  it("builds update bodies without read-only fields", () => {
    expect(orchestratorWithStatusCallback({ id: "x", createdAt: "t", version: 1, memoryStoreId: "m" }, "host.example.test")).toEqual({
      memoryStoreId: "m",
      statusCallbacks: [{ url: "https://host.example.test/webhook", method: "POST" }],
      channelSettings: { VOICE: { statusTimeouts: null } },
    });
    expect(
      intelligenceWithWebhook(
        { id: "x", accountId: "a", rules: [{ id: "r", context: {}, actions: [{ type: "WEBHOOK", url: "old" }, { type: "OTHER" }] }] },
        "host.example.test",
      ),
    ).toEqual({ rules: [{ actions: [{ type: "WEBHOOK", url: "https://host.example.test/intelligence-webhook" }, { type: "OTHER" }] }] });
  });
});
