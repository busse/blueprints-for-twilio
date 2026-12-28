// The price list, the cost function, the saved-inspection rule, and the
// conversation grouping, with hand-computed examples. The costs stack suite
// checks the SQL twins against these functions.
import { describe, expect, it } from "vitest";

import { DEFAULT_ANTHROPIC_MODEL } from "../src/agent/anthropic-model";
import { AGENT_MANIFEST } from "../src/agent/manifest";
import { RULE_BASED_MODEL_NAME } from "../src/agent/rule-based-model";
import {
  billedMinutes,
  computeReceiptCost,
  formatMicroUsd,
  groupTotal,
  roundedLineCost,
  roundedRatio,
  toCostBreakdownJson,
  type ReceiptUsage,
} from "../src/domain/costs";
import {
  groupConversations,
  RECEIPT_OUTCOMES,
  savesInspection,
  summarizeCosts,
  type ReportReceipt,
  type SavedInspectionInput,
} from "../src/domain/outcomes";
import {
  CURRENT_PRICE_LIST_VERSION,
  findPriceLine,
  MODEL_PRICE_ITEMS,
  PRICE_ITEMS,
  PRICE_LIST_VERSIONS,
  RECEIPT_PRICE_ITEMS,
  priceListVersion,
  priceListVersionAt,
  type PriceListVersion,
} from "../src/domain/prices";
import { characterCount, messageSegments, type ReceiptData } from "../src/agent/turn";
import { receiptRecordArguments } from "../src/channels/sms/records";
import {
  buildScenario,
  coverageOf,
  FORMER_DEMONSTRATION_NAMES,
  demonstrationPersonaOf,
  finalStatusOf,
  type FirmPlan,
} from "../src/seed/scenario";

const FIRST = priceListVersion("2026-12-10") as PriceListVersion;
const SECOND = priceListVersion("2026-12-11") as PriceListVersion;
const THIRD = priceListVersion("2026-12-12") as PriceListVersion;

/** A text message turn with every figure measured, and no cache use, transcription, or operator characters. */
const smsUsage = (overrides: Partial<ReceiptUsage> = {}): ReceiptUsage => ({
  modelName: "claude-haiku-5-5",
  inputTokens: 2480,
  cacheReadInputTokens: 0,
  cacheWriteInputTokens: 0,
  outputTokens: 118,
  outboundSegments: 1,
  inboundSegments: 1,
  voiceSeconds: 0,
  orchestratorCharacters: 151,
  memoryGenerationCharacters: 520,
  memoryRecalls: 0,
  transcriptionSeconds: 0,
  intelligenceOperatorCharacters: 0,
  ...overrides,
});

