// The blueprint's claim, against a real D1 database (SQLite in Miniflare,
// the engine D1 runs on Cloudflare). Five recorded conversations from
// fixtures/recorded-conversations.json are written as receipts, and every
// expected figure below was worked out by hand from the price list in
// src/prices.ts. The working is in the comments.
//
// Prices, in micro-dollars: input 100,000 and output 500,000 per million
// tokens, SMS 8,300 a segment each way, Conversation Orchestrator 200 per
// 1,000 characters, and 7,000 a Conversation Memory recall. Version
// 2026-12-11 adds cache reads at 10,000 and cache writes at 125,000 per
// million tokens. Version 2026-12-10 has no cache lines.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { blueprintRoot, openDatabase } from "../local/database";
import type { ConversationUsage } from "../src/costs";
import type { ConversationTiming } from "../src/meter";
import type { Outcome } from "../src/outcomes";
import { priceListVersion } from "../src/prices";
import { readReceipts, recordReceipt, type StoredReceipt } from "../src/receipts";
import { costReport } from "../src/report";

type Recorded = { conversationId: string; appointmentId: string | null; outcome: Outcome; timing: ConversationTiming; usage: ConversationUsage };

const fixture = JSON.parse(readFileSync(join(blueprintRoot, "fixtures/recorded-conversations.json"), "utf8")) as { conversations: Recorded[] };
const PERIOD = { fromInclusive: "2026-12-11T00:00:00.000Z", toExclusive: "2026-12-12T00:00:00.000Z" };

let database: D1Database;
let close: () => Promise<void>;
let receipts: StoredReceipt[];

beforeAll(async () => {
  ({ database, close } = await openDatabase({ persist: false }));
  for (const conversation of fixture.conversations) {
    await recordReceipt(database, { conversationId: conversation.conversationId, appointmentId: conversation.appointmentId, outcome: conversation.outcome, metered: { usage: conversation.usage, timing: conversation.timing } });
  }
  receipts = await readReceipts(database, PERIOD);
});

afterAll(async () => {
  await close?.();
});

const rowsAsStored = async () => (await database.prepare("SELECT * FROM receipts ORDER BY conversation_id").all()).results;

