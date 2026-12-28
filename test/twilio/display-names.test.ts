// update-webhooks brings each resource's display name and description in
// line with what a fresh setup would create, and status says whether each
// one matches. Every test runs against the fake Twilio API.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import type { RunDependencies } from "../../scripts/twilio/cli";
import { changedNameFields, compareNames, nameChangeNote, nameStatusNote } from "../../scripts/twilio/display-names";
import { readEnvironmentFile, updateEnvironmentFile } from "../../scripts/twilio/env-file";
import { runSetup, type SetupOptions } from "../../scripts/twilio/setup";
import { runStatus } from "../../scripts/twilio/status";
import {
  FAKE_PUBLIC_DOMAIN,
  FIRMS,
  createFakeTwilio,
  createTemporaryEnvironment,
  describeCall,
  isCreateCall,
  type FakeTwilio,
} from "./fake-twilio";

const CREATE: SetupOptions = { dryRun: false, firm: null, updateWebhooksDomain: null };
const UPDATE: SetupOptions = { ...CREATE, updateWebhooksDomain: FAKE_PUBLIC_DOMAIN };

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

/**
 * A fully set-up fake account where harbor-ridge's resources and the shared
 * configuration still carry names from a firm slug the repo no longer uses.
 */
const setUpWithRetiredNames = async () => {
  const path = createTemporaryEnvironment();
  const fake = createFakeTwilio();
  expect(await runSetup(CREATE, harness(path, fake).dependencies)).toBe(0);
  const values = readEnvironmentFile(path);
  const storeId = values.get("TWILIO_MEMORY_STORE_ID_HARBOR_RIDGE") ?? "";
  const configurationId = values.get("TWILIO_CONVERSATION_CONFIGURATION_ID_HARBOR_RIDGE") ?? "";
  const intelligenceId = values.get("TWILIO_INTELLIGENCE_CONFIGURATION_ID") ?? "";
  fake.memoryStores.set(storeId, { displayName: "demo-old-harbor-memory", description: "demo-old-harbor-memory" });
  fake.conversationConfigurations.set(configurationId, {
    ...fake.conversationConfigurations.get(configurationId),
    displayName: "demo-old-harbor-orch",
    description: "demo-old-harbor-orch for voice, SMS, and RCS",
  });
  fake.intelligenceConfigurations.set(intelligenceId, {
    ...fake.intelligenceConfigurations.get(intelligenceId),
    displayName: "demo-old-intelligence",
  });
  fake.calls.length = 0;
  return { path, fake, storeId, configurationId, intelligenceId };
};

const bodyOf = (fake: FakeTwilio, method: string, id: string): Record<string, unknown> =>
  JSON.parse(fake.calls.find((call) => call.method === method && call.url.endsWith(id))?.body ?? "{}") as Record<string, unknown>;

