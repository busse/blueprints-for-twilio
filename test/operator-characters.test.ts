// The Conversation Intelligence character reader. The costs stack suite
// runs the same cases through its SQL twin.

import { describe, expect, it } from "vitest";

import { operatorCharacterPartsOf, operatorCharactersOf, operatorEventCostOf, operatorKindOf, operatorPartOf } from "../src/domain/operator-characters";
import { computeReceiptCost } from "../src/domain/costs";
import { priceListVersion } from "../src/domain/prices";
import { OPERATOR_PAYLOAD_CASES } from "./operator-payload-cases";

const EXPECTED: Readonly<Record<string, number | null>> = {
  "one summary, as Twilio sends it": 1_842,
  "two results add up": 4_868,
  "results under data": 15,
  "zero characters": 0,
  "a seeded event": null,
  "no results": null,
  "a missing output count": null,
  "a count as text": null,
  "a fractional count": null,
  "a negative count": null,
  "one good result and one without counts": null,
  "a result that isn't an object": null,
  "a payload too large to store": null,
  "a form body": null,
  "three custom results, as Twilio sent them": 6_285,
  "a Twilio-authored and a custom result": 1_842 + 2_017,
  "a custom result with no operator id": 2_017,
};

/** [Twilio-authored, custom input, custom output] for every case that has characters. */
const EXPECTED_PARTS: Readonly<Record<string, readonly [number, number, number]>> = {
  "one summary, as Twilio sends it": [1_842, 0, 0],
  "two results add up": [4_868, 0, 0],
  "results under data": [15, 0, 0],
  "zero characters": [0, 0, 0],
  "three custom results, as Twilio sent them": [0, 6_159, 126],
  "a Twilio-authored and a custom result": [1_842, 1_995, 22],
  "a custom result with no operator id": [0, 1_995, 22],
};

const EXPECTED_KIND: Readonly<Record<string, string | null>> = {
  "one summary, as Twilio sends it": "twilio_authored",
  "two results add up": "twilio_authored",
  "results under data": "twilio_authored",
  "zero characters": "twilio_authored",
  "one good result and one without counts": "mixed",
  "a missing output count": "twilio_authored",
  "a count as text": "twilio_authored",
  "a fractional count": "twilio_authored",
  "a negative count": "twilio_authored",
  "a result that isn't an object": "custom",
  "three custom results, as Twilio sent them": "custom",
  "a Twilio-authored and a custom result": "mixed",
  "a custom result with no operator id": "custom",
};

describe("operatorCharactersOf", () => {
  for (const [name, payload] of OPERATOR_PAYLOAD_CASES) {
    it(name, () => {
      expect(name in EXPECTED, `no expectation for ${name}`).toBe(true);
      expect(operatorCharactersOf(payload)).toBe(EXPECTED[name]);
    });
  }

  it("splits the characters by kind exactly where it reads them", () => {
    for (const [name, payload] of OPERATOR_PAYLOAD_CASES) {
      const parts = EXPECTED_PARTS[name];
      expect(operatorCharacterPartsOf(payload), name).toEqual(parts ? { twilioAuthored: parts[0], customInput: parts[1], customOutput: parts[2] } : null);
      expect(operatorPartOf(payload, "custom_input") === null, name).toBe(operatorCharactersOf(payload) === null);
    }
  });

  it("names the kind of every result in a payload", () => {
    for (const [name, payload] of OPERATOR_PAYLOAD_CASES) expect(operatorKindOf(payload), name).toBe(EXPECTED_KIND[name] ?? null);
  });

  it("prices each part at its own price, and a part with no price makes the result unpriced", () => {
    const parts = { twilioAuthored: 1_842, customInput: 1_995, customOutput: 22 };
    // 1,842 × 5,000 ÷ 1,000 = 9,210, 1,995 × 2,000 ÷ 1,000 = 3,990, 22 × 18,000 ÷ 1,000 = 396.
    expect(operatorEventCostOf(parts, priceListVersion("2026-12-12"))).toEqual({ costMicroUsd: 9_210 + 3_990 + 396, unpriced: false });
    expect(operatorEventCostOf(parts, priceListVersion("2026-12-11"))).toEqual({ costMicroUsd: 9_210, unpriced: true });
    expect(operatorEventCostOf({ ...parts, customInput: 0, customOutput: 0 }, priceListVersion("2026-12-11"))).toEqual({ costMicroUsd: 9_210, unpriced: false });
    expect(operatorEventCostOf(parts, null)).toEqual({ costMicroUsd: 0, unpriced: true });
  });

  it("covers every expectation", () => {
    expect(OPERATOR_PAYLOAD_CASES.map(([name]) => name).sort()).toEqual(Object.keys(EXPECTED).sort());
  });

  it("prices a measured summary at $0.005 per 1,000 characters", () => {
    // The two summaries of December 11, 2026: 3,026 and 1,842 characters.
    const cost = (characters: number) =>
      computeReceiptCost(
        {
          modelName: "claude-haiku-5-5",
          inputTokens: 0,
          cacheReadInputTokens: 0,
          cacheWriteInputTokens: 0,
          outputTokens: 0,
          outboundSegments: 0,
          inboundSegments: 0,
          voiceSeconds: 0,
          orchestratorCharacters: 0,
          memoryGenerationCharacters: 0,
          memoryRecalls: 0,
          transcriptionSeconds: 0,
          intelligenceOperatorCharacters: characters,
        },
        priceListVersion("2026-12-11"),
      ).totalMicroUsd;
    expect([cost(3_026), cost(1_842)]).toEqual([15_130, 9_210]);
  });
});
