// The meter, the price list, the usage report, and the local conversation,
// each on its own.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { startConversation } from "../local/assistant";
import { blueprintRoot, openDatabase, statementsOf } from "../local/database";
import { buildReport, dollarsToMicroUsd, leafRecords, productOf, receiptSpendByProduct } from "../scripts/usage-report";
import { estimateCost, formatMicroUsd, roundedLineCost } from "../src/costs";
import { characterCount, createMeter, estimateSegments } from "../src/meter";
import { PRICE_LIST_VERSIONS, priceListVersion, priceListVersionAt } from "../src/prices";
import { readReceipts, recordReceipt } from "../src/receipts";
import type { ConversationUsage } from "../src/costs";
import type { ConversationTiming, Outcome } from "../src/meter";

type Recorded = { conversationId: string; appointmentId: string | null; outcome: Outcome; timing: ConversationTiming; usage: ConversationUsage };

describe("the meter", () => {
  it("adds up model calls, with the cache's reads and writes counted as input", () => {
    const meter = createMeter({ modelName: "claude-haiku-5-5", startedAt: new Date("2026-12-11T10:00:00Z") });
    meter.modelCall({ input_tokens: 100, output_tokens: 20, cache_creation_input_tokens: 1_800, cache_read_input_tokens: 0 }, 300);
    meter.modelCall({ input_tokens: 50, output_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 1_800 }, 200);
    const { usage, timing } = meter.finish(new Date("2026-12-11T10:01:00Z"));
    expect(usage).toMatchObject({ inputTokens: 3_750, cacheReadTokens: 1_800, cacheWriteTokens: 1_800, outputTokens: 30 });
    expect(timing.modelMs).toBe(500);
  });

  it("makes a cache figure unknown when one call didn't report it, instead of counting that call as 0", () => {
    const meter = createMeter({ modelName: "claude-haiku-5-5", startedAt: new Date() });
    meter.modelCall({ input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 1_800, cache_creation_input_tokens: 0 }, 300);
    meter.modelCall({ input_tokens: 2_000, output_tokens: 20 }, 300);
    expect(meter.finish(new Date()).usage).toMatchObject({ cacheReadTokens: null, cacheWriteTokens: null, inputTokens: 3_900 });
  });

  it("makes the inbound figures unknown when the channel doesn't have a message's text", () => {
    const meter = createMeter({ modelName: "claude-haiku-5-5", startedAt: new Date() });
    meter.inboundText("Is my tuning on?");
    meter.inboundText(null);
    meter.outboundText("Yes.");
    expect(meter.finish(new Date()).usage).toMatchObject({ inboundSegments: null, orchestratorCharacters: null, outboundSegments: 1 });
  });

  it("estimates SMS segments for GSM-7 and UCS-2 text", () => {
    expect(estimateSegments("")).toBe(0);
    expect(estimateSegments("a".repeat(160))).toBe(1);
    expect(estimateSegments("a".repeat(161))).toBe(2);
    // Each extension character takes two places, so 80 braces fill 160.
    expect(estimateSegments("{".repeat(80))).toBe(1);
    expect(estimateSegments("{".repeat(81))).toBe(2);
    expect(estimateSegments("é".repeat(160))).toBe(1);
    expect(estimateSegments("Thursday 🎹")).toBe(1);
    expect(estimateSegments("🎹".repeat(36))).toBe(2);
    expect(characterCount("🎹 ok")).toBe(4);
  });

  it("makes the whole message UCS-2 for one character outside GSM-7", () => {
    expect(estimateSegments(`${"a".repeat(69)}ç`)).toBe(1);
    expect(estimateSegments(`${"a".repeat(70)}ç`)).toBe(2);
    expect(estimateSegments(`${"a".repeat(70)}\``)).toBe(2);
    expect(estimateSegments("á".repeat(134))).toBe(2);
    expect(estimateSegments("á".repeat(135))).toBe(3);
  });

  it("splits GSM-7 text into segments of 153 and never splits an extension character", () => {
    expect(estimateSegments("a".repeat(306))).toBe(2);
    expect(estimateSegments("a".repeat(307))).toBe(3);
    expect(estimateSegments(`${"a".repeat(159)}\f`)).toBe(2);
    expect(estimateSegments(`${"a".repeat(152)}[${"a".repeat(152)}`)).toBe(3);
    expect(estimateSegments(`${"a".repeat(151)}[${"a".repeat(153)}`)).toBe(2);
  });

  it("never splits a surrogate pair across two UCS-2 segments", () => {
    expect(estimateSegments("🎹".repeat(35))).toBe(1);
    expect(estimateSegments(`${"á".repeat(66)}🎹${"á".repeat(66)}`)).toBe(3);
    expect(estimateSegments(`${"á".repeat(65)}🎹${"á".repeat(67)}`)).toBe(2);
  });
});

