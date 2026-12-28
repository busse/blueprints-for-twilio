// Twilio refuses a Conversation Orchestrator configuration display name over
// 32 characters. These tests hold every name setup creates to that limit.
import { describe, expect, it } from "vitest";

import {
  PROJECT_NAME_MAXIMUM_LENGTH,
  RESOURCE_NAME_MAXIMUM_LENGTH,
  resourceNamesFor,
} from "../scripts/lib/configuration";
import { createMemoryEnvironmentStore, parseEnvironment } from "../scripts/lib/environment-file";
import { createOrchestratorConfiguration } from "../scripts/lib/twilio-api";
import { runSetup } from "../scripts/setup-twilio";
import {
  DISPLAY_NAME_TOO_LONG_MESSAGE,
  FAKE_API_KEY_SID,
  FAKE_API_SECRET,
  FAKE_PHONE_NUMBER,
  FAKE_PUBLIC_DOMAIN,
  FILLED_SECTION_ONE,
  collectLines,
  createFakeHttp,
  noWait,
  successfulSetupRoutes,
} from "./helpers/fake-twilio";

const setUp = (environmentText: string) => {
  const store = createMemoryEnvironmentStore(environmentText);
  const fake = createFakeHttp(successfulSetupRoutes());
  const output = collectLines();
  const run = (argumentList: readonly string[]) =>
    runSetup(argumentList, { store, http: fake.http, write: output.write, processEnvironment: {}, pollOptions: noWait });
  return { store, fake, run, printed: () => output.lines.join("\n"), values: () => parseEnvironment(store.text()) };
};

const withProjectName = (projectName: string): string =>
  FILLED_SECTION_ONE.replace("PROJECT_NAME=bramblewick", `PROJECT_NAME=${projectName}`);

const allNames = (projectName: string): string[] => Object.values(resourceNamesFor(projectName));

describe("resource names", () => {
  it("fit within 32 characters with the example project name", () => {
    expect(allNames("bramblewick")).toEqual([
      "bramblewick-api-key",
      "bramblewick-signing-key",
      "bramblewick-signing",
      "bramblewick-signing-rule",
      "bramblewick-memory",
      "bramblewick-intelligence",
      "bramblewick-orch",
    ]);
    for (const name of allNames("bramblewick")) {
      expect(name.length, name).toBeLessThanOrEqual(RESOURCE_NAME_MAXIMUM_LENGTH);
    }
  });

  it("reach exactly 32 characters at the longest project name allowed", () => {
    const lengths = allNames("p".repeat(PROJECT_NAME_MAXIMUM_LENGTH)).map((name) => name.length);
    expect(Math.max(...lengths)).toBe(RESOURCE_NAME_MAXIMUM_LENGTH);
  });
});

describe("the name length check before any request", () => {
  it("refuses an over-long project name and names each resource that is too long", async () => {
    const environmentText = withProjectName("bramblewick-bike-repairs");
    const { run, fake, store, printed } = setUp(environmentText);

    expect(await run([])).toBe(1);

    expect(fake.requests).toHaveLength(0);
    expect(store.text()).toBe(environmentText);
    expect(printed()).toContain(
      "PROJECT_NAME in .env does not look right. Expected letters, numbers, and hyphens, up to 19 characters.",
    );
    expect(printed()).toContain(
      "The Conversation Intelligence configuration name bramblewick-bike-repairs-intelligence is 37 characters. " +
        "Twilio allows 32. Shorten PROJECT_NAME to 19 characters or fewer, then run the target again.",
    );
    expect(printed()).not.toContain("bramblewick-bike-repairs-api-key is");
    expect(printed()).not.toContain("bramblewick-bike-repairs-memory is");
    expect(printed()).not.toContain("bramblewick-bike-repairs-orch is");
    expect(printed()).toContain("No request was sent.");
  });

  it("refuses the same way in a dry run", async () => {
    const { run, fake, printed } = setUp(withProjectName("bramblewick-bike-repairs"));
    expect(await run(["--dry-run"])).toBe(1);
    expect(fake.requests).toHaveLength(0);
    expect(printed()).toContain("bramblewick-bike-repairs-intelligence is 37 characters");
  });

  it("prints each name it would create with its length in a dry run", async () => {
    const { run, fake, printed } = setUp(FILLED_SECTION_ONE);
    expect(await run(["--dry-run"])).toBe(0);
    expect(fake.requests).toHaveLength(0);
    expect(printed()).toContain("would run, name it bramblewick-orch (16 characters)");
    expect(printed()).toContain("would run, name it bramblewick-intelligence (24 characters)");
  });
});