describe("the price list", () => {
  const allLines = PRICE_LIST_VERSIONS.flatMap((version) => version.lines.map((line) => ({ version, line })));

  it("has at least one version and lines in each", () => {
    expect(PRICE_LIST_VERSIONS.length).toBeGreaterThan(0);
    for (const version of PRICE_LIST_VERSIONS) expect(version.lines.length).toBeGreaterThan(0);
  });

  it("gives every line an https source and a read date", () => {
    for (const { line } of allLines) {
      expect(line.sourceUrl, line.item).toMatch(/^https:\/\/[^\s]+$/);
      expect(line.readOn, line.item).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(Number.isNaN(Date.parse(`${line.readOn}T00:00:00Z`)), line.item).toBe(false);
      expect(line.unit.trim().length, line.item).toBeGreaterThan(0);
    }
  });

  it("has no negative, zero, or fractional prices or units", () => {
    for (const { line } of allLines) {
      expect(Number.isSafeInteger(line.priceMicroUsd) && line.priceMicroUsd > 0, line.item).toBe(true);
      expect(Number.isSafeInteger(line.unitQuantity) && line.unitQuantity > 0, line.item).toBe(true);
    }
  });

  it("gives every line its version's effective date", () => {
    for (const { version, line } of allLines) expect(line.effectiveFrom).toBe(version.effectiveFrom);
  });

  it("names versions and dates uniquely, and has one line per item and model in a version", () => {
    expect(new Set(PRICE_LIST_VERSIONS.map((version) => version.version)).size).toBe(PRICE_LIST_VERSIONS.length);
    expect(new Set(PRICE_LIST_VERSIONS.map((version) => version.effectiveFrom)).size).toBe(PRICE_LIST_VERSIONS.length);
    for (const version of PRICE_LIST_VERSIONS) {
      const keys = version.lines.map((line) => `${line.item}/${line.modelId}`);
      expect(new Set(keys).size).toBe(keys.length);
    }
  });

  it("names a model on model lines only", () => {
    for (const { line } of allLines) {
      expect(line.modelId !== null, line.item).toBe(MODEL_PRICE_ITEMS.includes(line.item));
    }
  });

  it("prices exactly the models the manifest names, input and output, and the cache from the second version", () => {
    for (const version of PRICE_LIST_VERSIONS) {
      const models = [...new Set(version.lines.flatMap((line) => (line.modelId ? [line.modelId] : [])))].sort();
      expect(models).toEqual([AGENT_MANIFEST.model.defaultModel]);
      const required = version === FIRST ? ["model_input_tokens", "model_output_tokens"] : MODEL_PRICE_ITEMS;
      for (const item of required) {
        expect(findPriceLine(version, item as (typeof PRICE_ITEMS)[number], AGENT_MANIFEST.model.defaultModel), item).not.toBeNull();
      }
    }
    expect(AGENT_MANIFEST.model.defaultModel).toBe(DEFAULT_ANTHROPIC_MODEL);
  });

  it("prices every item in the newest version, and keeps the first version as it was read", () => {
    const priced = new Set(THIRD.lines.map((line) => line.item));
    expect([...priced].sort()).toEqual([...PRICE_ITEMS].sort());
    expect(new Set(SECOND.lines.map((line) => line.item))).toEqual(new Set(RECEIPT_PRICE_ITEMS));
    expect(FIRST.lines.map((line) => line.item)).toEqual([
      "model_input_tokens",
      "model_output_tokens",
      "sms_outbound_segment",
      "sms_inbound_segment",
      "voice_inbound_local_minute",
      "conversation_relay_minute",
      "orchestrator_ingestion_characters",
      "memory_generation_characters",
      "memory_recall",
    ]);
  });

  it("repeats every first-version line unchanged in the second version", () => {
    for (const line of FIRST.lines) {
      expect(findPriceLine(SECOND, line.item, line.modelId), line.item).toEqual({ ...line, effectiveFrom: "2026-12-11" });
    }
    expect(SECOND.lines.length).toBe(FIRST.lines.length + 4);
    expect(priceListVersionAt(new Date("2026-12-10T23:59:59Z"))?.version).toBe("2026-12-10");
    expect(priceListVersionAt(new Date("2026-12-11T00:00:00Z"))?.version).toBe("2026-12-11");
  });

  it("repeats every second-version line unchanged in the third version and adds the custom operator prices", () => {
    for (const line of SECOND.lines) {
      expect(findPriceLine(THIRD, line.item, line.modelId), line.item).toEqual({ ...line, effectiveFrom: "2026-12-12" });
    }
    expect(THIRD.lines.length).toBe(SECOND.lines.length + 2);
    expect(CURRENT_PRICE_LIST_VERSION).toBe(THIRD.version);
    expect(priceListVersionAt(new Date("2026-12-11T23:59:59Z"))?.version).toBe("2026-12-11");
    expect(priceListVersionAt(new Date("2026-12-12T00:00:00Z"))?.version).toBe("2026-12-12");
    const added = (item: (typeof PRICE_ITEMS)[number]) => {
      const line = findPriceLine(THIRD, item, null);
      return line ? [line.priceMicroUsd, line.unitQuantity, line.sourceUrl, line.readOn] : null;
    };
    expect(added("intelligence_custom_operator_input_characters")).toEqual([2_000, 1_000, "https://www.twilio.com/en-us/products/conversational-ai/pricing", "2026-12-11"]);
    expect(added("intelligence_custom_operator_output_characters")).toEqual([18_000, 1_000, "https://www.twilio.com/en-us/products/conversational-ai/pricing", "2026-12-11"]);
    expect(findPriceLine(THIRD, "intelligence_operator_characters", null)?.unit).toContain("Twilio-authored");
  });

  it("never prices the custom operator items on a receipt", () => {
    const cost = computeReceiptCost(smsUsage(), THIRD);
    expect(cost.lines.map((line) => line.item)).toEqual([...RECEIPT_PRICE_ITEMS]);
    expect(cost.totalMicroUsd).toBe(computeReceiptCost(smsUsage(), SECOND).totalMicroUsd);
  });

  it("holds the second version's added prices with their sources, read on December 10, 2026", () => {
    const added = (item: (typeof PRICE_ITEMS)[number]) => {
      const line = findPriceLine(SECOND, item, "claude-haiku-5-5");
      return line ? [line.priceMicroUsd, line.unitQuantity, line.sourceUrl, line.readOn] : null;
    };
    expect(added("model_cache_read_tokens")).toEqual([10_000, 1_000_000, "https://platform.claude.com/docs/en/about-claude/pricing", "2026-12-10"]);
    expect(added("model_cache_write_tokens")).toEqual([125_000, 1_000_000, "https://platform.claude.com/docs/en/about-claude/pricing", "2026-12-10"]);
    expect(added("voice_transcription_minute")).toEqual([27_000, 60, "https://www.twilio.com/en-us/voice/pricing/us", "2026-12-10"]);
    expect(added("intelligence_operator_characters")).toEqual([5_000, 1_000, "https://www.twilio.com/en-us/products/conversational-ai/pricing", "2026-12-10"]);
  });

  it("holds the list prices read on December 10, 2026", () => {
    const price = (item: (typeof PRICE_ITEMS)[number]) => {
      const line = findPriceLine(FIRST, item, "claude-haiku-5-5");
      return line ? [line.priceMicroUsd, line.unitQuantity] : null;
    };
    expect(price("model_input_tokens")).toEqual([100_000, 1_000_000]);
    expect(price("model_output_tokens")).toEqual([500_000, 1_000_000]);
    expect(price("sms_outbound_segment")).toEqual([8_300, 1]);
    expect(price("sms_inbound_segment")).toEqual([8_300, 1]);
    expect(price("voice_inbound_local_minute")).toEqual([8_500, 1]);
    expect(price("conversation_relay_minute")).toEqual([70_000, 1]);
    expect(price("orchestrator_ingestion_characters")).toEqual([200, 1_000]);
    expect(price("memory_generation_characters")).toEqual([2_800, 1_000]);
    expect(price("memory_recall")).toEqual([7_000, 1]);
  });

  it("picks the latest version in effect on a receipt's UTC date", () => {
    const later: PriceListVersion = { ...FIRST, version: "2027-03-01", effectiveFrom: "2027-03-01" };
    const versions = [FIRST, later];
    expect(priceListVersionAt(new Date("2026-12-09T23:59:59Z"), versions)).toBeNull();
    expect(priceListVersionAt(new Date("2026-12-10T00:00:00Z"), versions)?.version).toBe("2026-12-10");
    expect(priceListVersionAt(new Date("2027-02-28T23:59:59Z"), versions)?.version).toBe("2026-12-10");
    expect(priceListVersionAt(new Date("2027-03-01T00:00:00Z"), versions)?.version).toBe("2027-03-01");
  });
});

