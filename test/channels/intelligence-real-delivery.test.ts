// The Conversation Intelligence webhook with the first real delivery of
// custom operator results (test/fixtures/intelligence/), scrubbed of every
// id. One webhook carried three results. Each one must be stored as its own
// row, read by its displayName, priced as the kind of operator it came
// from, and read by the supervision rules. No network and no database.

import { describe, expect, it } from "vitest";

import { routeAndStore, type FlagRecord, type IntelligenceDependencies, type IntelligenceEventRecord, type IntelligenceLogEntry } from "../../src/channels/intelligence/handler";
import { readEventFields, storedResultsOf } from "../../src/channels/intelligence/payload";
import {
  createdOperatorIdsOf,
  operatorCharacterPartsOf,
  operatorCharactersOf,
  operatorKindBasisOf,
  operatorKindOf,
  operatorKindOfId,
  summarizeOperatorCost,
  TWILIO_AUTHORED_OPERATOR_IDS,
  type OperatorCostRow,
} from "../../src/domain/operator-characters";
import { priceListVersion } from "../../src/domain/prices";
import { flagsFromResults } from "../../src/supervision/flags";
import { readSupervisionResults } from "../../src/supervision/operators";
import { SENTIMENT_OPERATOR_ID, SUMMARY_OPERATOR_ID } from "../../scripts/twilio/resource-bodies";
import {
  customOperatorBody,
  DISTINCT_OPERATOR_IDS,
  DISTINCT_RESULT_IDS,
  FIXTURE_CHARACTERS,
  storedCustomOperatorPayload,
  withDistinctIds,
} from "../fixtures/intelligence/custom-operators";

const CONVERSATION = "conv_conversation_01kcrealdelivery0000000001";
const NAMES = ["Third-party availability", "Availability before rebooking", "Assistant follow-through"];

const deliver = async (body: unknown, createdOperatorIds: ReadonlySet<string> = new Set()) => {
  const stored: IntelligenceEventRecord[] = [];
  const flags: FlagRecord[] = [];
  const logs: IntelligenceLogEntry[] = [];
  const keys = new Set<string>();
  const dependencies: IntelligenceDependencies = {
    signing: { sharedKey: null, authToken: null } as unknown as IntelligenceDependencies["signing"],
    findFirm: async (conversationId) =>
      conversationId === (body as { conversationId: string }).conversationId
        ? {
            kind: "found",
            firm: "saltmarsh",
            store: async (event) => {
              if (keys.has(event.eventKey)) return "duplicate";
              keys.add(event.eventKey);
              stored.push(event);
              return "recorded";
            },
            recordFlag: async (flag) => (flags.push(flag), "recorded"),
          }
        : { kind: "not_found" },
    log: (entry) => logs.push(entry),
    createdOperatorIds,
  };
  const rawBody = JSON.stringify(body);
  const send = () => routeAndStore(dependencies, { format: "json", body, parsed: true, rawBody, bodyBytes: rawBody.length });
  return { stored, flags, logs, send };
};

describe("the real delivery's shape", () => {
  it("carries three results with displayName, metadata.system, and executionDetails, and no event id of its own", () => {
    const body = customOperatorBody();
    expect(body.operatorResults).toHaveLength(3);
    expect(body.operatorResults.map((result) => result.operator.displayName)).toEqual(NAMES);
    for (const result of body.operatorResults) {
      expect(result.operator).not.toHaveProperty("name");
      expect(result).toMatchObject({
        outputFormat: "JSON",
        metadata: { system: { resolvedModel: expect.any(String), inputTruncated: false, inputCharacters: expect.any(Number), outputCharacters: expect.any(Number) } },
        executionDetails: { trigger: { on: "CONVERSATION_END" }, channels: ["VOICE"] },
      });
    }
    expect(body).not.toHaveProperty("id");
    expect(body).not.toHaveProperty("eventId");
  });

  it("names each operator by its displayName, never by its id", () => {
    const fields = readEventFields({ ...customOperatorBody(), operatorResults: [customOperatorBody().operatorResults[1]] });
    expect(fields.operatorName).toBe("Availability before rebooking");
  });
});

