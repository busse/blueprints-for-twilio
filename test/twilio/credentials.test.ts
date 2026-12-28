// Which credential each request carries. These tests read the
// Authorization header of every request the fake records.

import { describe, expect, it } from "vitest";

import type { RunDependencies } from "../../scripts/twilio/cli";
import { runDestroy } from "../../scripts/twilio/destroy";
import { readEnvironmentFile, updateEnvironmentFile } from "../../scripts/twilio/env-file";
import { runSetup, type SetupOptions } from "../../scripts/twilio/setup";
import { runStatus } from "../../scripts/twilio/status";
import {
  BROUGHT_API_KEY_SECRET,
  BROUGHT_API_KEY_SID,
  FAKE_AUTH_TOKEN,
  FAKE_PUBLIC_DOMAIN,
  FIRMS,
  type FakeTwilio,
  type RecordedCall,
  carriesAuthToken,
  createFakeTwilio,
  createTemporaryEnvironment,
  credentialUsed,
  describeCall,
} from "./fake-twilio";

const CREATE: SetupOptions = { dryRun: false, firm: null, updateWebhooksDomain: null };
const WEBHOOKS: SetupOptions = { ...CREATE, updateWebhooksDomain: FAKE_PUBLIC_DOMAIN };

/** Collects output from every run so one check can cover all of it. */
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

const BROUGHT_KEY = {
  TWILIO_API_KEY: BROUGHT_API_KEY_SID,
  TWILIO_API_SECRET: BROUGHT_API_KEY_SECRET,
};

const tokenRequests = (calls: readonly RecordedCall[]): RecordedCall[] => calls.filter(carriesAuthToken);

const expectNoCredentialInOutput = (printed: string, environmentPath: string): void => {
  const values = readEnvironmentFile(environmentPath);
  const forbidden = [
    FAKE_AUTH_TOKEN,
    BROUGHT_API_KEY_SID,
    BROUGHT_API_KEY_SECRET,
    values.get("TWILIO_API_KEY") ?? "",
    values.get("TWILIO_API_SECRET") ?? "",
  ].filter((value) => value.length > 0);
  for (const value of forbidden) expect(printed).not.toContain(value);
  expect(printed).not.toMatch(/SK[0-9a-f]{32}/);
  // The fake signing secret, whether or not .env still holds it.
  expect(printed).not.toMatch(/fake-shared-signing-secret/);
  expect(printed).not.toMatch(/Basic\s+[A-Za-z0-9+/=]{8,}/);
};

describe("bring your own key", () => {
  const broughtKeyEnvironment = () => {
    const path = createTemporaryEnvironment({ ...BROUGHT_KEY, TWILIO_AUTH_TOKEN: "" });
    const fake = createFakeTwilio();
    fake.addBroughtApiKey();
    return { path, fake, run: harness(path, fake) };
  };

  it("runs setup, update-webhooks, and status with the token empty and never sends the token", async () => {
    const { path, fake, run } = broughtKeyEnvironment();

    expect(await runSetup(CREATE, run.dependencies)).toBe(0);
    expect(await runSetup(WEBHOOKS, run.dependencies)).toBe(0);
    expect(await runStatus(run.dependencies)).toBe(0);

    expect(fake.calls.length).toBeGreaterThan(10);
    expect(tokenRequests(fake.calls)).toEqual([]);
    for (const call of fake.calls) expect(credentialUsed(call), describeCall(call)).toBe("API key");
    expect(fake.calls.some((call) => call.method === "POST" && call.url.endsWith("/Keys.json"))).toBe(false);

    const values = readEnvironmentFile(path);
    expect(values.get("TWILIO_API_KEY")).toBe(BROUGHT_API_KEY_SID);
    expect(values.has("TWILIO_API_KEY_CREATED_BY_SETUP")).toBe(false);
    expect(run.output()).toContain("Credentials: API key from .env.");
    expect(run.output()).toContain("The API key is already set in .env (API key from .env). Skipping.");
    expectNoCredentialInOutput(run.output(), path);
  });

  it("leaves the brought key alone on destroy and still deletes everything else", async () => {
    const { path, fake, run } = broughtKeyEnvironment();
    await runSetup(CREATE, run.dependencies);
    fake.calls.length = 0;

    expect(await runDestroy({ yes: false }, run.dependencies)).toBe(1);
    expect(run.output()).toContain("The API key in .env was not created by setup, so destroy leaves it in place.");
    expect(run.output()).toContain("[1/12]");

    expect(await runDestroy({ yes: true }, run.dependencies)).toBe(0);

    expect(fake.calls).toHaveLength(16);
    expect(fake.calls.some((call) => call.url.includes("/Keys/"))).toBe(false);
    expect(tokenRequests(fake.calls)).toEqual([]);
    expect(fake.apiKeys.has(BROUGHT_API_KEY_SID)).toBe(true);
    expect(fake.memoryStores.size + fake.conversationConfigurations.size).toBe(0);
    const values = readEnvironmentFile(path);
    expect(values.get("TWILIO_API_KEY")).toBe(BROUGHT_API_KEY_SID);
    expect(values.get("TWILIO_API_SECRET")).toBe(BROUGHT_API_KEY_SECRET);
    expectNoCredentialInOutput(run.output(), path);
  });

  it("shows the credential mode and each planned call's credential in the dry run", async () => {
    const { path, fake, run } = broughtKeyEnvironment();
    expect(await runSetup({ ...CREATE, dryRun: true }, run.dependencies)).toBe(0);
    expect(fake.calls).toEqual([]);
    expect(run.output()).toContain("Credentials: API key from .env.");
    expect(run.output()).toContain("[1/13] API key: skip, TWILIO_API_KEY is set");
    expect(run.output()).toContain(
      "[5/13] Conversation Intelligence configuration demo-intelligence: create with the API key",
    );
    expectNoCredentialInOutput(run.output(), path);
  });
});