describe("rounding", () => {
  it("rounds each line half up to a whole micro-dollar", () => {
    // 4, 5, 15, and 25 input tokens at $0.10 per million are 0.4, 0.5, 1.5, and 2.5 micro-dollars.
    expect(roundedLineCost(4, 100_000, 1_000_000)).toBe(0);
    expect(roundedLineCost(5, 100_000, 1_000_000)).toBe(1);
    expect(roundedLineCost(15, 100_000, 1_000_000)).toBe(2);
    expect(roundedLineCost(25, 100_000, 1_000_000)).toBe(3);
    // 7 and 8 characters of Orchestrator ingestion are 1.4 and 1.6.
    expect(roundedLineCost(7, 200, 1_000)).toBe(1);
    expect(roundedLineCost(8, 200, 1_000)).toBe(2);
  });

  it("stays exact past 2^53 in the product", () => {
    expect(roundedLineCost(2_000_000_000, 9_000_000, 3)).toBe(6_000_000_000_000_000);
  });

  it("bills voice in whole minutes, rounded up", () => {
    expect([0, 1, 59, 60, 61, 161].map(billedMinutes)).toEqual([0, 1, 1, 1, 2, 3]);
  });

  it("divides totals the same way", () => {
    expect(roundedRatio(10, 4)).toBe(3);
    expect(roundedRatio(9, 4)).toBe(2);
    expect(roundedRatio(1, 0)).toBeNull();
  });

  it("formats micro-dollars with 6 decimal places", () => {
    expect(formatMicroUsd(18_393)).toBe("$0.018393");
    expect(formatMicroUsd(1_234_567_890)).toBe("$1,234.567890");
  });
});

