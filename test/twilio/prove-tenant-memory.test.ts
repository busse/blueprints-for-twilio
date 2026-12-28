// make prove-tenant-memory against the repo's fake Twilio API, with the fake
// Conversation Memory data plane in front of it: the dry run sends nothing,
// a run on isolated stores passes and leaves nothing behind, a store that
// leaks fails loudly and still cleans up, and a failed cleanup says what's
// left. The blueprint's copies of the proof and the fake must stay identical.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { memoryStoreKey } from "../../scripts/twilio/firms";
import {
  EXIT_ISOLATED,
  EXIT_LEAK,
  EXIT_NOT_PROVEN,
  PROOF_SOURCE,
  classifyById,
  classifyBySearch,
  identifierTraitOf,
  maskForOutput,
  plannedCalls,
} from "../../scripts/twilio/memory-isolation-proof";
import { chooseFirms, main, runProveTenantMemory, type ProveDependencies } from "../../scripts/twilio/prove-tenant-memory";
import { CONTACT_TRAIT_GROUP, createFakeMemory, type FakeMemory } from "./fake-memory-data-plane";
import { BROUGHT_API_KEY_SECRET, BROUGHT_API_KEY_SID, FAKE_ACCOUNT_SID, FAKE_PHONE_NUMBERS, FIRMS, createFakeTwilio, createTemporaryEnvironment } from "./fake-twilio";

const STORE_A = `mem_store_0${"a".repeat(25)}`;
const STORE_B = `mem_store_0${"b".repeat(25)}`;
const [FIRM_A, FIRM_B] = FIRMS;

const STORES = {
  [memoryStoreKey(FIRM_A)]: STORE_A,
  [memoryStoreKey(FIRM_B)]: STORE_B,
};

const setUp = (environment: Record<string, string> = STORES, traitGroups: unknown[] = [CONTACT_TRAIT_GROUP]) => {
  const twilio = createFakeTwilio();
  twilio.addBroughtApiKey();
  const expected = `Basic ${Buffer.from(`${BROUGHT_API_KEY_SID}:${BROUGHT_API_KEY_SECRET}`).toString("base64")}`;
  const memory = createFakeMemory({
    stores: { [STORE_A]: traitGroups, [STORE_B]: traitGroups },
    authorize: (authorization) => authorization === expected,
    otherHosts: twilio.http,
  });
  const path = createTemporaryEnvironment({ TWILIO_API_KEY: BROUGHT_API_KEY_SID, TWILIO_API_SECRET: BROUGHT_API_KEY_SECRET, ...environment });
  const lines: string[] = [];
  let markers = 0;
  const dependencies: ProveDependencies = {
    http: memory.http,
    wait: async () => undefined,
    write: (line) => lines.push(line),
    environmentPath: path,
    firms: FIRMS,
    now: () => new Date("2026-12-11T15:00:00Z"),
    randomMarker: () => {
      markers += 1;
      return `${markers}`.padStart(16, "c");
    },
  };
  return { memory, dependencies, output: () => lines.join("\n"), lines };
};

const sentPaths = (memory: FakeMemory): string[] => memory.calls.map((call) => `${call.method} ${new URL(call.url).pathname}`);

const expectNoSecretsIn = (text: string): void => {
  expect(text).not.toContain(BROUGHT_API_KEY_SECRET);
  expect(text).not.toContain(BROUGHT_API_KEY_SID);
  expect(text).not.toContain(FAKE_ACCOUNT_SID);
  for (const phoneNumber of Object.values(FAKE_PHONE_NUMBERS)) expect(text).not.toContain(phoneNumber);
};

