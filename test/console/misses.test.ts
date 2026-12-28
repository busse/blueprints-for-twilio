// The Misses page: its view model from what misses_read returns, the page
// rendered through the console router with the fake client for each role,
// the navigation link, and the accessibility lint and product copy rules.
// test/stack/firm-records.test.ts runs misses_read and the page against the
// real local stack with two firms.
import { describe, expect, it } from "vitest";

import { PROSE_CHECKS, scanMarkdown } from "../../scripts/check-prose";
import { MISS_KINDS } from "../../src/domain/misses";
import { MISSES_PURPOSE } from "../../src/console/misses/pages";
import { MISSES_REFUSAL } from "../../src/console/misses/routes";
import {
  buildMisses,
  canReadMisses,
  missEvents,
  type MissesPayload,
  type MissHandoffRow,
  type MissReceiptRow,
} from "../../src/console/misses/view-models";
import type { FakeScope } from "./fake-client";
import { buildTables, fakeFor, HARBOR, HERON, NOW } from "./fixtures";
import { lintHtml } from "./accessibility";
import { consoleTestApp, escapeHtml, getPage, visibleText } from "./harness";

const HOUR = 3_600_000;
const ago = (hours: number): string => new Date(NOW.getTime() - hours * HOUR).toISOString();

const receipt = (overrides: Partial<MissReceiptRow> & { id: string; created_at: string }): MissReceiptRow => ({
  channel: "sms",
  outcome: "no_action",
  policyholder_id: "holder-ada",
  policyholder_name: "Ada Fernhollow",
  claim_number: "HR-2026-0101",
  signals: {},
  ...overrides,
});

const handoff = (overrides: Partial<MissHandoffRow> & { id: string; created_at: string }): MissHandoffRow => ({
  channel: "sms",
  status: "open",
  policyholder_id: "holder-ada",
  policyholder_name: "Ada Fernhollow",
  claim_number: "HR-2026-0101",
  ...overrides,
});

/** Five conversations in Harbor Ridge's zone, around NOW (December 14, 2026, 10:00am Eastern). */
const HARBOR_PAYLOAD: MissesPayload = {
  from: "2026-12-08",
  to: "2026-12-14",
  time_zone: HARBOR.timeZone,
  truncated: false,
  receipts: [
    // A text conversation: asked again twice, then handed off as unclear.
    receipt({ id: "r-ada-1", created_at: ago(5), signals: { unclear_turn: 1 } }),
    receipt({ id: "r-ada-2", created_at: ago(4.9), signals: { unclear_turn: 1, reply_replaced: 1 } }),
    receipt({ id: "r-ada-3", created_at: ago(4.8), outcome: "handed_to_person" }),
    // A call that passed its turn limit and reached the length cap, and did nothing.
    receipt({
      id: "r-bram-1",
      created_at: ago(30),
      channel: "voice",
      outcome: "abandoned",
      policyholder_id: "holder-bram",
      policyholder_name: "Bram Ollerby",
      claim_number: "HR-2026-0102",
      signals: { turn_too_slow: 2, call_time_limit: 1 },
    }),
    // A text conversation that confirmed, after the model did what the code reads.
    receipt({
      id: "r-cass-1",
      created_at: ago(50),
      outcome: "confirmed",
      policyholder_id: "holder-cass",
      policyholder_name: "Cass Merriweather",
      claim_number: "HR-2026-0103",
      signals: { code_reading_missed: 1 },
    }),
    // A text conversation that did nothing and closed politely: not a miss.
    receipt({
      id: "r-dell-1",
      created_at: ago(72),
      policyholder_id: "holder-dell",
      policyholder_name: "Dell Abernathy",
      claim_number: "HR-2026-0104",
      signals: { conversation_closed: 1 },
    }),
    // A text conversation that did nothing, 26 hours ago, and never closed: a miss.
    receipt({
      id: "r-esme-1",
      created_at: ago(26),
      policyholder_id: "holder-esme",
      policyholder_name: "Esme Tolliver",
      claim_number: "HR-2026-0105",
    }),
    // The same, 2 hours ago: it may go on, so not yet.
    receipt({
      id: "r-finn-1",
      created_at: ago(2),
      policyholder_id: "holder-finn",
      policyholder_name: "Finn Hallorway",
      claim_number: "HR-2026-0106",
    }),
    // Before the range: read only to keep conversations whole, never counted.
    receipt({
      id: "r-gale-1",
      created_at: ago(24 * 9),
      policyholder_id: "holder-gale",
      policyholder_name: "Gale Northcote",
      claim_number: "HR-2026-0107",
      signals: { unclear_turn: 3 },
    }),
  ],
  handoffs: [handoff({ id: "h-ada", created_at: ago(4.8) })],
};