describe("one row for each result", () => {
  it("stores all three results as their own rows, keyed by each result's id", async () => {
    const created = new Set([DISTINCT_OPERATOR_IDS[0], DISTINCT_OPERATOR_IDS[1]]);
    const run = await deliver(withDistinctIds(CONVERSATION), created);
    expect(await run.send()).toEqual({ status: "stored" });
    expect(run.stored.map((event) => event.eventKey)).toEqual([...DISTINCT_RESULT_IDS]);
    expect(run.stored.map((event) => event.operatorName)).toEqual(NAMES);
    expect(run.stored.map((event) => event.operatorKindBasis)).toEqual(["created_by_app", "created_by_app", "assumed"]);
    for (const [index, event] of run.stored.entries()) {
      const results = (event.payload["body"] as { operatorResults: unknown[] }).operatorResults;
      expect(results).toEqual([withDistinctIds(CONVERSATION).operatorResults[index]]);
      expect(event.payload["format"]).toBe("json");
      const [input, output] = FIXTURE_CHARACTERS[index]!;
      expect(operatorCharactersOf(event.payload)).toBe(input + output);
      expect(operatorCharacterPartsOf(event.payload)).toEqual({ twilioAuthored: 0, customInput: input, customOutput: output });
      expect(operatorKindOf(event.payload)).toBe("custom");
    }
    expect(run.logs
        .filter((entry) => entry.event === "intelligence.stored")
        .map((entry) => entry as Record<string, unknown>)
        .map((entry) => [entry["result_index"], entry["event_key_source"]])).toEqual([
      [0, "result"],
      [1, "result"],
      [2, "result"],
    ]);
  });

  it("stores a retried delivery once", async () => {
    const run = await deliver(withDistinctIds(CONVERSATION));
    await run.send();
    expect(await run.send()).toEqual({ status: "duplicate" });
    expect(run.stored).toHaveLength(3);
  });

  it("keys the rows by the body and position when the results share an id, as in the scrubbed copy", async () => {
    const body = { ...customOperatorBody(), conversationId: CONVERSATION };
    const run = await deliver(body);
    await run.send();
    expect(run.stored).toHaveLength(3);
    const keys = run.stored.map((event) => event.eventKey);
    expect(new Set(keys).size).toBe(3);
    keys.forEach((key, index) => expect(key).toMatch(new RegExp(`^sha256:[0-9a-f]{64}:${index}$`)));
    expect(run.stored.map((event) => event.operatorKindBasis)).toEqual(["assumed", "assumed", "assumed"]);
    await run.send();
    expect(run.stored).toHaveLength(3);
  });

  it("keeps a delivery with one result as one row with the whole body, as before", async () => {
    const single = { ...withDistinctIds(CONVERSATION), operatorResults: [withDistinctIds(CONVERSATION).operatorResults[0]] };
    const rows = await storedResultsOf(single, JSON.stringify(single));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ eventKey: DISTINCT_RESULT_IDS[0], eventKeySource: "payload", body: single, resultIndex: null, resultCount: 1 });
  });

  it("keeps the results in the place the delivery had them", async () => {
    const body = { conversationId: CONVERSATION, data: { operatorResults: withDistinctIds(CONVERSATION).operatorResults, other: 1 } };
    const rows = await storedResultsOf(body, JSON.stringify(body));
    expect(rows.map((row) => (row.body as { data: { operatorResults: unknown[]; other: number } }).data.operatorResults.length)).toEqual([1, 1, 1]);
    expect((rows[0]!.body as { data: { other: number } }).data.other).toBe(1);
  });
});

describe("the supervision rules read every result of the real delivery", () => {
  it("reads all three and raises nothing, since the assistant moved nothing", async () => {
    const reading = readSupervisionResults(customOperatorBody());
    expect(reading.unparsed).toEqual([]);
    expect(reading.results.map((result) => result.value)).toEqual([
      { third_party: "none" },
      { rebooked: false, availability_confirmed: "not_applicable" },
      { followed_through: "yes", confidence: 0.98 },
    ]);
    expect(flagsFromResults(reading.results)).toEqual([]);
  });

  it("records a flag under the row of the result that raised it", async () => {
    const body = withDistinctIds(CONVERSATION);
    body.operatorResults[1]!.result = { rebooked: true, availability_confirmed: "no" };
    body.operatorResults[2]!.result = { followed_through: "no", confidence: 0.9 };
    const run = await deliver(body);
    await run.send();
    expect(run.flags.map((flag) => [flag.rule, flag.eventKey])).toEqual([
      ["rebooked_without_contractor_check", DISTINCT_RESULT_IDS[1]],
      ["assistant_did_not_follow_through", DISTINCT_RESULT_IDS[2]],
    ]);
  });
});

