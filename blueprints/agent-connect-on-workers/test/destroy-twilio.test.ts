import { describe, expect, it } from "vitest";

import { createMemoryEnvironmentStore, parseEnvironment } from "../scripts/lib/environment-file";
import { parseDestroyArguments, runDestroy } from "../scripts/destroy-twilio";
import { runSetup } from "../scripts/setup-twilio";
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

const RESOURCE_VARIABLES = [
  "TWILIO_CONVERSATION_CONFIGURATION_ID",
  "CONVERSATION_INTELLIGENCE_CONFIGURATION_ID",
  "MEMORY_STORE_ID",
  "TWILIO_API_KEY",
  "TWILIO_API_SECRET",
  "TWILIO_WEBHOOK_SIGNING_KEY_ID",
  "TWILIO_WEBHOOK_SIGNING_SECRET",
  "TWILIO_WEBHOOK_SIGNING_SETTING_ID",
  "TWILIO_WEBHOOK_SIGNING_RULE_ID",
];

/** Runs the real setup against the fake API and returns the resulting .env text. */
const environmentAfterSetup = async (): Promise<string> => {
  const store = createMemoryEnvironmentStore(FILLED_SECTION_ONE);
  const fake = createFakeHttp(successfulSetupRoutes());
  await runSetup([], { store, http: fake.http, write: () => undefined, processEnvironment: {}, pollOptions: noWait });
  return store.text();
};

const deleteAll: Route = (request) => (request.method === "DELETE" ? { status: 204, body: null } : undefined);

const tearDown = (environmentText: string, routes: readonly Route[], answer = true, processEnvironment: Record<string, string> = {}) => {
  const store = createMemoryEnvironmentStore(environmentText);
  const fake = createFakeHttp(routes);
  const output = collectLines();
  const questions: string[] = [];
  const run = (argumentList: readonly string[]) =>
    runDestroy(argumentList, {
      store,
      http: fake.http,
      write: output.write,
      processEnvironment,
      pollOptions: noWait,
      confirm: async (question) => {
        questions.push(question);
        return answer;
      },
    });
  return { store, fake, output, questions, run, values: () => parseEnvironment(store.text()) };
};

describe("destroy-twilio argument parsing", () => {
  it("reads --dry-run and --yes and rejects anything else", () => {
    expect(parseDestroyArguments(["--dry-run", "--yes"])).toEqual({ ok: true, value: { dryRun: true, assumeYes: true } });
    expect(parseDestroyArguments(["--force"]).ok).toBe(false);
  });
});

