// The meter and the price list, each on its own. This file imports only from
// src/, so you can copy it with them. The demonstration's own tests are in
// test/demonstration.test.ts.
import { describe, expect, it } from "vitest";

import { estimateCost, formatMicroUsd, roundedLineCost } from "../src/costs";
import { characterCount, createMeter, estimateSegments, firstFigures } from "../src/meter";
import { PRICE_LIST_VERSIONS, priceListVersion, priceListVersionAt } from "../src/prices";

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

  it("leaves Conversation Orchestrator characters at 0 when the project doesn't use it, even when a text or the earlier usage is unknown", () => {
    const meter = createMeter({ modelName: "claude-haiku-5-5", startedAt: new Date(), usesConversationOrchestrator: false });
    meter.inboundText("Is my tuning on?");
    meter.inboundText(null);
    meter.outboundText("Yes.");
    expect(meter.finish(new Date()).usage).toMatchObject({ orchestratorCharacters: 0, inboundSegments: null, outboundSegments: 1 });
    expect(firstFigures({ modelName: "claude-haiku-5-5", startedAt: new Date(), earlierUsage: "unknown", usesConversationOrchestrator: false })).toMatchObject({ orchestratorCharacters: 0, inboundSegments: null });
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