describe("status with a standard key from .env", () => {
  const OWN_RECORD_LINE =
    "API key: set in .env, not read. A standard API key cannot read its own record, and the other checks passing with it shows the key works.";

  const setUpWithBroughtKey = async (overrides: Record<string, string>) => {
    const path = createTemporaryEnvironment({ ...BROUGHT_KEY, ...overrides });
    const fake = createFakeTwilio();
    fake.addBroughtApiKey();
    await runSetup(CREATE, harness(path, fake).dependencies);
    fake.calls.length = 0;
    return { path, fake, run: harness(path, fake) };
  };

  for (const [name, overrides] of [
    ["without the auth token", { TWILIO_AUTH_TOKEN: "" }],
    ["with the auth token also set", {}],
  ] as const) {
    it(`prints one neutral line for the refused read of the key's own record, ${name}`, async () => {
      const { path, fake, run } = await setUpWithBroughtKey(overrides);

      expect(await runStatus(run.dependencies)).toBe(0);

      const keyRead = fake.calls.find((call) => call.url.includes("/Keys/"));
      expect(keyRead?.method).toBe("GET");
      expect(run.lines).toContain(`  ${OWN_RECORD_LINE}`);
      expect(run.output()).not.toContain("could not be checked");
      expect(run.output()).not.toContain("--allow-auth-token-fallback");
      expect(run.output()).not.toContain("ALLOW_AUTH_TOKEN_FALLBACK");
      expect(run.output()).toMatch(/Conversation Intelligence configuration: intelligence_configuration_fake[0-9]+ exists/);
      expect(tokenRequests(fake.calls)).toEqual([]);
      expectNoCredentialInOutput(run.output(), path);
    });
  }

  it("keeps reporting the failure when no other check went through", async () => {
    const { path, fake, run } = await setUpWithBroughtKey({});
    fake.setOverride((call) =>
      call.url.includes("/Keys/") ? undefined : { status: 500, body: { message: "Internal error" } },
    );

    expect(await runStatus(run.dependencies)).toBe(1);

    expect(run.output()).toContain(
      "API key: set in .env, could not be checked. Get API key failed with HTTP 401: The provided key does not have the permissions to access this endpoint",
    );
    expect(run.output()).not.toContain(OWN_RECORD_LINE);
    expect(run.output()).not.toContain("--allow-auth-token-fallback");
    expect(tokenRequests(fake.calls)).toEqual([]);
    expectNoCredentialInOutput(run.output(), path);
  });

  it("keeps reporting the failure when the key is the only thing recorded", async () => {
    const path = createTemporaryEnvironment({ ...BROUGHT_KEY, TWILIO_PHONE_NUMBER_HARBOR_RIDGE: "" });
    const fake = createFakeTwilio();
    fake.addBroughtApiKey();
    const run = harness(path, fake);
    const onlyFirm = { ...run.dependencies, firms: ["harbor-ridge"] };

    expect(await runStatus(onlyFirm)).toBe(1);

    expect(fake.calls).toHaveLength(1);
    expect(run.output()).toContain("API key: set in .env, could not be checked. Get API key failed with HTTP 401");
    expectNoCredentialInOutput(run.output(), path);
  });
});

