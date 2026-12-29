// The piano tuner's demonstration: the usage report, the local conversation,
// and the local database. None of it belongs to the pattern, so you don't
// need this file in your own project.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { startConversation } from "../local/assistant";
import { blueprintRoot, openDatabase, statementsOf } from "../local/database";
import { buildReport, dollarsToMicroUsd, leafRecords, productOf, receiptSpendByProduct } from "../scripts/usage-report";
import type { ConversationUsage } from "../src/costs";
import type { ConversationTiming } from "../src/meter";
import type { Outcome } from "../src/outcomes";
import { readReceipts, recordReceipt } from "../src/receipts";

type Recorded = { conversationId: string; appointmentId: string | null; outcome: Outcome; timing: ConversationTiming; usage: ConversationUsage };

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
    // 135 input = 13.5, so 14. 3,600 cache reads = 36. 1,800 cache writes = 225. 48 output = 24.
    // 3 segments each way = 49,800. 246 characters = 49.2, so 49. 1 recall = 7,000. Total 57,148.
    expect(receipt.recorded).toEqual({ version: "2026-12-11", totalMicroUsd: 57_148, partial: false });
  });

  it("splits a trigger's body as one statement", () => {
    expect(statementsOf("CREATE TABLE t (a INTEGER);\nCREATE TRIGGER x BEFORE UPDATE ON t\nBEGIN\n  SELECT RAISE(ABORT, 'no');\nEND;\n")).toEqual([
      "CREATE TABLE t (a INTEGER);",
      "CREATE TRIGGER x BEFORE UPDATE ON t\nBEGIN\n  SELECT RAISE(ABORT, 'no');\nEND;",
    ]);
  });
});