describe("an operator's kind", () => {
  it("is Twilio-authored only for an id Twilio publishes, which includes the two setup configures", () => {
    expect(TWILIO_AUTHORED_OPERATOR_IDS).toHaveLength(6);
    expect(TWILIO_AUTHORED_OPERATOR_IDS).toEqual(expect.arrayContaining([SENTIMENT_OPERATOR_ID, SUMMARY_OPERATOR_ID]));
    for (const id of TWILIO_AUTHORED_OPERATOR_IDS) expect(operatorKindOfId(id)).toBe("twilio_authored");
    expect(operatorKindOfId(DISTINCT_OPERATOR_IDS[0])).toBe("custom");
    expect(operatorKindOfId(null)).toBe("custom");
  });

  it("is custom by the app's own record for an operator it created, and custom by assumption otherwise", () => {
    const created = createdOperatorIdsOf({
      TWILIO_SUPERVISION_OPERATOR_THIRD_PARTY: ` ${DISTINCT_OPERATOR_IDS[0]} `,
      TWILIO_SUPERVISION_OPERATOR_AVAILABILITY: "",
      TWILIO_SUPERVISION_OPERATOR_FOLLOW_THROUGH: 7,
    });
    expect([...created]).toEqual([DISTINCT_OPERATOR_IDS[0]]);
    expect(operatorKindBasisOf(SUMMARY_OPERATOR_ID, created)).toBe("twilio_published_id");
    expect(operatorKindBasisOf(DISTINCT_OPERATOR_IDS[0], created)).toBe("created_by_app");
    expect(operatorKindBasisOf(DISTINCT_OPERATOR_IDS[1], created)).toBe("assumed");
    expect(operatorKindBasisOf(null, created)).toBe("assumed");
  });
});

describe("the real delivery's cost", () => {
  const rowsOf = async (receivedAt: string): Promise<OperatorCostRow[]> => {
    const run = await deliver(withDistinctIds(CONVERSATION));
    await run.send();
    return run.stored.map((event) => {
      const parts = operatorCharacterPartsOf(event.payload);
      return {
        received_at: receivedAt,
        conversation_id: event.conversationId,
        operator_characters: operatorCharactersOf(event.payload),
        twilio_authored_characters: parts?.twilioAuthored ?? null,
        custom_input_characters: parts?.customInput ?? null,
        custom_output_characters: parts?.customOutput ?? null,
        operator_kind: operatorKindOf(event.payload),
        operator_kind_basis: event.operatorKindBasis,
      };
    });
  };

  it("prices input at $0.002 and output at $0.018 per 1,000 characters from version 2026-12-12", async () => {
    // 1,995 × 2,000 ÷ 1,000 = 3,990 and 22 × 18,000 ÷ 1,000 = 396, and so on for the other two.
    const summary = summarizeOperatorCost(await rowsOf("2026-12-12T15:00:00Z"));
    expect(summary).toEqual({
      events: 3,
      measured_events: 3,
      unmeasured_events: 0,
      unpriced_events: 0,
      measured_conversations: 1,
      characters: 6_285,
      twilio_authored_characters: 0,
      custom_input_characters: 6_159,
      custom_output_characters: 126,
      assumed_custom_events: 3,
      cost_micro_usd: 3_990 + 396 + (4_404 + 1_080) + (3_924 + 792),
    });
  });

  it("counts them as unpriced under an earlier version, never at the Twilio-authored rate", async () => {
    const summary = summarizeOperatorCost(await rowsOf("2026-12-11T19:07:48Z"));
    expect(summary).toMatchObject({ measured_events: 3, unpriced_events: 3, cost_micro_usd: 0 });
    // The single rate the earlier code used would have said 31,425 micro-dollars.
    expect(priceListVersion("2026-12-11")!.lines.find((line) => line.item === "intelligence_operator_characters")?.priceMicroUsd).toBe(5_000);
  });

  it("reads the stored copy whole the same way", () => {
    expect(operatorCharactersOf(storedCustomOperatorPayload())).toBe(6_285);
    expect(operatorKindOf(storedCustomOperatorPayload())).toBe("custom");
  });
});