describe("destroy-twilio removes what setup created", () => {
  it("deletes every resource setup created, in dependency order, and clears every id", async () => {
    const { run, fake, values } = tearDown(await environmentAfterSetup(), [deleteAll]);
    expect(await run([])).toBe(0);
    expect(fake.requests.map((request) => `${request.method} ${request.url}`)).toEqual([
      "DELETE https://conversations.twilio.com/v2/ControlPlane/Configurations/conv_configuration_fake0001",
      "DELETE https://intelligence.twilio.com/v3/ControlPlane/Configurations/intelligence_configuration_fake0001",
      "DELETE https://memory.twilio.com/v1/ControlPlane/Stores/mem_store_fake0001",
      `DELETE https://webhooks.twilio.com/v1/Webhooks/Rules/${FAKE_SIGNING_RULE_ID}`,
      `DELETE https://webhooks.twilio.com/v1/Webhooks/Settings/${FAKE_SIGNING_SETTING_ID}`,
      `DELETE https://webhooks.twilio.com/v1/Webhooks/SharedKeys/${FAKE_SIGNING_KEY_ID}`,
      `DELETE https://api.twilio.com/2010-04-01/Accounts/AC${"0".repeat(32)}/Keys/${FAKE_API_KEY_SID}.json`,
    ]);
    for (const variable of RESOURCE_VARIABLES) expect(values()[variable], variable).toBe("");
  });

  it("deletes with the API key, and uses the auth token only to delete the API key itself", async () => {
    const { run, fake } = tearDown(await environmentAfterSetup(), [deleteAll]);
    expect(await run(["--yes"])).toBe(0);
    const keyDeletion = fake.requests.at(-1);
    expect(keyDeletion?.url).toMatch(/\/Keys\/SK0+\.json$/);
    expect(keyDeletion?.credentials.password).toBe(FAKE_AUTH_TOKEN);
    for (const request of fake.requests.slice(0, -1)) expect(request.credentials.password, request.url).toBe(FAKE_API_SECRET);
  });

  it("deletes the signing rule, waits for its Operation, then the setting and the key", async () => {
    const { run, fake, values } = tearDown(await environmentAfterSetup(), [...signingRoutes(), deleteAll]);
    expect(await run(["--yes"])).toBe(0);
    expect(fake.requests.filter((request) => request.url.includes("webhooks.twilio.com")).map((request) => `${request.method} ${request.url.replace(/\/[^/]+$/, "/{id}")}`)).toEqual([
      "DELETE https://webhooks.twilio.com/v1/Webhooks/Rules/{id}",
      "GET https://webhooks.twilio.com/v1/Webhooks/Operations/{id}",
      "DELETE https://webhooks.twilio.com/v1/Webhooks/Settings/{id}",
      "DELETE https://webhooks.twilio.com/v1/Webhooks/SharedKeys/{id}",
    ]);
    expect(values()["TWILIO_WEBHOOK_SIGNING_SECRET"]).toBe("");
  });

  it("is idempotent: with nothing in .env it sends no request", async () => {
    const { run, fake, output } = tearDown(FILLED_SECTION_ONE, [deleteAll]);
    expect(await run([])).toBe(0);
    expect(fake.requests).toHaveLength(0);
    expect(output.lines.join("\n")).toMatch(/Nothing to destroy/);
  });

  it("treats a resource that is already gone as deleted", async () => {
    const gone: Route = (request) => (request.method === "DELETE" ? { status: 404, body: null } : undefined);
    const { run, values } = tearDown(await environmentAfterSetup(), [gone]);
    expect(await run([])).toBe(0);
    for (const variable of RESOURCE_VARIABLES) expect(values()[variable], variable).toBe("");
  });

  it("keeps the id of a resource it could not delete and exits 1", async () => {
    const memoryFails = route("DELETE", /memory\.twilio\.com/, { status: 500, body: null });
    const { run, values } = tearDown(await environmentAfterSetup(), [memoryFails, deleteAll]);
    expect(await run([])).toBe(1);
    expect(values()["MEMORY_STORE_ID"]).toBe("mem_store_fake0001");
    expect(values()["TWILIO_CONVERSATION_CONFIGURATION_ID"]).toBe("");
    expect(values()["TWILIO_API_KEY"]).toBe("");
  });

  it("asks first, and deletes nothing when the answer is no", async () => {
    const { run, fake, questions } = tearDown(await environmentAfterSetup(), [deleteAll], false);
    expect(await run([])).toBe(0);
    expect(questions).toHaveLength(1);
    expect(fake.requests).toHaveLength(0);
  });

  it("skips the question with --yes and sends nothing with --dry-run", async () => {
    const withYes = tearDown(await environmentAfterSetup(), [deleteAll], false);
    expect(await withYes.run(["--yes"])).toBe(0);
    expect(withYes.questions).toHaveLength(0);
    expect(withYes.fake.requests).toHaveLength(7);

    const dryRun = tearDown(await environmentAfterSetup(), [deleteAll]);
    expect(await dryRun.run(["--dry-run"])).toBe(0);
    expect(dryRun.fake.requests).toHaveLength(0);
  });

  it("refuses to run in CI", async () => {
    const { run, fake } = tearDown(await environmentAfterSetup(), [deleteAll], true, { CI: "true" });
    expect(await run(["--yes"])).toBe(1);
    expect(fake.requests).toHaveLength(0);
  });

  it("never prints the auth token, the API key, or the API secret", async () => {
    const { run, output } = tearDown(await environmentAfterSetup(), [deleteAll]);
    await run([]);
    const printed = output.lines.join("\n");
    for (const secret of [FAKE_AUTH_TOKEN, FAKE_API_SECRET, FAKE_API_KEY_SID, FAKE_SIGNING_SECRET]) expect(printed).not.toContain(secret);
  });
});
