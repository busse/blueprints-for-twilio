// The tenant memory isolation proof (make prove-tenant-memory), against a
// fake Conversation Memory service. No database, Worker, or Twilio account is
// involved. The dry run sends nothing, isolated stores pass and are left as
// they were found, a store that leaks fails loudly and is still cleaned up,
// and a failed cleanup names what's left.
import { describe, expect, it } from "vitest";

import { CONTACT_TRAIT_GROUP, createFakeMemory, type FakeMemoryHttp } from "../fakes/memory-data-plane";
import { ASHGROVE, FAKE_ACCOUNT_SID, JUNIPER_ROW } from "../fakes/values";
import { EXIT_ISOLATED, EXIT_LEAK, EXIT_NOT_PROVEN } from "../scripts/memory-isolation-proof";
import { configuredFirms, parseEnvironment, runProve, type ProveDependencies } from "../scripts/prove-tenant-memory";

const API_KEY = `SK${"1".repeat(32)}`;
const API_SECRET = "fake-api-secret-for-the-memory-proof";

const ENVIRONMENT = [
  `TWILIO_ACCOUNT_SID=${FAKE_ACCOUNT_SID}`,
  `TWILIO_API_KEY=${API_KEY}`,
  `TWILIO_API_SECRET="${API_SECRET}"`,
  "# Section 3",
  `TWILIO_PHONE_NUMBER_JUNIPER_ROW=${JUNIPER_ROW.phoneNumber}`,
  `TWILIO_CONVERSATION_CONFIGURATION_ID_JUNIPER_ROW=${JUNIPER_ROW.configurationId}`,
  `TWILIO_CONVERSATION_CONFIGURATION_ID_ASHGROVE=${ASHGROVE.configurationId}`,
].join("\n");

/** The two firms' Conversation Orchestrator configurations, each naming its own store. */
const configurations: FakeMemoryHttp = async (url) => {
  const firm = [JUNIPER_ROW, ASHGROVE].find((candidate) => url.endsWith(`/v2/ControlPlane/Configurations/${candidate.configurationId}`));
  return firm === undefined
    ? { status: 404, text: async () => '{"message":"Not Found"}' }
    : { status: 200, text: async () => JSON.stringify({ id: firm.configurationId, memoryStoreId: firm.memoryStoreId }) };
};

const setUp = (environment = ENVIRONMENT) => {
  const memory = createFakeMemory({
    stores: { [JUNIPER_ROW.memoryStoreId]: [CONTACT_TRAIT_GROUP], [ASHGROVE.memoryStoreId]: [CONTACT_TRAIT_GROUP] },
    authorize: (authorization) => authorization === `Basic ${Buffer.from(`${API_KEY}:${API_SECRET}`).toString("base64")}`,
    otherHosts: configurations,
  });
  const lines: string[] = [];
  let markers = 0;
  const dependencies: ProveDependencies = {
    values: parseEnvironment(environment),
    http: memory.http,
    write: (line) => lines.push(line),
    wait: async () => undefined,
    now: () => new Date("2026-12-11T15:00:00Z"),
    randomMarker: () => `${(markers += 1)}`.padStart(16, "d"),
  };
  return { memory, dependencies, output: () => lines.join("\n") };
};

describe("make prove-tenant-memory", () => {
  it("finds each firm from its configuration id", () => {
    expect(configuredFirms(parseEnvironment(ENVIRONMENT))).toEqual([
      { slug: "juniper-row", configurationId: JUNIPER_ROW.configurationId },
      { slug: "ashgrove", configurationId: ASHGROVE.configurationId },
    ]);
  });

  it("prints the plan on a dry run and sends no request", async () => {
    const { memory, dependencies, output } = setUp();
    expect(await runProve({ real: false, firms: null }, dependencies)).toBe(EXIT_ISOLATED);
    expect(memory.calls).toEqual([]);
    expect(output()).toContain(`GET https://conversations.twilio.com/v2/ControlPlane/Configurations/${JUNIPER_ROW.configurationId}`);
    expect(output()).toContain("Nothing was sent. Run again with REAL=1");
    expect(output()).not.toContain(API_SECRET);
  });

  it("refuses to run with fewer than two firms", async () => {
    const { memory, dependencies, output } = setUp(ENVIRONMENT.split("\n").filter((line) => !line.includes("_ASHGROVE=")).join("\n"));
    expect(await runProve({ real: true, firms: null }, dependencies)).toBe(EXIT_NOT_PROVEN);
    expect(memory.calls).toEqual([]);
    expect(output()).toContain("Fewer than two firms have TWILIO_CONVERSATION_CONFIGURATION_ID_<FIRM> set in .env (1)");
  });

  it("passes when each store keeps to itself, and leaves nothing behind", async () => {
    const { memory, dependencies, output } = setUp();
    expect(await runProve({ real: true, firms: ["juniper-row", "ashgrove"] }, dependencies)).toBe(EXIT_ISOLATED);
    expect(output()).toContain("Result: isolated. All 20 reads through the other store returned nothing of the other firm's item.");
    expect(output()).toContain("The account is as the run found it.");
    expect(memory.remaining()).toEqual({ profiles: 0, observations: 0 });
    for (const secret of [API_KEY, API_SECRET, FAKE_ACCOUNT_SID, JUNIPER_ROW.phoneNumber]) expect(output()).not.toContain(secret);
  });

  it("fails loudly when one store returns the other's item, and still cleans up", async () => {
    const { memory, dependencies, output } = setUp();
    memory.leakAcrossStores = true;
    expect(await runProve({ real: true, firms: null }, dependencies)).toBe(EXIT_LEAK);
    expect(output()).toContain("[error] LEAK.");
    expect(output()).toMatch(/\[LEAK\] juniper-row's item through the ashgrove store, Retrieve Observation/);
    expect(memory.remaining()).toEqual({ profiles: 0, observations: 0 });
  });

  it("names what's left when cleanup fails", async () => {
    const { memory, dependencies, output } = setUp();
    memory.failingDeletes = true;
    expect(await runProve({ real: true, firms: null }, dependencies)).toBe(EXIT_NOT_PROVEN);
    expect(output()).toContain("[error] Cleanup did not finish. These items are still on the account:");
    expect(output()).toMatch(/ashgrove: profile mem_profile_\w+ in store mem_store_\w+/);
    expect(memory.remaining()).toEqual({ profiles: 2, observations: 2 });
  });
});