describe("the price list", () => {
  it("gives every line a public source and the date it was read", () => {
    for (const version of PRICE_LIST_VERSIONS) {
      for (const line of version.lines) {
        expect(line.sourceUrl).toMatch(/^https:\/\//);
        expect(line.readOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        expect(line.priceMicroUsd).toBeGreaterThan(0);
      }
    }
  });

  it("picks the version in effect on a receipt's UTC date", () => {
    expect(priceListVersionAt(new Date("2026-12-09T23:59:59Z"))).toBeNull();
    expect(priceListVersionAt(new Date("2026-12-10T23:59:59Z"))?.version).toBe("2026-12-10");
    expect(priceListVersionAt(new Date("2026-12-11T00:00:00Z"))?.version).toBe("2026-12-11");
    expect(priceListVersionAt(new Date("2027-06-01T00:00:00Z"))?.version).toBe("2026-12-11");
  });

  it("rounds half up in integers, and formats micro-dollars", () => {
    expect(roundedLineCost(500, 125_000, 1_000_000)).toBe(63);
    expect(roundedLineCost(499, 125_000, 1_000_000)).toBe(62);
    expect(roundedLineCost(9_007_199, 500_000, 1_000_000)).toBe(4_503_600);
    expect(formatMicroUsd(162_491)).toBe("$0.162491");
    expect(formatMicroUsd(12_345_678)).toBe("$12.345678");
  });

  it("marks a model the list doesn't price as partial, and a 0 with no price as complete", () => {
    const usage = { modelName: "another-model", inputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, outboundSegments: 1, inboundSegments: 1, orchestratorCharacters: 10, memoryRecalls: 0 };
    const estimate = estimateCost(usage, priceListVersion("2026-12-11")!);
    expect(estimate.partial).toBe(true);
    expect(estimate.lines.find((line) => line.item === "model_input_tokens")?.status).toBe("no_price");
    expect(estimate.lines.find((line) => line.item === "model_output_tokens")?.status).toBe("not_used");
  });
});

describe("the usage report", () => {
  const file = JSON.parse(readFileSync(join(blueprintRoot, "fixtures/usage-records.json"), "utf8")) as { usage_records: { category: string; price: string }[] };
  const records = file.usage_records.map((record) => ({ category: record.category, priceMicroUsd: dollarsToMicroUsd(record.price) }));

  it("adds up leaf categories only, which match Twilio's own total", () => {
    const leaves = leafRecords(records);
    expect(leaves.map((record) => record.category)).toEqual(["sms-inbound-longcode", "sms-outbound-longcode", "conversation-ingestion", "conversation-memory", "twilio-authored-language-operators-input-output", "phonenumbers-local"]);
    expect(leaves.reduce((total, record) => total + record.priceMicroUsd, 0)).toBe(330_000);
    // Adding every row would count the nested categories two or three times.
    expect(records.reduce((total, record) => total + record.priceMicroUsd, 0)).toBe(1_089_100);
    expect(productOf("sms-inbound-longcode")).toBe("sms");
    expect(productOf("a-new-category")).toBe("other");
  });

  it("shows the gap the unmeasured inbound segment and the unseen products leave", async () => {
    const { database, close } = await openDatabase({ persist: false });
    try {
      const fixture = JSON.parse(readFileSync(join(blueprintRoot, "fixtures/recorded-conversations.json"), "utf8")) as { conversations: Recorded[] };
      for (const conversation of fixture.conversations) {
        await recordReceipt(database, { conversationId: conversation.conversationId, appointmentId: conversation.appointmentId, outcome: conversation.outcome, metered: { usage: conversation.usage, timing: conversation.timing } });
      }
      const receipts = await readReceipts(database, { fromInclusive: "2026-12-11T00:00:00.000Z", toExclusive: "2026-12-12T00:00:00.000Z" });
      // Receipts measured 7 inbound and 9 outbound segments. Twilio billed 8 inbound: the fifth receipt's unmeasured one.
      expect(receiptSpendByProduct(receipts)).toEqual({ sms: 132_800, orchestrator: 331, memory: 28_000, intelligence_operators: 0, phone_numbers: 0, other: 0 });
      const report = buildReport(records, receipts, { from: "2026-12-11", to: "2026-12-11" }).join("\n");
      expect(report).toContain("SMS                                              $0.141100   $0.132800   $0.008300");
      expect(report).toContain("Twilio Conversation Intelligence operators       $0.100000   $0.000000   $0.100000  receipts can't see this");
      expect(report).toContain("Twilio's own totalprice is $0.330000, the same as the leaf categories.");
    } finally {
      await close();
    }
  });
});

describe("the local conversation", () => {
  let opened: Awaited<ReturnType<typeof openDatabase>>;
  beforeAll(async () => {
    opened = await openDatabase({ persist: false });
  });
  afterAll(async () => {
    await opened?.close();
  });

  it("meters a scripted conversation into a receipt worked out by hand", async () => {
    const conversation = startConversation(new Date("2026-12-11T14:00:00Z"));
    expect(conversation.send("Hi, is my tuning still on?").outcome).toBeNull();
    expect(conversation.send("Could we move it to Friday?").outcome).toBeNull();
    expect(conversation.send("yes").outcome).toBe("rescheduled");
    const { outcome, metered } = conversation.finish(new Date("2026-12-11T14:02:00Z"));
    const receipt = await recordReceipt(opened.database, { conversationId: "conv_conversation_unit0001", appointmentId: "apt_tuning_0001", outcome, metered });
    // 135 input = 13.5, so 14. 3,600 cache reads = 36. 1,800 cache writes = 225. 49 output = 24.5, so 25.
    // 3 segments each way = 49,800. 248 characters = 49.6, so 50. 1 recall = 7,000. Total 57,150.
    expect(receipt.recorded).toEqual({ version: "2026-12-11", totalMicroUsd: 57_150, partial: false });
  });

  it("splits a trigger's body as one statement", () => {
    expect(statementsOf("CREATE TABLE t (a INTEGER);\nCREATE TRIGGER x BEFORE UPDATE ON t\nBEGIN\n  SELECT RAISE(ABORT, 'no');\nEND;\n")).toEqual([
      "CREATE TABLE t (a INTEGER);",
      "CREATE TRIGGER x BEFORE UPDATE ON t\nBEGIN\n  SELECT RAISE(ABORT, 'no');\nEND;",
    ]);
  });
});