const missesFunction = (payload: MissesPayload) => ({
  misses_read: (args: Record<string, unknown>, scope: FakeScope) => {
    if (args["p_firm_id"] !== scope.firmId || (scope.role !== "admin" && scope.role !== "supervisor")) {
      return { data: null, error: { code: "42501", message: "misses need an admin or a supervisor of this firm" } };
    }
    return { data: payload, error: null };
  },
});

const appFor = (key: string, payload: MissesPayload = HARBOR_PAYLOAD) =>
  consoleTestApp(fakeFor(HARBOR, key, buildTables(), { functions: missesFunction(payload) }));

const EMPTY: MissesPayload = { ...HARBOR_PAYLOAD, receipts: [], handoffs: [] };

describe("the misses view model", () => {
  it("counts each kind from the records, and nothing that isn't a miss", () => {
    const model = buildMisses(HARBOR_PAYLOAD, NOW);
    const counts = Object.fromEntries(model.totals.map((total) => [total.kind, total.count]));
    expect(counts).toEqual({
      unclear_handoff: 1,
      reply_replaced: 1,
      unclear_turn: 2,
      code_reading_missed: 1,
      ended_without_action: 2,
      turn_too_slow: 2,
      call_time_limit: 1,
    });
    expect(model.total).toBe(10);
    const conversations = Object.fromEntries(model.totals.map((total) => [total.kind, total.conversations]));
    expect(conversations["unclear_turn"]).toBe(1);
    expect(conversations["ended_without_action"]).toBe(2);
  });

  it("counts a conversation that did nothing only once it has ended without a closing", () => {
    const ended = buildMisses(HARBOR_PAYLOAD, NOW).sections.find((section) => section.kind === "ended_without_action");
    expect(ended?.entries.map((entry) => entry.policyholderName).sort()).toEqual(["Bram Ollerby", "Esme Tolliver"]);
  });

  it("counts by the firm's day, newest first, and leaves out days before the range", () => {
    const model = buildMisses(HARBOR_PAYLOAD, NOW);
    expect(model.days.map((day) => day.day)).toEqual(["2026-12-14", "2026-12-13", "2026-12-12"]);
    expect(model.days[0]).toMatchObject({ label: "December 14, 2026", total: 4 });
    expect(model.days[0]!.counts.unclear_turn).toBe(2);
    expect(model.days.reduce((sum, day) => sum + day.total, 0)).toBe(model.total);
    expect(JSON.stringify(model)).not.toContain("Gale Northcote");
  });

  it("links each miss to its conversation and a handoff to its row", () => {
    const model = buildMisses(HARBOR_PAYLOAD, NOW);
    const unclearHandoff = model.sections.find((section) => section.kind === "unclear_handoff")?.entries[0];
    expect(unclearHandoff).toMatchObject({
      conversationHref: "/console/conversations#conversation-r-ada-1",
      handoffHref: "/console/handoffs?status=open#handoff-h-ada",
      count: 1,
    });
    const asked = model.sections.find((section) => section.kind === "unclear_turn")?.entries[0];
    expect(asked).toMatchObject({ conversationHref: "/console/conversations#conversation-r-ada-1", handoffHref: null, count: 2 });
  });

  it("leaves out the conversation link once the Conversations page no longer lists it", () => {
    const later = new Date(NOW.getTime() + 40 * 24 * HOUR);
    const entry = buildMisses({ ...HARBOR_PAYLOAD, from: "2026-12-01", to: "2027-01-23" }, later).sections.find(
      (section) => section.kind === "unclear_turn",
    )?.entries[0];
    expect(entry?.conversationHref).toBeNull();
  });

  it("ignores a signal name or a count it doesn't know", () => {
    const odd: MissesPayload = {
      ...EMPTY,
      receipts: [receipt({ id: "r-odd", created_at: ago(1), outcome: "confirmed", signals: { said_hello: 4, unclear_turn: 0 } })],
    };
    expect(missEvents(odd, NOW)).toEqual([]);
  });

  it("holds no words from a conversation, only names, numbers, times, and counts", () => {
    const events = missEvents(HARBOR_PAYLOAD, NOW);
    for (const event of events) {
      expect(Object.keys(event).sort()).toEqual(
        ["at", "channel", "claimNumber", "conversationKey", "conversationStartedAt", "count", "day", "handoff", "kind", "policyholderName"].sort(),
      );
    }
    expect(new Set(events.map((event) => event.kind)).size).toBe(MISS_KINDS.length);
  });

  it("lets admins and supervisors read misses, and nobody else", () => {
    expect((["admin", "supervisor", "adjuster", "viewer", "agent"] as const).filter(canReadMisses)).toEqual(["admin", "supervisor"]);
  });
});