describe("a rerun with some ids saved", () => {
  it("creates only the missing resource, under the new name, and keeps the saved ids", async () => {
    const savedEarlier = FILLED_SECTION_ONE.replace("TWILIO_API_KEY=", `TWILIO_API_KEY=${FAKE_API_KEY_SID}`)
      .replace("TWILIO_API_SECRET=", `TWILIO_API_SECRET=${FAKE_API_SECRET}`)
      .replace("MEMORY_STORE_ID=", "MEMORY_STORE_ID=mem_store_earlier01")
      .replace("TWILIO_WEBHOOK_SIGNING_KEY_ID=", "TWILIO_WEBHOOK_SIGNING_KEY_ID=webhooks_sharedkey_earlier01")
      .replace("TWILIO_WEBHOOK_SIGNING_SECRET=", "TWILIO_WEBHOOK_SIGNING_SECRET=fake-earlier-signing-secret")
      .replace("TWILIO_WEBHOOK_SIGNING_SETTING_ID=", "TWILIO_WEBHOOK_SIGNING_SETTING_ID=webhooks_setting_earlier01")
      .replace("TWILIO_WEBHOOK_SIGNING_RULE_ID=", "TWILIO_WEBHOOK_SIGNING_RULE_ID=webhooks_rule_earlier01")
      .replace(
        "CONVERSATION_INTELLIGENCE_CONFIGURATION_ID=",
        "CONVERSATION_INTELLIGENCE_CONFIGURATION_ID=intelligence_configuration_earlier01",
      );
    const { run, fake, values } = setUp(savedEarlier);

    expect(await run([])).toBe(0);

    const creates = fake.requests.filter((request) => request.method === "POST");
    expect(creates.map((request) => new URL(request.url).hostname)).toEqual(["conversations.twilio.com"]);
    expect(creates[0]?.json).toMatchObject({ displayName: "bramblewick-orch", memoryStoreId: "mem_store_earlier01" });
    expect(values()).toMatchObject({
      TWILIO_API_KEY: FAKE_API_KEY_SID,
      MEMORY_STORE_ID: "mem_store_earlier01",
      CONVERSATION_INTELLIGENCE_CONFIGURATION_ID: "intelligence_configuration_earlier01",
      TWILIO_CONVERSATION_CONFIGURATION_ID: "conv_configuration_fake0001",
    });
  });
});

describe("the fake Conversation Orchestrator configuration create", () => {
  it("refuses a display name over 32 characters with Twilio's text", async () => {
    const fake = createFakeHttp(successfulSetupRoutes());
    const links = {
      memoryStoreId: "mem_store_fake0001",
      intelligenceConfigurationId: "intelligence_configuration_fake0001",
      phoneNumber: FAKE_PHONE_NUMBER,
      statusCallbackUrl: `https://${FAKE_PUBLIC_DOMAIN}/webhook`,
    };
    const credentials = { username: FAKE_API_KEY_SID, password: FAKE_API_SECRET };
    await expect(
      createOrchestratorConfiguration(fake.http, credentials, "p".repeat(28), links, noWait),
    ).rejects.toThrow(DISPLAY_NAME_TOO_LONG_MESSAGE);
  });
});
