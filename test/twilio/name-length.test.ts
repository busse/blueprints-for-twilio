// Twilio refuses a Conversation Configuration display name over 32
// characters. These tests hold every name setup creates to that limit and
// check that a rerun leaves resources recorded under older names alone.

import { appendFileSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import type { RunDependencies } from "../../scripts/twilio/cli";
import { readEnvironmentFile } from "../../scripts/twilio/env-file";
import {
  FIRM_SLUGS,
  PROJECT_NAME_MAXIMUM_LENGTH,
  RESOURCE_NAME_MAXIMUM_LENGTH,
  conversationConfigurationKey,
  memoryStoreKey,
  phoneNumberKey,
  resourceNames,
} from "../../scripts/twilio/firms";
import { planSetup, runSetup, type SetupOptions } from "../../scripts/twilio/setup";
import { createConversationConfiguration } from "../../scripts/twilio/twilio-api";
import { buildScenario } from "../../src/seed/scenario";
import {
  BROUGHT_API_KEY_SECRET,
  BROUGHT_API_KEY_SID,
  DISPLAY_NAME_TOO_LONG_MESSAGE,
  FIRMS,
  type FakeTwilio,
  createFakeTwilio,
  createTemporaryEnvironment,
  describeCall,
  isCreateCall,
} from "./fake-twilio";

const EXAMPLE_ENVIRONMENT_PATH = join(dirname(fileURLToPath(import.meta.url)), "..", "..", ".env.example");

const CREATE: SetupOptions = { dryRun: false, firm: null, updateWebhooksDomain: null };

const harness = (environmentPath: string, fake: FakeTwilio, firms: readonly string[] = FIRMS) => {
  const lines: string[] = [];
  const dependencies: RunDependencies = {
    http: fake.http,
    wait: fake.wait,
    write: (line) => lines.push(line),
    environmentPath,
    firms,
  };
  return { lines, dependencies, output: () => lines.join("\n") };
};

const allNames = (projectName: string, firms: readonly string[]): string[] => {
  const names = resourceNames(projectName);
  return [
    names.apiKey,
    names.intelligenceConfiguration,
    ...firms.flatMap((slug) => [names.memoryStore(slug), names.conversationConfiguration(slug)]),
  ];
};

describe("resource names", () => {
  const seededSlugs = buildScenario().firms.map((firm) => firm.slug);

  it("fit within 32 characters for every seeded firm with the default project name", () => {
    const defaultProjectName = /^PROJECT_NAME=(.*)$/m.exec(readFileSync(EXAMPLE_ENVIRONMENT_PATH, "utf8"))?.[1] ?? "";
    expect(defaultProjectName).toBe("demo");
    for (const name of allNames(defaultProjectName, seededSlugs)) {
      expect(name.length, name).toBeLessThanOrEqual(RESOURCE_NAME_MAXIMUM_LENGTH);
    }
  });

  it("fit within 32 characters for every seeded firm with the longest project name allowed", () => {
    const longestProjectName = "p".repeat(PROJECT_NAME_MAXIMUM_LENGTH);
    const lengths = allNames(longestProjectName, seededSlugs).map((name) => name.length);
    expect(Math.max(...lengths)).toBe(RESOURCE_NAME_MAXIMUM_LENGTH);
  });

  it("uses the short suffix for Conversation Configurations", () => {
    expect(allNames("demo", FIRM_SLUGS)).toEqual([
      "demo-api-key",
      "demo-intelligence",
      "demo-harbor-ridge-memory",
      "demo-harbor-ridge-orch",
      "demo-blue-heron-memory",
      "demo-blue-heron-orch",
      "demo-quillfen-mutual-memory",
      "demo-quillfen-mutual-orch",
      "demo-corrowind-memory",
      "demo-corrowind-orch",
    ]);
  });
});

describe("the name length pre-flight check", () => {
  it("refuses an over-long project name before any call and names each resource", async () => {
    const path = createTemporaryEnvironment({ PROJECT_NAME: "demo-sandbox" });
    const fake = createFakeTwilio();
    const run = harness(path, fake);
    const before = readFileSync(path, "utf8");

    expect(await runSetup(CREATE, run.dependencies)).toBe(1);

    expect(fake.calls).toEqual([]);
    expect(readFileSync(path, "utf8")).toBe(before);
    expect(run.output()).toContain("No Twilio API call was made.");
    expect(run.output()).toContain("PROJECT_NAME should be 1 to 9 lowercase letters");
    expect(run.output()).toContain(
      "The Conversation Memory store name demo-sandbox-quillfen-mutual-memory is 35 characters. Twilio allows 32. " +
        "Shorten PROJECT_NAME to 9 characters or fewer, then run setup again.",
    );
    expect(run.output()).toContain(
      "The Conversation Configuration name demo-sandbox-quillfen-mutual-orch is 33 characters.",
    );
    expect(run.output()).not.toContain("demo-sandbox-harbor-ridge-orch is");
    expect(run.output()).not.toContain("demo-sandbox-intelligence is");
  });

  it("refuses the same way in a dry run", async () => {
    const path = createTemporaryEnvironment({ PROJECT_NAME: "demo-sandbox" });
    const fake = createFakeTwilio();
    const run = harness(path, fake);
    expect(await runSetup({ ...CREATE, dryRun: true }, run.dependencies)).toBe(1);
    expect(fake.calls).toEqual([]);
    expect(run.output()).toContain("demo-sandbox-quillfen-mutual-memory is 35 characters");
    expect(run.output()).not.toContain("Plan (dry run");
  });

  it("checks names on their own, so a long firm slug is refused with a valid project name", async () => {
    const longSlug = "a-firm-with-a-long-name";
    const path = createTemporaryEnvironment();
    const fake = createFakeTwilio();
    const run = harness(path, fake, [longSlug]);

    expect(await runSetup(CREATE, run.dependencies)).toBe(1);

    expect(fake.calls).toEqual([]);
    expect(run.output()).toContain("Fix these 2 problems");
    expect(run.output()).toContain(`The Conversation Memory store name demo-${longSlug}-memory is 35 characters.`);
    expect(run.output()).toContain(`The Conversation Configuration name demo-${longSlug}-orch is 33 characters.`);
  });

  it("skips a recorded resource whatever its name would be", async () => {
    const longSlug = "a-firm-with-a-long-name";
    const path = createTemporaryEnvironment();
    appendFileSync(
      path,
      `${memoryStoreKey(longSlug)}=mem_store_recorded_earlier\n` +
        `${conversationConfigurationKey(longSlug)}=conv_configuration_recorded_earlier\n`,
    );
    const fake = createFakeTwilio();
    const run = harness(path, fake, [longSlug]);
    const plan = planSetup(readEnvironmentFile(path), [longSlug]);
    expect(plan.filter((step) => step.recordedId.length > 0).map((step) => step.name)).toEqual([
      `demo-${longSlug}-memory`,
      `demo-${longSlug}-orch`,
    ]);

    expect(await runSetup({ ...CREATE, dryRun: true }, run.dependencies)).toBe(0);
    expect(run.output()).not.toContain("characters. Twilio allows 32");
  });
});

describe("a rerun after resources were made under the earlier names", () => {
  const FIRST_RUN_IDS = {
    TWILIO_API_KEY: BROUGHT_API_KEY_SID,
    TWILIO_API_SECRET: BROUGHT_API_KEY_SECRET,
    TWILIO_AUTH_TOKEN: "",
    TWILIO_INTELLIGENCE_CONFIGURATION_ID: "intelligence_configuration_earlier01",
    TWILIO_WEBHOOK_SIGNING_KEY_ID: `webhooks_sharedkey_${"7".repeat(26)}`,
    TWILIO_WEBHOOK_SIGNING_SECRET: "fake-earlier-signing-secret",
    TWILIO_WEBHOOK_SIGNING_SETTING_ID: `webhooks_setting_${"7".repeat(26)}`,
    TWILIO_WEBHOOK_SIGNING_RULE_ID: `webhooks_rule_${"7".repeat(26)}`,
    TWILIO_MEMORY_STORE_ID_HARBOR_RIDGE: "mem_store_earlier01",
    TWILIO_CONVERSATION_CONFIGURATION_ID_HARBOR_RIDGE: "conv_configuration_earlier01",
    TWILIO_MEMORY_STORE_ID_BLUE_HERON: "mem_store_earlier02",
    TWILIO_CONVERSATION_CONFIGURATION_ID_BLUE_HERON: "conv_configuration_earlier02",
    TWILIO_MEMORY_STORE_ID_QUILLFEN_MUTUAL: "mem_store_earlier03",
    TWILIO_PHONE_NUMBER_BLUE_HERON: "",
    TWILIO_PHONE_NUMBER_QUILLFEN_MUTUAL: "",
    TWILIO_PHONE_NUMBER_CORROWIND: "",
  };

  /** A fake account holding what the first run made, under the names it used. */
  const accountAfterFirstRun = (): FakeTwilio => {
    const fake = createFakeTwilio();
    fake.addBroughtApiKey();
    fake.intelligenceConfigurations.set("intelligence_configuration_earlier01", { displayName: "demo-intelligence" });
    fake.memoryStores.set("mem_store_earlier01", { displayName: "demo-harbor-ridge-memory" });
    fake.memoryStores.set("mem_store_earlier02", { displayName: "demo-blue-heron-memory" });
    fake.memoryStores.set("mem_store_earlier03", { displayName: "demo-quillfen-mutual-memory" });
    fake.conversationConfigurations.set("conv_configuration_earlier01", {
      displayName: "demo-harbor-ridge-orchestration",
    });
    fake.conversationConfigurations.set("conv_configuration_earlier02", {
      displayName: "demo-blue-heron-orchestration",
    });
    return fake;
  };

  it("creates only the missing resources, under the new names, and keeps every recorded id", async () => {
    const path = createTemporaryEnvironment(FIRST_RUN_IDS);
    const fake = accountAfterFirstRun();
    const run = harness(path, fake);

    expect(await runSetup(CREATE, run.dependencies)).toBe(0);

    expect(fake.calls.filter(isCreateCall).map(describeCall)).toEqual([
      "POST conversations.twilio.com/v2/ControlPlane/Configurations",
      "POST memory.twilio.com/v1/ControlPlane/Stores",
      "POST conversations.twilio.com/v2/ControlPlane/Configurations",
    ]);
    const createdNames = fake.calls
      .filter(isCreateCall)
      .map((call) => (JSON.parse(call.body ?? "{}") as { displayName?: string }).displayName);
    expect(createdNames).toEqual(["demo-quillfen-mutual-orch", "demo-corrowind-memory", "demo-corrowind-orch"]);

    const values = readEnvironmentFile(path);
    for (const [key, value] of Object.entries(FIRST_RUN_IDS)) {
      if (key.startsWith("TWILIO_PHONE_NUMBER_") || key === "TWILIO_AUTH_TOKEN") continue;
      expect(values.get(key), key).toBe(value);
    }
    const quillfenId = values.get(conversationConfigurationKey("quillfen-mutual")) ?? "";
    const corrowindId = values.get(conversationConfigurationKey("corrowind")) ?? "";
    expect(fake.conversationConfigurations.get(quillfenId)?.displayName).toBe("demo-quillfen-mutual-orch");
    expect(fake.conversationConfigurations.get(quillfenId)?.memoryStoreId).toBe("mem_store_earlier03");
    expect(fake.conversationConfigurations.get(corrowindId)?.displayName).toBe("demo-corrowind-orch");
    expect(fake.conversationConfigurations.get("conv_configuration_earlier01")?.displayName).toBe(
      "demo-harbor-ridge-orchestration",
    );
    expect(values.get(phoneNumberKey("harbor-ridge"))).not.toBe("");
  });

  it("plans the same three creates in a dry run and prints each new name with its length", async () => {
    const path = createTemporaryEnvironment(FIRST_RUN_IDS);
    const fake = accountAfterFirstRun();
    const run = harness(path, fake);

    expect(await runSetup({ ...CREATE, dryRun: true }, run.dependencies)).toBe(0);

    expect(fake.calls).toEqual([]);
    expect(run.output()).toContain(
      "[7/13] Conversation Configuration for harbor-ridge: skip, TWILIO_CONVERSATION_CONFIGURATION_ID_HARBOR_RIDGE records conv_configuration_earlier01",
    );
    expect(run.output()).not.toContain("demo-harbor-ridge-orch");
    expect(run.output()).toContain("[11/13] Conversation Configuration demo-quillfen-mutual-orch: create with the API key");
    expect(run.output()).toContain("3 of 13 resources would be created.");
    expect(run.output()).toContain("Names this run would create (Twilio allows 32 characters):");
    expect(run.lines.filter((line) => line.endsWith(")") && line.startsWith("  demo-"))).toEqual([
      "  demo-quillfen-mutual-orch (25 characters, Conversation Configuration)",
      "  demo-corrowind-memory (21 characters, Conversation Memory store)",
      "  demo-corrowind-orch (19 characters, Conversation Configuration)",
    ]);
  });
});

describe("the fake Conversation Configuration create", () => {
  it("refuses a display name over 32 characters with Twilio's text", async () => {
    const fake = createFakeTwilio();
    fake.addBroughtApiKey();
    const context = { http: fake.http, credentials: { username: BROUGHT_API_KEY_SID, password: BROUGHT_API_KEY_SECRET } };

    await expect(
      createConversationConfiguration(context, { displayName: "demo-quillfen-mutual-orchestration" }),
    ).rejects.toThrow(`Create Conversation Configuration failed with HTTP 400: ${DISPLAY_NAME_TOO_LONG_MESSAGE}`);
    await expect(
      createConversationConfiguration(context, { displayName: "x".repeat(32) }),
    ).resolves.toMatchObject({ kind: "operation" });
  });
});