describe("let setup create the key", () => {
  it("sends the token in exactly one request, the key creation, and the key in every other", async () => {
    const path = createTemporaryEnvironment();
    const fake = createFakeTwilio();
    const run = harness(path, fake);

    expect(await runSetup(CREATE, run.dependencies)).toBe(0);

    const withToken = tokenRequests(fake.calls);
    expect(withToken.map(describeCall)).toEqual([`POST api.twilio.com/2010-04-01/Accounts/AC${"0".repeat(32)}/Keys.json`]);
    const others = fake.calls.filter((call) => !carriesAuthToken(call));
    expect(others.length).toBe(fake.calls.length - 1);
    for (const call of others) expect(credentialUsed(call), describeCall(call)).toBe("API key");

    const values = readEnvironmentFile(path);
    expect(values.get("TWILIO_API_KEY_CREATED_BY_SETUP")).toBe("true");
    expect(run.output()).toContain("Credentials: auth token only until the key exists.");
    expect(run.output()).toContain("[1/13] Creating the API key demo-api-key with the auth token");
    expectNoCredentialInOutput(run.output(), path);
  });

  it("sends the token in zero requests on later runs", async () => {
    const path = createTemporaryEnvironment();
    const fake = createFakeTwilio();
    const run = harness(path, fake);
    await runSetup(CREATE, run.dependencies);
    fake.calls.length = 0;

    expect(await runSetup(CREATE, run.dependencies)).toBe(0);
    expect(await runSetup(WEBHOOKS, run.dependencies)).toBe(0);
    expect(await runStatus(run.dependencies)).toBe(0);

    expect(fake.calls.length).toBeGreaterThan(10);
    expect(tokenRequests(fake.calls)).toEqual([]);
    expect(run.output()).toContain("Credentials: API key created by setup.");
    expectNoCredentialInOutput(run.output(), path);
  });

  it("names the credential for each planned call in the dry run", async () => {
    const path = createTemporaryEnvironment();
    const fake = createFakeTwilio();
    const run = harness(path, fake);
    expect(await runSetup({ ...CREATE, dryRun: true }, run.dependencies)).toBe(0);
    expect(fake.calls).toEqual([]);
    expect(run.output()).toContain("Credentials: auth token only until the key exists.");
    expect(run.output()).toContain("[1/13] API key demo-api-key: create with the auth token");
    expect(run.output()).toContain("[6/13] Conversation Memory store demo-harbor-ridge-memory: create with the API key");
  });

  it("deletes the created key last, with the token, and clears its flag", async () => {
    const path = createTemporaryEnvironment();
    const fake = createFakeTwilio();
    const run = harness(path, fake);
    await runSetup(CREATE, run.dependencies);
    fake.calls.length = 0;

    expect(await runDestroy({ yes: false }, run.dependencies)).toBe(1);
    expect(run.output()).toContain("[13/13] API key demo-api-key (auth token)");
    expect(run.output()).toContain("[9/13] Conversation Intelligence configuration");

    expect(await runDestroy({ yes: true }, run.dependencies)).toBe(0);

    const last = fake.calls.at(-1);
    expect(last?.method).toBe("DELETE");
    expect(last?.url).toMatch(/\/Keys\/SK[0-9]+\.json$/);
    expect(tokenRequests(fake.calls)).toEqual([last]);
    for (const call of fake.calls.slice(0, -1)) expect(credentialUsed(call), describeCall(call)).toBe("API key");
    expect(fake.apiKeys.size).toBe(0);
    const values = readEnvironmentFile(path);
    expect(values.get("TWILIO_API_KEY")).toBe("");
    expect(values.get("TWILIO_API_SECRET")).toBe("");
    expect(values.get("TWILIO_API_KEY_CREATED_BY_SETUP")).toBe("");
    expectNoCredentialInOutput(run.output(), path);
  });

  it("leaves a created key in place when the token is gone and says how to delete it", async () => {
    const path = createTemporaryEnvironment();
    const fake = createFakeTwilio();
    await runSetup(CREATE, harness(path, fake).dependencies);
    updateEnvironmentFile(path, { TWILIO_AUTH_TOKEN: "" });
    const createdKeySid = readEnvironmentFile(path).get("TWILIO_API_KEY") ?? "";
    fake.calls.length = 0;
    const run = harness(path, fake);

    expect(await runDestroy({ yes: true }, run.dependencies)).toBe(1);

    expect(fake.calls).toHaveLength(16);
    expect(fake.calls.some((call) => call.url.includes("/Keys/"))).toBe(false);
    expect(tokenRequests(fake.calls)).toEqual([]);
    expect(fake.apiKeys.has(createdKeySid)).toBe(true);
    expect(readEnvironmentFile(path).get("TWILIO_API_KEY")).toBe(createdKeySid);
    expect(run.output()).toContain(
      "The API key demo-api-key was created by setup, but TWILIO_AUTH_TOKEN is empty, so destroy did not delete it.",
    );
    expect(run.output()).toContain("Delete it in the Twilio Console");
    expectNoCredentialInOutput(run.output(), path);
  });
});