describe("the cost function", () => {
  it("prices a text message turn line by line", () => {
    const cost = computeReceiptCost(smsUsage(), FIRST);
    // 2,480 × 0.1 = 248, 118 × 0.5 = 59, 8,300 out, 8,300 in, 151 × 0.2 = 30.2,
    // 520 × 2.8 = 1,456, and 0 for voice, relay, and recalls.
    // The first version has no cache, transcription, or operator lines, and
    // their figures are 0, so those lines are not used.
    expect(cost.lines.map((line) => [line.item, line.costMicroUsd, line.status])).toEqual([
      ["model_input_tokens", 248, "priced"],
      ["model_cache_read_tokens", 0, "not_used"],
      ["model_cache_write_tokens", 0, "not_used"],
      ["model_output_tokens", 59, "priced"],
      ["sms_outbound_segment", 8_300, "priced"],
      ["sms_inbound_segment", 8_300, "priced"],
      ["voice_inbound_local_minute", 0, "priced"],
      ["conversation_relay_minute", 0, "priced"],
      ["voice_transcription_minute", 0, "not_used"],
      ["orchestrator_ingestion_characters", 30, "priced"],
      ["memory_generation_characters", 1_456, "priced"],
      ["memory_recall", 0, "priced"],
      ["intelligence_operator_characters", 0, "not_used"],
    ]);
    expect(cost.totalMicroUsd).toBe(18_393);
    expect(cost.partial).toBe(false);
    expect(cost.version).toBe("2026-12-10");
    expect(groupTotal(cost, "model")).toBe(307);
    expect(groupTotal(cost, "messaging")).toBe(16_600);
    expect(groupTotal(cost, "voice")).toBe(0);
    expect(groupTotal(cost, "conversations")).toBe(1_486);
  });

  it("prices the same turn the same under the second version", () => {
    expect(computeReceiptCost(smsUsage(), SECOND)).toMatchObject({ version: "2026-12-11", totalMicroUsd: 18_393, partial: false });
  });

  it("prices prompt cache reads and writes at their own rates, out of the input tokens", () => {
    const cost = computeReceiptCost(smsUsage({ inputTokens: 2_480, cacheReadInputTokens: 1_500, cacheWriteInputTokens: 400 }), SECOND);
    // 580 uncached × 0.1 = 58, 1,500 × 0.01 = 15, 400 × 0.125 = 50.
    expect(cost.lines.slice(0, 4).map((line) => [line.item, line.quantity, line.costMicroUsd])).toEqual([
      ["model_input_tokens", 580, 58],
      ["model_cache_read_tokens", 1_500, 15],
      ["model_cache_write_tokens", 400, 50],
      ["model_output_tokens", 118, 59],
    ]);
    expect(groupTotal(cost, "model")).toBe(58 + 15 + 50 + 59);
    expect(cost.partial).toBe(false);
  });

  it("leaves unmeasured cache figures in the input line and marks the receipt partial", () => {
    const cost = computeReceiptCost(smsUsage({ cacheReadInputTokens: null, cacheWriteInputTokens: null }), SECOND);
    expect(cost.lines[0]).toMatchObject({ item: "model_input_tokens", quantity: 2_480, costMicroUsd: 248 });
    expect(cost.lines[1]).toMatchObject({ item: "model_cache_read_tokens", status: "not_measured" });
    expect(cost.partial).toBe(true);
  });

  it("refuses cache figures larger than the input", () => {
    expect(() => computeReceiptCost(smsUsage({ inputTokens: 100, cacheReadInputTokens: 80, cacheWriteInputTokens: 30 }), SECOND)).toThrow();
  });

  it("prices transcription by the second and Conversation Intelligence operators per 1,000 characters", () => {
    const cost = computeReceiptCost(
      smsUsage({ outboundSegments: 0, inboundSegments: 0, voiceSeconds: 84, transcriptionSeconds: 84, intelligenceOperatorCharacters: 2_400 }),
      SECOND,
    );
    const lineCost = (item: string) => cost.lines.find((line) => line.item === item)?.costMicroUsd;
    // 84 × 27,000 ÷ 60 = 37,800, and 2,400 × 5,000 ÷ 1,000 = 12,000.
    expect(lineCost("voice_transcription_minute")).toBe(37_800);
    expect(lineCost("intelligence_operator_characters")).toBe(12_000);
    // The call is still billed in whole minutes for the call and Conversation Relay.
    expect(lineCost("conversation_relay_minute")).toBe(140_000);
  });

  it("marks a receipt partial for unmeasured operator characters, and for transcription the first version has no price for", () => {
    const unmeasured = computeReceiptCost(smsUsage({ intelligenceOperatorCharacters: null }), SECOND);
    expect(unmeasured.partial).toBe(true);
    expect(unmeasured.lines.at(-1)).toMatchObject({ item: "intelligence_operator_characters", status: "not_measured", priceMicroUsd: 5_000 });
    const unpriced = computeReceiptCost(smsUsage({ voiceSeconds: 84, transcriptionSeconds: 84 }), FIRST);
    expect(unpriced.partial).toBe(true);
    expect(unpriced.lines.find((line) => line.item === "voice_transcription_minute")).toMatchObject({ status: "no_price", costMicroUsd: 0 });
  });

  it("prices a phone call by the minute, rounded up", () => {
    const cost = computeReceiptCost(
      smsUsage({ outboundSegments: 0, inboundSegments: 0, voiceSeconds: 161, inputTokens: 5_400, outputTokens: 610, orchestratorCharacters: 1_870, memoryGenerationCharacters: 2_240, memoryRecalls: 1 }),
      FIRST,
    );
    // 540 + 305 + 3 × 8,500 + 3 × 70,000 + 374 + 6,272 + 7,000
    expect(groupTotal(cost, "voice")).toBe(25_500);
    expect(cost.totalMicroUsd).toBe(540 + 305 + 25_500 + 210_000 + 374 + 6_272 + 7_000);
    expect(cost.partial).toBe(false);
  });

  it("marks a receipt partial when a figure wasn't measured, and leaves that line at 0", () => {
    const cost = computeReceiptCost(smsUsage({ memoryGenerationCharacters: null }), FIRST);
    expect(cost.partial).toBe(true);
    expect(cost.totalMicroUsd).toBe(18_393 - 1_456);
    const line = cost.lines.find((candidate) => candidate.item === "memory_generation_characters");
    expect(line).toMatchObject({ quantity: null, costMicroUsd: 0, status: "not_measured", priceMicroUsd: 2_800 });
  });

  it("marks a receipt partial when a model the list doesn't price used tokens", () => {
    const cost = computeReceiptCost(smsUsage({ modelName: "scripted-model" }), FIRST);
    expect(cost.partial).toBe(true);
    expect(cost.lines[0]).toMatchObject({ status: "no_price", costMicroUsd: 0, priceMicroUsd: null });
    expect(cost.totalMicroUsd).toBe(18_393 - 307);
  });

  it("keeps a receipt complete when an unpriced model used no tokens", () => {
    const cost = computeReceiptCost(smsUsage({ modelName: RULE_BASED_MODEL_NAME, inputTokens: 0, outputTokens: 0 }), FIRST);
    expect(cost.partial).toBe(false);
    expect(cost.lines.slice(0, 4).map((line) => line.status)).toEqual(["not_used", "not_used", "not_used", "not_used"]);
  });

  it("prices nothing without a version, and says so", () => {
    const cost = computeReceiptCost(smsUsage(), null);
    expect(cost).toMatchObject({ version: null, totalMicroUsd: 0, partial: true });
  });

  it("refuses negative and fractional figures", () => {
    expect(() => computeReceiptCost(smsUsage({ inputTokens: -1 }), FIRST)).toThrow();
    expect(() => computeReceiptCost(smsUsage({ orchestratorCharacters: 1.5 }), FIRST)).toThrow();
  });

  it("stores the breakdown with the database's key names", () => {
    const json = toCostBreakdownJson(computeReceiptCost(smsUsage(), FIRST));
    expect(json).toMatchObject({ version: "2026-12-10", total_micro_usd: 18_393, partial: false });
    expect(json.lines[0]).toEqual({
      item: "model_input_tokens",
      group: "model",
      quantity: 2_480,
      unit_quantity: 1_000_000,
      price_micro_usd: 100_000,
      cost_micro_usd: 248,
      status: "priced",
    });
  });
});