describe("update-webhooks and display names", () => {
  it("renames each resource whose name differs and reports what it had until now", async () => {
    const { path, fake, storeId, configurationId, intelligenceId } = await setUpWithRetiredNames();
    const run = harness(path, fake);

    expect(await runSetup(UPDATE, run.dependencies)).toBe(0);

    // The store gets a PATCH with only the fields that differ, then the run waits for its operation.
    expect(bodyOf(fake, "PATCH", storeId)).toEqual({
      displayName: "demo-harbor-ridge-memory",
      description: "demo-harbor-ridge-memory",
    });
    expect(fake.memoryStores.get(storeId)).toEqual({
      displayName: "demo-harbor-ridge-memory",
      description: "demo-harbor-ridge-memory",
    });
    // The configurations get the name and description in the PUT update-webhooks already sends.
    expect(fake.conversationConfigurations.get(configurationId)).toMatchObject({
      displayName: "demo-harbor-ridge-orch",
      description: "demo-harbor-ridge-orch for voice, SMS, and RCS",
    });
    expect(fake.intelligenceConfigurations.get(intelligenceId)).toMatchObject({
      displayName: "demo-intelligence",
      description: "demo-intelligence shared by every firm",
    });

    expect(run.output()).toContain(
      `harbor-ridge: Conversation Memory store ${storeId} was named demo-old-harbor-memory until now. From this update, it is named demo-harbor-ridge-memory. ` +
        'Its description changes from the description "demo-old-harbor-memory" to "demo-harbor-ridge-memory".',
    );
    expect(run.output()).toContain(
      `harbor-ridge: Conversation Configuration ${configurationId} was named demo-old-harbor-orch until now. From this update, it is named demo-harbor-ridge-orch.`,
    );
    expect(run.output()).toContain(
      `Conversation Intelligence configuration ${intelligenceId} was named demo-old-intelligence until now. From this update, it is named demo-intelligence.`,
    );
    expect(fake.calls.filter(isCreateCall)).toEqual([]);
    expect(fake.calls.some((call) => call.method === "DELETE")).toBe(false);
  });

  it("leaves a name that already matches alone and reports it as unchanged", async () => {
    const { path, fake, storeId } = await setUpWithRetiredNames();
    expect(await runSetup(UPDATE, harness(path, fake).dependencies)).toBe(0);
    const before = JSON.stringify([...fake.memoryStores, ...fake.conversationConfigurations, ...fake.intelligenceConfigurations]);
    fake.calls.length = 0;
    const again = harness(path, fake);

    expect(await runSetup(UPDATE, again.dependencies)).toBe(0);

    expect(fake.calls.filter((call) => call.method === "PATCH" && call.url.includes("memory.twilio.com"))).toEqual([]);
    expect(JSON.stringify([...fake.memoryStores, ...fake.conversationConfigurations, ...fake.intelligenceConfigurations])).toBe(before);
    expect(again.output()).toContain(
      `harbor-ridge: Conversation Memory store ${storeId} is already named demo-harbor-ridge-memory, with the description setup gives it. Unchanged.`,
    );
    expect(again.output()).toContain("is already named demo-intelligence, with the description setup gives it. Unchanged.");
    for (const slug of FIRMS) {
      expect(again.output()).toContain(`is already named demo-${slug}-orch, with the description setup gives it. Unchanged.`);
    }
  });

  it("carries on with the webhooks when Twilio does not let a store's name change, and exits 1", async () => {
    const { path, fake, storeId } = await setUpWithRetiredNames();
    fake.setOverride((call) =>
      call.method === "PATCH" && call.url.endsWith(storeId)
        ? { status: 409, body: { detail: "A Memory Store with this displayName already exists", status: 409 } }
        : undefined,
    );
    const run = harness(path, fake);

    expect(await runSetup(UPDATE, run.dependencies)).toBe(1);

    expect(fake.memoryStores.get(storeId)).toMatchObject({ displayName: "demo-old-harbor-memory" });
    expect(run.output()).toContain(
      `harbor-ridge: Conversation Memory store ${storeId} keeps the name demo-old-harbor-memory, because Twilio did not accept the new name demo-harbor-ridge-memory. ` +
        "Update Conversation Memory store failed with HTTP 409: A Memory Store with this displayName already exists",
    );
    expect(run.output()).toContain("1 resource keeps a name Twilio did not let this run change.");
    // Every webhook still moved, for every firm after harbor-ridge too.
    expect(fake.phoneNumbers.every((number) => number.voice_url === `https://${FAKE_PUBLIC_DOMAIN}/twiml`)).toBe(true);
    expect(readEnvironmentFile(path).get("TWILIO_VOICE_PUBLIC_DOMAIN")).toBe(FAKE_PUBLIC_DOMAIN);
  });

  it("prints the names in a dry run and sends nothing", async () => {
    const { path, fake } = await setUpWithRetiredNames();
    const before = readFileSync(path, "utf8");
    const run = harness(path, fake);

    expect(await runSetup({ ...UPDATE, dryRun: true }, run.dependencies)).toBe(0);

    expect(fake.calls).toEqual([]);
    expect(readFileSync(path, "utf8")).toBe(before);
    expect(run.output()).toContain(
      `Conversation Intelligence webhooks: https://${FAKE_PUBLIC_DOMAIN}/intelligence-webhook, and the name demo-intelligence with setup's description (API key)`,
    );
    expect(run.output()).toContain(
      "Conversation Memory store for harbor-ridge: the name demo-harbor-ridge-memory with setup's description, sent only if either differs (API key)",
    );
    expect(run.output()).toContain("and the name demo-corrowind-orch with setup's description (API key)");
  });

  it("leaves names alone when PROJECT_NAME is not one setup accepts", async () => {
    const { path, fake, storeId, configurationId } = await setUpWithRetiredNames();
    updateEnvironmentFile(path, { PROJECT_NAME: "" });
    const run = harness(path, fake);

    expect(await runSetup(UPDATE, run.dependencies)).toBe(0);

    expect(fake.calls.some((call) => call.method === "PATCH" && call.url.endsWith(storeId))).toBe(false);
    expect(bodyOf(fake, "PUT", configurationId).displayName).toBe("demo-old-harbor-orch");
    expect(run.output()).toContain("PROJECT_NAME is not a name setup accepts, so display names and descriptions are left as they are.");
  });

  it("refuses before any call when a name it would send is too long for Twilio", async () => {
    const path = createTemporaryEnvironment();
    const fake = createFakeTwilio();
    expect(await runSetup(CREATE, harness(path, fake).dependencies)).toBe(0);
    fake.calls.length = 0;
    const longSlug = "a-firm-slug-far-too-long-for-names";
    updateEnvironmentFile(path, { TWILIO_CONVERSATION_CONFIGURATION_ID_A_FIRM_SLUG_FAR_TOO_LONG_FOR_NAMES: "conv_configuration_x" });
    const lines: string[] = [];
    const code = await runSetup(UPDATE, {
      http: fake.http,
      wait: fake.wait,
      write: (line) => lines.push(line),
      environmentPath: path,
      firms: [longSlug],
    });
    expect(code).toBe(1);
    expect(fake.calls).toEqual([]);
    expect(lines.join("\n")).toContain(`The Conversation Configuration name demo-${longSlug}-orch is`);
  });
});