describe("the Misses page", () => {
  it("shows an admin and a supervisor the counts and the conversations behind them", async () => {
    for (const key of ["odessa", "milo"]) {
      const page = await getPage(appFor(key), "/console/conversations/misses?from=2026-12-08&to=2026-12-14");
      expect(page.status, key).toBe(200);
      const text = visibleText(page.html);
      expect(text, key).toContain(MISSES_PURPOSE);
      expect(text, key).toContain("Ada Fernhollow");
      expect(text, key).toContain("Handed off as unclear");
      expect(page.html, key).toContain('href="/console/conversations#conversation-r-ada-1"');
      expect(page.html, key).toContain('href="/console/handoffs?status=open#handoff-h-ada"');
      expect(page.html, key).toContain('<a href="/console/conversations/misses" aria-current="page">');
    }
  });

  it("asks the database for the reader's own firm and the range", async () => {
    const fake = fakeFor(HARBOR, "milo", buildTables(), { functions: missesFunction(HARBOR_PAYLOAD) });
    await getPage(consoleTestApp(fake), "/console/conversations/misses?from=2026-12-01&to=2026-12-14");
    expect(fake.calls.filter((call) => call.name === "misses_read")).toEqual([
      { name: "misses_read", args: { p_firm_id: HARBOR.id, p_from: "2026-12-01", p_to: "2026-12-14" } },
    ]);
  });

  it("refuses adjusters and viewers, and hides the tab from them", async () => {
    for (const key of ["corin", "wren"]) {
      const page = await getPage(appFor(key), "/console/conversations/misses");
      expect(page.status, key).toBe(403);
      expect(page.html, key).toContain(escapeHtml(MISSES_REFUSAL));
      expect(page.html, key).not.toContain("Ada Fernhollow");
      const today = await getPage(appFor(key), "/console/conversations");
      expect(today.html, key).not.toContain('href="/console/conversations/misses"');
    }
    const today = await getPage(appFor("milo"), "/console/conversations");
    expect(today.html).toContain('href="/console/conversations/misses"');
  });

  it("shows the database's refusal when it refuses a role the console let through", async () => {
    const refusing = consoleTestApp(
      fakeFor(HERON, "theo", buildTables(), {
        functions: { misses_read: () => ({ data: null, error: { code: "42501", message: "misses need an admin or a supervisor of this firm" } }) },
      }),
    );
    const page = await getPage(refusing, "/console/conversations/misses");
    expect(page.status).toBe(403);
    expect(page.html).toContain(escapeHtml(MISSES_REFUSAL));
  });

  it("explains a range it can't read and shows the default range", async () => {
    const page = await getPage(appFor("milo"), "/console/conversations/misses?from=2026-12-14&to=2026-12-01");
    expect(page.status).toBe(400);
    expect(page.html).toContain("The start date is after the end date.");
  });

  it("says when there are no misses", async () => {
    const page = await getPage(appFor("milo", EMPTY), "/console/conversations/misses");
    expect(page.status).toBe(200);
    expect(visibleText(page.html)).toContain("The assistant has no misses in this range.");
  });

  it("says when the range held more than the page reads", async () => {
    const page = await getPage(appFor("milo", { ...HARBOR_PAYLOAD, truncated: true }), "/console/conversations/misses");
    expect(visibleText(page.html)).toContain("Choose a shorter range to see every miss.");
  });
});

describe("the Misses page's markup and copy", () => {
  const pages = async () => [
    { path: "misses", html: (await getPage(appFor("milo"), "/console/conversations/misses?from=2026-12-08&to=2026-12-14")).html },
    { path: "misses, empty", html: (await getPage(appFor("odessa", EMPTY), "/console/conversations/misses")).html },
    { path: "misses, refused", html: (await getPage(appFor("wren"), "/console/conversations/misses")).html },
  ];

  it("pass the accessibility lint", async () => {
    for (const page of await pages()) expect(lintHtml(page.html), page.path).toEqual([]);
  });

  it("follow the product copy rules", async () => {
    const proseChecks = new Set(["Em dash", "Spaced en dash used as a dash", "Semicolon in prose", "Middle-dot chain", "Contrast slogan", "Avoid list", "Filler openers", "Exclamation points"]);
    expect(PROSE_CHECKS.filter((check) => proseChecks.has(check.name))).toHaveLength(proseChecks.size);
    for (const page of await pages()) {
      const text = visibleText(page.html);
      expect(scanMarkdown(page.path, text).filter((finding) => proseChecks.has(finding.check)), page.path).toEqual([]);
      expect(text, page.path).not.toMatch(/\b(click|tap)\b/i);
      for (const match of page.html.matchAll(/role="alert">([\s\S]*?)<\/p>/g)) {
        expect(visibleText(match[1] ?? ""), page.path).not.toMatch(/n't\b|'(re|ll|ve|d|m)\b/);
      }
    }
  });

  it("states its purpose in one sentence", () => {
    expect(MISSES_PURPOSE.split(/[.?!]\s/)).toHaveLength(1);
    expect(MISSES_PURPOSE).toMatch(/did not understand/);
    expect(MISSES_PURPOSE).toMatch(/stores nothing they said/);
    expect(MISSES_PURPOSE).toMatch(/changes nothing by itself/);
  });
});