describe("make prove-tenant-memory", () => {
  it("prints the plan on a dry run and sends no request", async () => {
    const { memory, dependencies, output } = setUp();
    expect(await runProveTenantMemory({ real: false, firms: null }, dependencies)).toBe(EXIT_ISOLATED);
    expect(memory.calls).toEqual([]);
    for (const call of plannedCalls([{ slug: FIRM_A, storeId: STORE_A }, { slug: FIRM_B, storeId: STORE_B }])) expect(output()).toContain(call);
    expect(output()).toContain("Nothing was sent. Run again with REAL=1");
    expect(output()).toContain("$0.028");
    expectNoSecretsIn(output());
  });

  it("refuses to run when fewer than two firms have stores", async () => {
    const { memory, dependencies, output } = setUp({ [memoryStoreKey(FIRM_A)]: STORE_A });
    expect(await runProveTenantMemory({ real: true, firms: null }, dependencies)).toBe(EXIT_NOT_PROVEN);
    expect(memory.calls).toEqual([]);
    expect(output()).toContain("Fewer than two firms have a Conversation Memory store in .env (1 of 4)");
  });

  it("refuses a real run without the API key, and never falls back to the auth token", async () => {
    const { memory, dependencies, output } = setUp({ ...STORES, TWILIO_API_KEY: "", TWILIO_API_SECRET: "" });
    expect(await runProveTenantMemory({ real: true, firms: null }, dependencies)).toBe(EXIT_NOT_PROVEN);
    expect(memory.calls).toEqual([]);
    expect(output()).toContain("TWILIO_API_KEY and TWILIO_API_SECRET must both be set");
  });

  it("passes on isolated stores, with every read through the other store not found, and deletes everything it wrote", async () => {
    const { memory, dependencies, output } = setUp();
    expect(await runProveTenantMemory({ real: true, firms: null }, dependencies)).toBe(EXIT_ISOLATED);
    expect(output()).toContain("Result: isolated. All 20 reads through the other store returned nothing of the other firm's item.");
    expect(output()).toContain("The account is as the run found it.");
    expect(output()).not.toMatch(/\[(LEAK|not proven)\]/);
    expect(memory.remaining()).toEqual({ profiles: 0, observations: 0 });
    expect(memory.profiles.size).toBe(2);

    // Each written item is synthetic, labeled, and carries its own marker.
    const written = memory.calls.filter((call) => call.method === "POST" && call.url.endsWith("/Observations"));
    expect(written).toHaveLength(2);
    for (const call of written) {
      const observation = (JSON.parse(call.body ?? "{}") as { observations: { content: string; source: string }[] }).observations[0];
      expect(observation?.source).toBe(PROOF_SOURCE);
      expect(observation?.content).toMatch(/^Synthetic test item c{15}[12] from the tenant memory isolation proof/);
    }
    const profiles = memory.calls.filter((call) => call.method === "POST" && /\/Profiles$/.test(call.url));
    expect(profiles.map((call) => JSON.parse(call.body ?? "{}"))).toEqual([
      { traits: { Contact: { email: "isolation-proof-ccccccccccccccc1@example.com" } } },
      { traits: { Contact: { email: "isolation-proof-ccccccccccccccc2@example.com" } } },
    ]);

    // Every call went to memory.twilio.com with the API key, and the reads through the other store used the other store's path.
    expect(memory.calls.every((call) => new URL(call.url).hostname === "memory.twilio.com")).toBe(true);
    const [profileA, profileB] = [...memory.profiles.values()];
    const crossReads = sentPaths(memory).filter(
      (path) => (path.includes(STORE_B) && path.includes(profileA?.id ?? "-")) || (path.includes(STORE_A) && path.includes(profileB?.id ?? "-")),
    );
    expect(crossReads).toHaveLength(16);
    expectNoSecretsIn(output());
  });

  it("sends the calls the dry run lists, in the same order", async () => {
    const { memory, dependencies } = setUp();
    expect(await runProveTenantMemory({ real: true, firms: null }, dependencies)).toBe(EXIT_ISOLATED);
    const placeholders = new Map<string, string>();
    for (const [index, profile] of [...memory.profiles.values()].entries()) {
      const slug = index === 0 ? FIRM_A : FIRM_B;
      placeholders.set(profile.id, `<${slug} profile>`);
      for (const observation of profile.observations.values()) placeholders.set(observation.id, `<${slug} observation>`);
    }
    const collapse = (calls: string[]): string[] => calls.filter((call, index) => call !== calls[index - 1]);
    const sent = memory.calls.map((call) => {
      const url = new URL(call.url);
      const path = [...placeholders].reduce((text, [id, placeholder]) => text.split(id).join(placeholder), decodeURIComponent(url.pathname + url.search));
      return `${call.method} ${path}`;
    });
    const planned = plannedCalls([{ slug: FIRM_A, storeId: STORE_A }, { slug: FIRM_B, storeId: STORE_B }]).map((call) => call.split(" (")[0] ?? "");
    expect(collapse(sent)).toEqual(collapse(planned));
  });

  it("fails loudly when a store returns another firm's item, and still deletes everything", async () => {
    const { memory, dependencies, output } = setUp();
    memory.leakAcrossStores = true;
    expect(await runProveTenantMemory({ real: true, firms: null }, dependencies)).toBe(EXIT_LEAK);
    expect(output()).toContain("[error] LEAK.");
    expect(output()).toMatch(/\[LEAK\] harbor-ridge's item through the blue-heron store, Retrieve Observation/);
    expect(output()).toMatch(/\[LEAK\] blue-heron's item through the harbor-ridge store, Retrieve Memories \(recall\)/);
    expect(output()).toContain("The account is as the run found it.");
    expect(memory.remaining()).toEqual({ profiles: 0, observations: 0 });
  });

  it("says what's left on the account when cleanup fails", async () => {
    const { memory, dependencies, output } = setUp();
    memory.failingDeletes = true;
    expect(await runProveTenantMemory({ real: true, firms: null }, dependencies)).toBe(EXIT_NOT_PROVEN);
    expect(output()).toContain("Result: isolated.");
    expect(output()).toContain("[error] Cleanup did not finish. These items are still on the account:");
    expect(output()).toMatch(/harbor-ridge: observation mem_observation_\w+ on profile mem_profile_\w+ in store mem_store_\w+\. Delete it with DELETE https:\/\/memory\.twilio\.com\//);
    expect(output()).toMatch(/blue-heron: profile mem_profile_\w+ in store mem_store_\w+ \(identifier isolation-proof-c{15}2@example\.com\)/);
    expect(memory.remaining()).toEqual({ profiles: 2, observations: 2 });
  });

  it("stops before writing when a store promotes no identifier but a phone number", async () => {
    const phoneOnly = { displayName: "Contact", version: 1, traits: { phone: { dataType: "STRING", idTypePromotion: "phone" } } };
    const { memory, dependencies, output } = setUp(STORES, [phoneOnly]);
    expect(await runProveTenantMemory({ real: true, firms: null }, dependencies)).toBe(EXIT_NOT_PROVEN);
    expect(memory.calls.filter((call) => call.method !== "GET")).toEqual([]);
    expect(output()).toContain("promotes no trait to an identifier other than a phone number");
    expect(output()).toContain("harbor-ridge: nothing was written.");
  });

  it("deletes the profiles and says so when a written observation is never listed", async () => {
    const { memory, dependencies, output } = setUp();
    memory.pollsBeforeListed = 1_000;
    expect(await runProveTenantMemory({ real: true, firms: null }, { ...dependencies, settleBudgetMilliseconds: 15_000 })).toBe(EXIT_NOT_PROVEN);
    expect(output()).toContain("Result: not proven. The harbor-ridge observation wasn't listed through its own store after 15 seconds.");
    expect(output()).toContain("harbor-ridge: the observation written to profile");
    expect(output()).toContain("was never listed, so it couldn't be deleted by id.");
    expect(memory.remaining()).toEqual({ profiles: 0, observations: 0 });
  });

  it("finds a profile whose Create Profile answer was lost, and deletes it", async () => {
    const { memory, dependencies, output } = setUp();
    const http = memory.http;
    let dropped = false;
    const dropping: ProveDependencies = {
      ...dependencies,
      http: async (url, request) => {
        const response = await http(url, request);
        if (!dropped && request.method === "POST" && /\/Profiles$/.test(url)) {
          dropped = true;
          throw new Error("socket hang up");
        }
        return response;
      },
    };
    expect(await runProveTenantMemory({ real: true, firms: null }, dropping)).toBe(EXIT_NOT_PROVEN);
    expect(output()).toContain("Create Profile in the harbor-ridge store failed (socket hang up)");
    expect(memory.profiles.size).toBe(1);
    expect(memory.remaining()).toEqual({ profiles: 0, observations: 0 });
  });

  it("goes straight to cleanup after Ctrl-C", async () => {
    const { memory, dependencies, output } = setUp();
    let stop = false;
    const http = memory.http;
    const stopping: ProveDependencies = {
      ...dependencies,
      http: async (url, request) => {
        if (request.method === "POST" && url.endsWith("/Observations")) stop = true;
        return http(url, request);
      },
      stopRequested: () => stop,
    };
    expect(await runProveTenantMemory({ real: true, firms: null }, stopping)).toBe(EXIT_NOT_PROVEN);
    expect(output()).toContain("Stopped by Ctrl-C. Cleanup.");
    expect(memory.remaining()).toEqual({ profiles: 0, observations: 0 });
  });

  it("uses the two firms --firms names, and refuses a firm without a store", () => {
    const values = new Map([[memoryStoreKey(FIRM_A), STORE_A], [memoryStoreKey("corrowind"), STORE_B]]);
    expect(chooseFirms(values, FIRMS, ["corrowind", FIRM_A]).firms).toEqual([{ slug: "corrowind", storeId: STORE_B }, { slug: FIRM_A, storeId: STORE_A }]);
    expect(chooseFirms(values, FIRMS, [FIRM_A, "blue-heron"]).problems).toEqual(["TWILIO_MEMORY_STORE_ID_BLUE_HERON is empty, so blue-heron has no store to prove."]);
    expect(chooseFirms(values, FIRMS, [FIRM_A]).problems).toContain("--firms needs exactly two firm slugs, separated by a comma.");
  });

  it("rejects an unknown argument before any request", async () => {
    expect(await main(["--sideways"])).toBe(EXIT_NOT_PROVEN);
  });
});

describe("the proof's rules", () => {
  const foreign = ["ccccccccccccccc1", "mem_observation_01"];

  it("counts only a not-found, a 403, or a search without the item as a pass", () => {
    expect(classifyById(404, "{}", foreign)).toBe("not-found");
    expect(classifyById(403, "{}", foreign)).toBe("refused");
    expect(classifyById(400, "{}", foreign)).toBe("unanswered");
    expect(classifyById(308, "{}", foreign)).toBe("unanswered");
    expect(classifyById(200, '{"observations":[]}', foreign)).toBe("answered");
    expect(classifyById(200, '{"content":"ccccccccccccccc1"}', foreign)).toBe("leak");
    expect(classifyById(404, '{"message":"mem_observation_01 not found"}', foreign)).toBe("not-found");
    expect(classifyBySearch(200, '{"profiles":[]}', foreign)).toBe("absent");
    expect(classifyBySearch(200, '{"profiles":["mem_observation_01"]}', foreign)).toBe("leak");
    expect(classifyBySearch(null, "", foreign)).toBe("unanswered");
  });

  it("prefers an email identifier and never picks a phone number", () => {
    expect(identifierTraitOf([CONTACT_TRAIT_GROUP])).toEqual({ traitGroup: "Contact", trait: "email", idType: "email" });
    expect(identifierTraitOf([{ displayName: "Account", traits: { number: { dataType: "STRING", idTypePromotion: "external_id" } } }])).toEqual({
      traitGroup: "Account",
      trait: "number",
      idType: "external_id",
    });
    expect(identifierTraitOf([{ displayName: "Contact", traits: { phone: { idTypePromotion: "phone" }, chat: { idTypePromotion: "whatsapp" } } }])).toBeNull();
  });

  it("masks secrets, account ids past their last 4 characters, and phone numbers", () => {
    const masked = maskForOutput(`key topsecretvalue account ${FAKE_ACCOUNT_SID} from +15555550101 or 555-555-0101`, ["topsecretvalue"]);
    expect(masked).toBe("key [redacted] account AC...0000 from [phone number] or [phone number]");
  });
});

describe("the blueprint's copies", () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const pairs = [
    ["scripts/twilio/memory-isolation-proof.ts", "blueprints/multi-tenant-agent-connect/scripts/memory-isolation-proof.ts"],
    ["test/twilio/fake-memory-data-plane.ts", "blueprints/multi-tenant-agent-connect/fakes/memory-data-plane.ts"],
  ] as const;

  it.each(pairs)("%s matches the blueprint's copy", (source, copy) => {
    expect(readFileSync(join(root, copy), "utf8")).toBe(readFileSync(join(root, source), "utf8"));
  });
});