describe("pre-flight credential checks", () => {
  const halfSet: { name: string; overrides: Record<string, string>; message: string }[] = [
    {
      name: "a key with no secret",
      overrides: { TWILIO_API_KEY: BROUGHT_API_KEY_SID },
      message: "TWILIO_API_KEY is set but TWILIO_API_SECRET is empty.",
    },
    {
      name: "a secret with no key",
      overrides: { TWILIO_API_SECRET: BROUGHT_API_KEY_SECRET },
      message: "TWILIO_API_SECRET is set but TWILIO_API_KEY is empty.",
    },
  ];

  for (const { name, overrides, message } of halfSet) {
    it(`rejects ${name} in setup, status, and destroy with zero calls`, async () => {
      const path = createTemporaryEnvironment(overrides);
      const fake = createFakeTwilio();
      const run = harness(path, fake);
      updateEnvironmentFile(path, { TWILIO_INTELLIGENCE_CONFIGURATION_ID: "intelligence_configuration_fake01" });

      expect(await runSetup(CREATE, run.dependencies)).toBe(1);
      expect(await runStatus(run.dependencies)).toBe(1);
      expect(await runDestroy({ yes: true }, run.dependencies)).toBe(1);

      expect(fake.calls).toEqual([]);
      expect(run.output().split(message).length - 1).toBe(3);
      expectNoCredentialInOutput(run.output(), path);
    });
  }

  it("reports a missing account SID and a missing credential together", async () => {
    const path = createTemporaryEnvironment({ TWILIO_ACCOUNT_SID: "", TWILIO_AUTH_TOKEN: "" });
    const fake = createFakeTwilio();
    const run = harness(path, fake);
    expect(await runSetup(CREATE, run.dependencies)).toBe(1);
    expect(fake.calls).toEqual([]);
    expect(run.output()).toContain("Fix these 2 problems");
    expect(run.output()).toContain("TWILIO_ACCOUNT_SID is empty");
    expect(run.output()).toContain(
      "No credential is set. Set TWILIO_API_KEY and TWILIO_API_SECRET from an API key you created in the Twilio Console, or set TWILIO_AUTH_TOKEN so setup can create a key.",
    );
  });
});