describe("claim: every conversation has a priced receipt, and cost per outcome adds up from them", () => {
  it("prices each recorded conversation to the micro-dollar under the version in effect when it ended", () => {
    // 1: input 1,200 uncached = 120, cache reads 2,400 = 24, cache writes 600 = 75, output 180 = 90,
    //    2 segments each way = 33,200, 410 characters = 82, 1 recall = 7,000. Total 40,591.
    // 2: 300 + 25 + 62.5 rounded up to 63 + 150 + 49,800 + 124 + 7,000 = 57,462.
    // 3: 0 + 0 + 187.5 rounded up to 188 + 30 + 16,600 + 30 + 7,000 = 23,848.
    // 4: cache not reported, so all 900 input tokens at the input price = 90, + 20 + 16,600 + 19 + 0 = 16,729. Partial.
    // 5: 80 + 30 + 0 + 75 + 16,600 out + inbound not measured + 76 + 7,000 = 23,861. Partial.
    expect(receipts.map((receipt) => [receipt.recorded.version, receipt.recorded.totalMicroUsd, receipt.recorded.partial])).toEqual([
      ["2026-12-11", 40_591, false],
      ["2026-12-11", 57_462, false],
      ["2026-12-11", 23_848, false],
      ["2026-12-11", 16_729, true],
      ["2026-12-11", 23_861, true],
    ]);
  });

  it("totals the receipts to a known figure, and cost per saved appointment from it", () => {
    const report = costReport(receipts);
    // 40,591 + 57,462 + 23,848 + 16,729 + 23,861 = 162,491.
    expect(report.totalMicroUsd).toBe(162_491);
    expect(report.conversations).toBe(5);
    expect(report.partialConversations).toBe(2);
    // Saved: 1 (confirmed), 2 (rescheduled), 5 (confirmed). 40,591 + 57,462 + 23,861 = 121,914.
    expect(report.successes).toBe(3);
    expect(report.costOfSuccessfulConversationsMicroUsd).toBe(121_914);
    // 121,914 / 3 = 40,638. 162,491 / 3 = 54,163.67, so 54,164.
    expect(report.costPerSuccessMicroUsd).toBe(40_638);
    expect(report.fullyLoadedCostPerSuccessMicroUsd).toBe(54_164);
    expect(report.byOutcome).toEqual({
      confirmed: { conversations: 2, totalMicroUsd: 64_452 },
      rescheduled: { conversations: 1, totalMicroUsd: 57_462 },
      cancelled: { conversations: 0, totalMicroUsd: 0 },
      handed_to_person: { conversations: 1, totalMicroUsd: 23_848 },
      no_action: { conversations: 1, totalMicroUsd: 16_729 },
    });
  });

  it("marks a receipt with a missing figure partial, and never prices the missing figure as 0", async () => {
    const fifth = receipts[4]!;
    expect(fifth.usage.inboundSegments).toBeNull();
    const stored = (await database.prepare("SELECT inbound_segments, cost_partial, cost_lines FROM receipts WHERE conversation_id = ?").bind(fifth.conversationId).first()) as { inbound_segments: number | null; cost_partial: number; cost_lines: string };
    expect(stored.inbound_segments).toBeNull();
    expect(stored.cost_partial).toBe(1);
    const inbound = (JSON.parse(stored.cost_lines) as { item: string; status: string; quantity: number | null }[]).find((line) => line.item === "sms_inbound_segment");
    expect(inbound).toMatchObject({ status: "not_measured", quantity: null });

    // A figure left out entirely is refused, so it can't turn into a 0 on the way in.
    const { inboundSegments: _left, ...withoutInbound } = fixture.conversations[0]!.usage;
    await expect(
      recordReceipt(database, { conversationId: "conv_conversation_missingfigure", appointmentId: "apt_tuning_0199", outcome: "confirmed", metered: { usage: withoutInbound as ConversationUsage, timing: fixture.conversations[0]!.timing } }),
    ).rejects.toThrow("inboundSegments must be a whole number of 0 or more, or null when it wasn't measured");
    // The database refuses a negative figure too, whoever writes it. The error names the figure, so this can't pass because another rule refused the row.
    await expect(database.prepare("INSERT INTO receipts (conversation_id, channel, outcome, started_at, ended_at, turns, model_ms, model_name, input_tokens, output_tokens, outbound_segments, inbound_segments, price_list_version, estimated_cost_micro_usd, cost_partial, cost_lines) VALUES ('x', 'sms', 'no_action', 'a', 'b', 1, 0, 'm', 0, 0, 0, -1, 'v', 0, 0, '[]')").run()).rejects.toThrow("inbound_segments >= 0");
  });

  it("changes the estimate under another price list version without rewriting a receipt", async () => {
    const before = await rowsAsStored();
    const older = costReport(receipts, priceListVersion("2026-12-10")!);
    // Version 2026-12-10 has no cache prices, so every cache token above 0 is unpriced:
    // 1: 120 + 90 + 33,200 + 82 + 7,000 = 40,492. 2: 300 + 150 + 49,800 + 124 + 7,000 = 57,374.
    // 3: 0 + 30 + 16,600 + 30 + 7,000 = 23,660. 4: 16,729, as before. 5: 80 + 75 + 16,600 + 76 + 7,000 = 23,831.
    // 40,492 + 57,374 + 23,660 + 16,729 + 23,831 = 162,086.
    expect(older.basis).toBe("2026-12-10");
    expect(older.totalMicroUsd).toBe(162_086);
    expect(older.partialConversations).toBe(5);
    expect(older.versions).toEqual(["2026-12-10"]);
    // Re-estimating under the version each receipt was recorded with gives the recorded figures back.
    expect(costReport(receipts, priceListVersion("2026-12-11")!).totalMicroUsd).toBe(costReport(receipts).totalMicroUsd);
    expect(await rowsAsStored()).toEqual(before);
  });

  it("refuses to update, delete, or replace a receipt", async () => {
    const before = await rowsAsStored();
    await expect(database.prepare("UPDATE receipts SET estimated_cost_micro_usd = 0").run()).rejects.toThrow("receipts are written once and never changed");
    await expect(database.prepare("DELETE FROM receipts").run()).rejects.toThrow("receipts are written once and never deleted");
    // INSERT OR REPLACE runs no DELETE trigger, so it has a refusal of its own.
    await expect(database.prepare("INSERT OR REPLACE INTO receipts SELECT * FROM receipts").run()).rejects.toThrow("already written");
    // No hidden row number exists to replace a receipt by.
    await expect(database.prepare("SELECT rowid FROM receipts").all()).rejects.toThrow("no such column: rowid");
    expect(await rowsAsStored()).toEqual(before);
  });

  it("refuses a second receipt for the same conversation", async () => {
    const first = fixture.conversations[0]!;
    await expect(recordReceipt(database, { conversationId: first.conversationId, appointmentId: first.appointmentId, outcome: first.outcome, metered: { usage: first.usage, timing: first.timing } })).rejects.toThrow();
  });
});