describe("what counts as a saved inspection", () => {
  const inspection = (status: "scheduled" | "confirmed" | "completed" | "cancelled") => ({ kind: "inspection" as const, status });
  const cases: [string, SavedInspectionInput, boolean][] = [
    ["a confirmed visit that is still confirmed", { outcome: "confirmed", appointment: inspection("confirmed"), proposal: null }, true],
    ["a confirmed visit that was completed", { outcome: "confirmed", appointment: inspection("completed"), proposal: null }, true],
    ["a confirmation that didn't stick", { outcome: "confirmed", appointment: inspection("scheduled"), proposal: null }, false],
    ["a confirmed visit later cancelled", { outcome: "confirmed", appointment: inspection("cancelled"), proposal: null }, false],
    ["a rebooking within policy", { outcome: "rescheduled", appointment: inspection("scheduled"), proposal: null }, true],
    ["a rebooking later cancelled", { outcome: "rescheduled", appointment: inspection("cancelled"), proposal: null }, false],
    ["an approved move", { outcome: "proposal_created", appointment: inspection("scheduled"), proposal: { change: "move", status: "approved" } }, true],
    ["a pending move", { outcome: "proposal_created", appointment: inspection("scheduled"), proposal: { change: "move", status: "pending" } }, false],
    ["a declined move", { outcome: "proposal_created", appointment: inspection("scheduled"), proposal: { change: "move", status: "declined" } }, false],
    ["an expired move", { outcome: "proposal_created", appointment: inspection("scheduled"), proposal: { change: "move", status: "expired" } }, false],
    ["an approved cancellation", { outcome: "proposal_created", appointment: inspection("cancelled"), proposal: { change: "cancel", status: "approved" } }, false],
    ["a proposal turn with no proposal found", { outcome: "proposal_created", appointment: inspection("scheduled"), proposal: null }, false],
    ["a handoff", { outcome: "handed_to_person", appointment: inspection("confirmed"), proposal: null }, false],
    ["a clarifying turn on its own", { outcome: "no_action", appointment: inspection("confirmed"), proposal: null }, false],
    ["an abandoned call", { outcome: "abandoned", appointment: inspection("confirmed"), proposal: null }, false],
    ["a confirmed policy review", { outcome: "confirmed", appointment: { kind: "policy_review", status: "confirmed" }, proposal: null }, false],
    ["a receipt with no appointment", { outcome: "confirmed", appointment: null, proposal: null }, false],
  ];
  it.each(cases)("%s", (_name, input, expected) => {
    expect(savesInspection(input)).toBe(expected);
  });

  it("covers every outcome", () => {
    expect(new Set(cases.map(([, input]) => input.outcome))).toEqual(new Set(RECEIPT_OUTCOMES));
  });
});

const receiptAt = (id: string, createdAt: string, overrides: Partial<ReportReceipt> = {}): ReportReceipt => ({
  id,
  firmId: "firm-a",
  policyholderId: "holder-1",
  channel: "sms",
  createdAt,
  appointmentId: "appointment-1",
  outcome: "no_action",
  costMicroUsd: 1_000,
  partial: false,
  priceListVersion: "2026-12-10",
  savesInspection: false,
  ...overrides,
});