describe("a 401 on a call made with the API key", () => {
  const rejectHarborRidgeStoreForKey = (fake: FakeTwilio): void =>
    fake.setOverride((call) =>
      call.method === "POST" &&
      call.url.endsWith("/v1/ControlPlane/Stores") &&
      credentialUsed(call) === "API key" &&
      (call.body ?? "").includes("harbor-ridge")
        ? { status: 401, body: { message: "Authenticate" } }
        : undefined,
    );

  const keyAndTokenEnvironment = () => {
    const path = createTemporaryEnvironment(BROUGHT_KEY);
    const fake = createFakeTwilio();
    fake.addBroughtApiKey();
    rejectHarborRidgeStoreForKey(fake);
    return { path, fake, run: harness(path, fake) };
  };

  it("stops with the opt-in message and sends no request with the token", async () => {
    const { path, fake, run } = keyAndTokenEnvironment();

    expect(await runSetup(CREATE, run.dependencies)).toBe(1);

    expect(tokenRequests(fake.calls)).toEqual([]);
    expect(run.output()).toContain(
      "Create Conversation Memory store failed: rejected with HTTP 401 when it used the API key. The scripts do not retry with the auth token on their own.",
    );
    expect(run.output()).toContain("run again with --allow-auth-token-fallback");
    expect(run.output()).toContain("ALLOW_AUTH_TOKEN_FALLBACK=1");
    expect(readEnvironmentFile(path).get("TWILIO_MEMORY_STORE_ID_HARBOR_RIDGE")).toBe("");
    expectNoCredentialInOutput(run.output(), path);
  });

  it("retries that one call with the token when the flag is set and logs one line", async () => {
    const { path, fake, run } = keyAndTokenEnvironment();

    expect(await runSetup({ ...CREATE, allowAuthTokenFallback: true }, run.dependencies)).toBe(0);

    const withToken = tokenRequests(fake.calls);
    expect(withToken.map(describeCall)).toEqual(["POST memory.twilio.com/v1/ControlPlane/Stores"]);
    expect(withToken[0]?.body).toContain("demo-harbor-ridge-memory");
    const fallbackLines = run.lines.filter((line) => line.includes("Retrying this call with the auth token"));
    expect(fallbackLines).toEqual([
      "[warning] Create Conversation Memory store was rejected with HTTP 401 when it used the API key. Retrying this call with the auth token because --allow-auth-token-fallback is set.",
    ]);
    expect(readEnvironmentFile(path).get("TWILIO_MEMORY_STORE_ID_HARBOR_RIDGE")).toMatch(/^mem_store_fake/);
    expectNoCredentialInOutput(run.output(), path);
  });

  it("reports a plain HTTP 401 when there is no token to fall back to", async () => {
    const path = createTemporaryEnvironment({ ...BROUGHT_KEY, TWILIO_AUTH_TOKEN: "" });
    const fake = createFakeTwilio();
    fake.addBroughtApiKey();
    rejectHarborRidgeStoreForKey(fake);
    const run = harness(path, fake);

    expect(await runSetup({ ...CREATE, allowAuthTokenFallback: true }, run.dependencies)).toBe(1);

    expect(run.output()).toContain("Create Conversation Memory store failed with HTTP 401: Authenticate");
    expect(run.output()).not.toContain("--allow-auth-token-fallback");
    expect(tokenRequests(fake.calls)).toEqual([]);
  });

  it("applies the same rule to status and destroy", async () => {
    const path = createTemporaryEnvironment(BROUGHT_KEY);
    const fake = createFakeTwilio();
    fake.addBroughtApiKey();
    await runSetup(CREATE, harness(path, fake).dependencies);
    fake.calls.length = 0;
    fake.setOverride((call) =>
      call.url.includes("memory.twilio.com") && credentialUsed(call) === "API key"
        ? { status: 403, body: { message: "Forbidden" } }
        : undefined,
    );
    const run = harness(path, fake);

    expect(await runStatus(run.dependencies)).toBe(1);
    expect(await runDestroy({ yes: true }, run.dependencies)).toBe(1);
    expect(tokenRequests(fake.calls)).toEqual([]);
    expect(run.output()).toContain("rejected with HTTP 403 when it used the API key");

    expect(await runStatus(run.dependencies, { allowAuthTokenFallback: true })).toBe(0);
    expect(await runDestroy({ yes: true, allowAuthTokenFallback: true }, run.dependencies)).toBe(0);
    expect(tokenRequests(fake.calls).every((call) => call.url.includes("memory.twilio.com"))).toBe(true);
    expect(tokenRequests(fake.calls).length).toBeGreaterThan(0);
    expect(fake.apiKeys.has(BROUGHT_API_KEY_SID)).toBe(true);
    expectNoCredentialInOutput(run.output(), path);
  });
});