describe("status and display names", () => {
  it("shows each resource's current name and whether it matches", async () => {
    const { path, fake } = await setUpWithRetiredNames();
    const run = harness(path, fake);

    expect(await runStatus(run.dependencies)).toBe(0);

    expect(fake.calls.every((call) => call.method === "GET")).toBe(true);
    const output = run.output();
    expect(output).toMatch(
      /Conversation Memory store \(harbor-ridge\): mem_store_fake[0-9]+ exists, named demo-old-harbor-memory, but setup today names it demo-harbor-ridge-memory and its description differs from what setup gives it today\. Run make update-webhooks DOMAIN=<host> to bring it in line/,
    );
    expect(output).toMatch(
      /Conversation Configuration \(harbor-ridge\): conv_configuration_fake[0-9]+ exists, voice conversations close when the call ends\. Named demo-old-harbor-orch, but setup today names it demo-harbor-ridge-orch and its description differs/,
    );
    expect(output).toContain("named demo-old-intelligence, but setup today names it demo-intelligence. Run make update-webhooks");
    expect(output).toMatch(/Conversation Memory store \(blue-heron\): mem_store_fake[0-9]+ exists, named demo-blue-heron-memory, which matches what setup creates today/);
  });

  it("shows the name only when PROJECT_NAME can't say what it should be", async () => {
    const { path, fake } = await setUpWithRetiredNames();
    updateEnvironmentFile(path, { PROJECT_NAME: "" });
    const run = harness(path, fake);
    expect(await runStatus(run.dependencies)).toBe(0);
    expect(run.output()).toContain("named demo-old-intelligence. Set PROJECT_NAME to check it against what setup creates");
    expect(fake.calls.map(describeCall).every((call) => call.startsWith("GET "))).toBe(true);
  });
});

describe("name comparison", () => {
  const wanted = { displayName: "demo-harbor-ridge-memory", description: "demo-harbor-ridge-memory" };

  it("sends only the fields that differ", () => {
    const comparison = compareNames({ displayName: "demo-harbor-ridge-memory", description: "older words" }, wanted);
    expect(changedNameFields(comparison)).toEqual({ description: "demo-harbor-ridge-memory" });
    expect(nameChangeNote("harbor-ridge: Conversation Memory store", comparison)).toBe(
      'harbor-ridge: Conversation Memory store had the description "older words" until now. ' +
        'From this update, its description is "demo-harbor-ridge-memory". Its name, demo-harbor-ridge-memory, already matches.',
    );
  });

  it("treats a missing name or description as different", () => {
    const comparison = compareNames({}, wanted);
    expect(changedNameFields(comparison)).toEqual(wanted);
    expect(nameStatusNote(comparison)).toContain("named (no name), but setup today names it demo-harbor-ridge-memory");
  });
});