describe("grouping receipts into conversations", () => {
  const ids = (conversations: ReportReceipt[][]) => conversations.map((conversation) => conversation.map((receipt) => receipt.id)).sort();

  it("keeps turns within 24 hours of the one before together, and splits after that", () => {
    const receipts = [
      receiptAt("a", "2026-12-01T10:00:00Z"),
      receiptAt("b", "2026-12-02T09:00:00Z"),
      receiptAt("c", "2026-12-03T09:00:00Z"),
      receiptAt("d", "2026-12-04T09:00:00.001Z"),
    ];
    expect(ids(groupConversations(receipts))).toEqual([["a", "b", "c"], ["d"]]);
  });

  it("separates channels, policyholders, and firms", () => {
    const receipts = [
      receiptAt("a", "2026-12-01T10:00:00Z"),
      receiptAt("b", "2026-12-01T10:05:00Z", { channel: "voice" }),
      receiptAt("c", "2026-12-01T10:06:00Z", { policyholderId: "holder-2" }),
      receiptAt("d", "2026-12-01T10:07:00Z", { firmId: "firm-b" }),
      receiptAt("e", "2026-12-01T10:08:00Z"),
    ];
    expect(ids(groupConversations(receipts))).toEqual([["a", "e"], ["b"], ["c"], ["d"]]);
  });

  it("orders turns at the same time by id", () => {
    const receipts = [receiptAt("b", "2026-12-01T10:00:00Z"), receiptAt("a", "2026-12-01T10:00:00Z")];
    expect(groupConversations(receipts).map((conversation) => conversation.map((receipt) => receipt.id))).toEqual([["a", "b"]]);
  });
});

describe("the cost summary", () => {
  const range = { from: "2026-12-01", to: "2026-12-31", timeZone: "America/New_York" };

  it("charges a saved inspection the cost of its whole conversation", () => {
    const receipts = [
      // One conversation: a clarifying turn, then a confirmation.
      receiptAt("a", "2026-12-05T15:00:00Z", { costMicroUsd: 17_000 }),
      receiptAt("b", "2026-12-05T15:02:00Z", { outcome: "confirmed", costMicroUsd: 18_000, savesInspection: true }),
      // Another policyholder: a handoff, which saves nothing.
      receiptAt("c", "2026-12-06T15:00:00Z", { policyholderId: "holder-2", appointmentId: "appointment-2", outcome: "handed_to_person", costMicroUsd: 9_000, partial: true }),
      // A third: a rebooking with partial usage.
      receiptAt("d", "2026-12-07T15:00:00Z", { policyholderId: "holder-3", appointmentId: "appointment-3", outcome: "rescheduled", costMicroUsd: 20_001, savesInspection: true, partial: true }),
    ];
    const summary = summarizeCosts(receipts, range);
    expect(summary).toMatchObject({
      conversations: 3,
      receipts: 4,
      totalCostMicroUsd: 64_001,
      partialReceipts: 2,
      savingConversations: 2,
      savingCostMicroUsd: 55_001,
      savingPartialReceipts: 1,
      savedInspections: 2,
      costPerConversationMicroUsd: 21_334,
      // (17,000 + 18,000 + 20,001) ÷ 2 = 27,500.5, rounded half up.
      costPerSavedInspectionMicroUsd: 27_501,
      // Fully loaded: 64,001 ÷ 2 = 32,000.5, rounded half up.
      fullyLoadedCostPerSavedInspectionMicroUsd: 32_001,
      priceListVersions: ["2026-12-10"],
    });
    expect(summary.byOutcome.no_action).toEqual({ receipts: 1, costMicroUsd: 17_000 });
    expect(summary.byOutcome.proposal_created).toEqual({ receipts: 0, costMicroUsd: 0 });
  });

  it("reports an abandoned call on its own row and never as a saved inspection", () => {
    const receipts = [
      receiptAt("a", "2026-12-05T15:00:00Z", { channel: "voice", outcome: "abandoned", costMicroUsd: 40_000, savesInspection: savesInspection({ outcome: "abandoned", appointment: { kind: "inspection", status: "confirmed" }, proposal: null }) }),
    ];
    const summary = summarizeCosts(receipts, range);
    expect(summary.byOutcome.abandoned).toEqual({ receipts: 1, costMicroUsd: 40_000 });
    expect(summary).toMatchObject({ conversations: 1, totalCostMicroUsd: 40_000, savingConversations: 0, savedInspections: 0 });
  });

  it("counts an inspection saved twice once, and keeps both conversations' cost", () => {
    const receipts = [
      receiptAt("a", "2026-12-05T15:00:00Z", { outcome: "confirmed", costMicroUsd: 10_000, savesInspection: true }),
      receiptAt("b", "2026-12-08T15:00:00Z", { outcome: "rescheduled", costMicroUsd: 12_000, savesInspection: true }),
    ];
    expect(summarizeCosts(receipts, range)).toMatchObject({ conversations: 2, savedInspections: 1, costPerSavedInspectionMicroUsd: 22_000 });
  });

  it("chooses conversations by the day their first turn happened, in the firm's time zone", () => {
    const receipts = [
      // 11:30pm on November 30 in New York, then a turn the next day.
      receiptAt("a", "2026-12-01T04:30:00Z"),
      receiptAt("b", "2026-12-01T16:00:00Z"),
      receiptAt("c", "2026-12-20T16:00:00Z", { policyholderId: "holder-2" }),
    ];
    expect(summarizeCosts(receipts, range)).toMatchObject({ conversations: 1, receipts: 1 });
    expect(summarizeCosts(receipts, { ...range, from: "2026-11-30" })).toMatchObject({ conversations: 2, receipts: 3 });
  });

  it("reports no cost per saved inspection when nothing was saved", () => {
    expect(summarizeCosts([receiptAt("a", "2026-12-05T15:00:00Z")], range).costPerSavedInspectionMicroUsd).toBeNull();
    expect(summarizeCosts([receiptAt("a", "2026-12-05T15:00:00Z")], range).fullyLoadedCostPerSavedInspectionMicroUsd).toBeNull();
    expect(summarizeCosts([], range).costPerConversationMicroUsd).toBeNull();
  });
});

/**
 * The seed's receipts, priced and summarized here the way the database
 * does it after a fresh seed, when every receipt shares the seed day.
 */
const seededSummary = (firm: FirmPlan) => {
  const receipts: ReportReceipt[] = firm.receipts.map((receipt, index) => {
    const appointment = receipt.appointmentIndex === null ? null : firm.appointments[receipt.appointmentIndex]!;
    const proposalStep = appointment?.steps.find((step) => step.action === "propose");
    const proposal =
      proposalStep && proposalStep.action === "propose"
        ? {
            change: proposalStep.change,
            status: proposalStep.decision ? (proposalStep.decision.decision === "approve" ? ("approved" as const) : ("declined" as const)) : ("pending" as const),
          }
        : null;
    const claim = firm.claims.find((candidate) => candidate.key === receipt.claimKey)!;
    const cost = computeReceiptCost(
      {
        modelName: receipt.modelName,
        inputTokens: receipt.inputTokens,
        cacheReadInputTokens: receipt.cacheReadInputTokens,
        cacheWriteInputTokens: receipt.cacheWriteInputTokens,
        outputTokens: receipt.outputTokens,
        outboundSegments: receipt.messageSegments,
        inboundSegments: receipt.inboundSegments,
        voiceSeconds: receipt.voiceSeconds,
        orchestratorCharacters: receipt.orchestratorCharacters,
        memoryGenerationCharacters: receipt.memoryGenerationCharacters,
        memoryRecalls: receipt.memoryRecalls,
        transcriptionSeconds: receipt.transcriptionSeconds,
        intelligenceOperatorCharacters: receipt.intelligenceOperatorCharacters,
      },
      SECOND,
    );
    return receiptAt(`receipt-${String(index).padStart(2, "0")}`, `2026-12-11T15:00:${String(index).padStart(2, "0")}Z`, {
      firmId: firm.slug,
      policyholderId: claim.policyholderKey,
      channel: receipt.channel,
      appointmentId: receipt.appointmentIndex === null ? null : `appointment-${receipt.appointmentIndex}`,
      outcome: receipt.outcome,
      costMicroUsd: cost.totalMicroUsd,
      partial: cost.partial,
      savesInspection: savesInspection({
        outcome: receipt.outcome,
        appointment: appointment ? { kind: appointment.kind, status: finalStatusOf(appointment) } : null,
        proposal,
      }),
    });
  });
  return summarizeCosts(receipts, { from: "2026-12-11", to: "2026-12-11", timeZone: "UTC" });
};

describe("the seeded receipts", () => {
  const plan = buildScenario();

  it("name the priced model, so their costs come from the price list", () => {
    for (const firm of plan.firms) {
      for (const receipt of firm.receipts) expect(receipt.modelName).toBe(AGENT_MANIFEST.model.defaultModel);
    }
  });

  it("give every firm non-zero synthetic costs and a saved inspection, with every receipt partial", () => {
    for (const firm of plan.firms) {
      const summary = seededSummary(firm);
      expect(summary.totalCostMicroUsd, firm.slug).toBeGreaterThan(0);
      expect(summary.savedInspections, firm.slug).toBeGreaterThan(0);
      // No channel measures Conversation Intelligence operator characters per receipt.
      expect(summary.partialReceipts, firm.slug).toBe(summary.receipts);
      for (const receipt of firm.receipts) expect(receipt.intelligenceOperatorCharacters).toBeNull();
    }
  });

  it("give each firm a demonstration persona with a future inspection, no proposal, and an adjuster with open time", () => {
    for (const firm of plan.firms) {
      const persona = demonstrationPersonaOf(firm);
      // A plain name a person could be asked for on the phone. The seed key marks the persona.
      expect(persona.policyholder.fullName, firm.slug).toMatch(/^[A-Z][a-z]+ [A-Z][a-z]+$/);
      expect(persona.policyholder.fullName.toLowerCase(), firm.slug).not.toContain("demo");
      expect(Object.values(FORMER_DEMONSTRATION_NAMES), firm.slug).toContain(persona.policyholder.fullName);
      expect(persona.policyholder.messagingConsent).toBe(true);
      expect(persona.policyholder.phone).toMatch(/^\+1\d{3}55501\d{2}$/);
      const appointment = firm.appointments[persona.appointmentIndex]!;
      expect(appointment).toMatchObject({ kind: "inspection", steps: [] });
      expect(typeof appointment.slot.day === "number" && appointment.slot.day > 0).toBe(true);
      expect(firm.appointments.filter((candidate) => candidate.claimKey === persona.claim.key)).toHaveLength(1);
      expect(firm.receipts.some((receipt) => receipt.claimKey === persona.claim.key)).toBe(false);
      // The adjuster has few active visits in the next week, so open times remain.
      const adjusterVisits = firm.appointments.filter((candidate) => {
        const claim = firm.claims.find((entry) => entry.key === candidate.claimKey)!;
        return (
          (candidate.adjusterKey ?? claim.adjusterKey) === persona.claim.adjusterKey &&
          finalStatusOf(candidate) !== "cancelled" &&
          (candidate.slot.day === "saturday" || candidate.slot.day > 0)
        );
      });
      expect(adjusterVisits.length, firm.slug).toBeLessThanOrEqual(4);
      // The postal code is in a territory the adjuster covers.
      expect(coverageOf(firm).get(persona.claim.adjusterKey), firm.slug).toContain(persona.policyholder.postalCode);
    }
    expect(new Set(plan.firms.map((firm) => demonstrationPersonaOf(firm).policyholder.phone)).size).toBe(plan.firms.length);
  });

  it("hold these synthetic figures for cost per saved inspection", () => {
    const figures = Object.fromEntries(
      plan.firms.map((firm) => {
        const summary = seededSummary(firm);
        return [
          firm.slug,
          [summary.savedInspections, summary.savingCostMicroUsd, summary.costPerSavedInspectionMicroUsd, summary.totalCostMicroUsd, summary.fullyLoadedCostPerSavedInspectionMicroUsd],
        ];
      }),
    );
    // Saved inspections, the cost of the conversations that saved them, the
    // cost per saved inspection, the cost of every conversation, and the
    // fully loaded cost per saved inspection, in micro-dollars, priced by
    // version 2026-12-11.
    expect(figures).toEqual({
      "harbor-ridge": [3, 90_324, 30_108, 438_110, 146_037],
      "blue-heron": [2, 73_302, 36_651, 115_483, 57_742],
      "quillfen-mutual": [2, 43_809, 21_905, 338_008, 169_004],
      corrowind: [3, 267_704, 89_235, 293_004, 97_668],
    });
  });
});

describe("what the SMS channel measures for a receipt", () => {
  const receipt: ReceiptData = {
    firmId: "firm-a",
    appointmentId: "appointment-1",
    claimId: "claim-1",
    channel: "sms",
    modelName: "claude-haiku-5-5",
    modelCalls: 2,
    inputTokens: 2_480,
    outputTokens: 118,
    latencyMs: 1_320.4,
    toolCalls: 1,
    toolNames: ["confirm_appointment"],
    outcome: "confirmed",
    receiptOutcome: "confirmed",
    messageSegments: 1,
    inboundSegments: 1,
    inboundCharacters: 3,
    replyCharacters: 148,
  };

  it("passes tokens, segments both ways, and ingested characters, and leaves memory generation unmeasured", () => {
    expect(receiptRecordArguments(receipt)).toEqual({
      p_appointment_id: "appointment-1",
      p_claim_id: "claim-1",
      p_channel: "sms",
      p_model_name: "claude-haiku-5-5",
      p_input_tokens: 2_480,
      p_output_tokens: 118,
      p_message_segments: 1,
      p_latency_ms: 1_320,
      p_tool_calls: 1,
      p_outcome: "confirmed",
      p_inbound_message_segments: 1,
      p_voice_seconds: 0,
      p_orchestrator_characters: 151,
      p_memory_generation_characters: null,
      p_memory_recalls: 0,
      p_cache_read_input_tokens: null,
      p_cache_write_input_tokens: null,
      p_transcription_seconds: 0,
      p_intelligence_operator_characters: null,
      p_model_calls: 2,
      p_classifier_ms: null,
      p_model_ms: null,
      p_tool_ms: null,
      p_first_token_ms: null,
    });
  });

  it("passes the prompt cache figures and the turn's timing when the turn has them", () => {
    const measured: ReceiptData = {
      ...receipt,
      cacheReadInputTokens: 1_500,
      cacheWriteInputTokens: 0,
      timing: { classifierMs: 301.6, modelCallMs: [400.2, 380.4], toolCallMs: [{ name: "confirm_appointment", ms: 44.4 }], totalMs: 900 },
    };
    expect(receiptRecordArguments(measured)).toMatchObject({
      p_cache_read_input_tokens: 1_500,
      p_cache_write_input_tokens: 0,
      p_model_calls: 2,
      p_classifier_ms: 302,
      p_model_ms: 781,
      p_tool_ms: 44,
      p_first_token_ms: null,
    });
    // A turn with no model tokens used no cache.
    expect(receiptRecordArguments({ ...receipt, inputTokens: 0, outputTokens: 0 })).toMatchObject({ p_cache_read_input_tokens: 0, p_cache_write_input_tokens: 0 });
  });

  it("passes no cost, so the database computes it", () => {
    expect(Object.keys(receiptRecordArguments(receipt)).some((key) => key.includes("cost"))).toBe(false);
  });

  it("counts characters as code points and segments by encoding", () => {
    expect(characterCount("yes")).toBe(3);
    expect(characterCount("ok 👍")).toBe(4);
    expect(messageSegments("a".repeat(160), "sms")).toBe(1);
    expect(messageSegments("a".repeat(161), "sms")).toBe(2);
    expect(messageSegments("👍", "sms")).toBe(1);
    expect(messageSegments("anything", "voice")).toBe(0);
  });
});
