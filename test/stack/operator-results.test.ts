// Conversation Intelligence operator results against the real local
// database. The first real delivery of custom operator results
// (test/fixtures/intelligence/) goes through the webhook's routing and
// storing code under Harbor Ridge's agent session, as production does, and
// the suite checks that:
//
// - all three results are stored as their own rows, each with its
//   operator's name, its characters split the way Twilio prices them, its
//   kind, and why it has that kind
// - a retried delivery stores nothing new
// - the firm's supervisor reads all three rows, and the agent and another
//   firm's supervisor read none
// - intelligence_operator_cost prices them exactly as its TypeScript twin
//   does, under the version in effect on the day each arrived
//
// It writes its own conversation and events, and moves their received
// times to fixed days, so it runs after the suites that count the seed.

import { beforeAll, describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";

import { flagUnder, storeUnder } from "../../src/channels/intelligence/index";
import { routeAndStore, type IntelligenceDependencies, type IntelligenceLogEntry } from "../../src/channels/intelligence/handler";
import { localDay } from "../../src/domain/outcomes";
import { summarizeOperatorCost, type OperatorCostRow } from "../../src/domain/operator-characters";
import { SUMMARY_OPERATOR_ID } from "../../scripts/twilio/resource-bodies";
import { customOperatorBody, FIXTURE_CHARACTERS } from "../fixtures/intelligence/custom-operators";
import { blueHeron, firmIdOf, firstUserWith, harborRidge, service, signInClient } from "./harness";

const RUN = Date.now().toString(36).padStart(10, "0").slice(-10);
const CONVERSATION = `conv_operator_results_${RUN}`;
const NAMES = ["Third-party availability", "Availability before rebooking", "Assistant follow-through"];
const RESULT_IDS = [1, 2, 3].map((index) => `intelligence_operatorresult_01kc${RUN}00000000000${index}`);
const OPERATOR_IDS = [1, 2, 3].map((index) => `intelligence_operator_01kc${RUN}00000000000${index}`);
const SUMMARY_RESULT_ID = `intelligence_operatorresult_01kc${RUN}000000000009`;

/** The real delivery, with this run's conversation and its own id for each result and operator. */
const realDelivery = () => {
  const body = customOperatorBody();
  return {
    ...body,
    conversationId: CONVERSATION,
    operatorResults: body.operatorResults.map((result, index) => ({
      ...result,
      id: RESULT_IDS[index]!,
      operator: { ...result.operator, id: OPERATOR_IDS[index]! },
    })),
  };
};

/** A Twilio-authored summary for the same conversation, in the shape a real summary delivery had. */
const summaryDelivery = () => ({
  conversationId: CONVERSATION,
  operatorResults: [
    {
      id: SUMMARY_RESULT_ID,
      operator: { id: SUMMARY_OPERATOR_ID, version: 6, parameters: {}, displayName: "Summary" },
      outputFormat: "TEXT",
      result: { text: "The policyholder confirmed the inspection." },
      metadata: { system: { latencyMs: 995, resolvedModel: "example-model", inputTruncated: false, inputCharacters: 1_603, outputCharacters: 239 } },
    },
  ],
});

let firmId = "";
let agent: { client: SupabaseClient; userId: string };
let supervisor: SupabaseClient;
let otherSupervisor: SupabaseClient;
const logs: IntelligenceLogEntry[] = [];

const deliver = (body: unknown) => {
  const dependencies: IntelligenceDependencies = {
    signing: { sharedKey: null, authToken: null } as unknown as IntelligenceDependencies["signing"],
    findFirm: async (conversationId) => {
      if (conversationId !== CONVERSATION) return { kind: "not_found" };
      const session = { client: agent.client, firmId, userId: agent.userId };
      return { kind: "found", firm: harborRidge.slug, store: storeUnder(session), recordFlag: flagUnder(session) };
    },
    log: (entry) => logs.push(entry),
    // The app created the first two operators. The third is priced as custom by assumption.
    createdOperatorIds: new Set([OPERATOR_IDS[0]!, OPERATOR_IDS[1]!]),
  };
  const rawBody = JSON.stringify(body);
  return routeAndStore(dependencies, { format: "json", body, parsed: true, rawBody, bodyBytes: rawBody.length });
};

const STORED_COLUMNS =
  "event_key, operator_name, operator_characters, twilio_authored_characters, custom_input_characters, custom_output_characters, operator_kind, operator_kind_basis";

beforeAll(async () => {
  firmId = await firmIdOf(harborRidge);
  agent = await signInClient(firstUserWith(harborRidge, (user) => user.active && user.role === "agent"));
  supervisor = (await signInClient(firstUserWith(harborRidge, (user) => user.active && user.role === "supervisor"))).client;
  otherSupervisor = (await signInClient(firstUserWith(blueHeron, (user) => user.active && user.role === "supervisor"))).client;
  const recorded = await agent.client.rpc("channel_conversation_record", {
    p_firm_id: firmId,
    p_conversation_id: CONVERSATION,
    p_channel: "voice",
    p_phone: null,
    p_call_sid: null,
  });
  expect(recorded.error, recorded.error?.message).toBeNull();
}, 60_000);

describe("the real delivery of three custom operator results", () => {
  it("stores each result as its own row, readable by the firm's supervisor", async () => {
    expect(await deliver(realDelivery())).toEqual({ status: "stored" });
    expect(logs.filter((entry) => entry.event === "intelligence.store_failed")).toEqual([]);
    const { data, error } = await supervisor.from("intelligence_events").select(STORED_COLUMNS).eq("conversation_id", CONVERSATION).order("event_key");
    expect(error, error?.message).toBeNull();
    expect(data).toEqual(
      RESULT_IDS.map((id, index) => {
        const [input, output] = FIXTURE_CHARACTERS[index]!;
        return {
          event_key: id,
          operator_name: NAMES[index],
          operator_characters: input + output,
          twilio_authored_characters: 0,
          custom_input_characters: input,
          custom_output_characters: output,
          operator_kind: "custom",
          operator_kind_basis: index < 2 ? "created_by_app" : "assumed",
        };
      }),
    );
  });

  it("stores a retried delivery once", async () => {
    expect(await deliver(realDelivery())).toEqual({ status: "duplicate" });
    const { count } = await service.from("intelligence_events").select("id", { count: "exact", head: true }).eq("conversation_id", CONVERSATION);
    expect(count).toBe(3);
  });

  it("stores a Twilio-authored summary as Twilio-authored, by its published id", async () => {
    expect(await deliver(summaryDelivery())).toEqual({ status: "stored" });
    const { data } = await supervisor.from("intelligence_events").select(STORED_COLUMNS).eq("event_key", SUMMARY_RESULT_ID).single();
    expect(data).toEqual({
      event_key: SUMMARY_RESULT_ID,
      operator_name: "Summary",
      operator_characters: 1_842,
      twilio_authored_characters: 1_842,
      custom_input_characters: 0,
      custom_output_characters: 0,
      operator_kind: "twilio_authored",
      operator_kind_basis: "twilio_published_id",
    });
  });

  it("is read by no agent and by no other firm's supervisor", async () => {
    expect((await agent.client.from("intelligence_events").select("id").eq("conversation_id", CONVERSATION)).data).toEqual([]);
    expect((await otherSupervisor.from("intelligence_events").select("id").eq("conversation_id", CONVERSATION)).data).toEqual([]);
  });

  it("refuses a basis outside the vocabulary", async () => {
    const refused = await agent.client.rpc("intelligence_event_record", {
      p_firm_id: firmId,
      p_conversation_id: CONVERSATION,
      p_event_key: `operator-results-${RUN}-bad`,
      p_operator_name: null,
      p_sentiment_label: null,
      p_sentiment_score: null,
      p_summary: null,
      p_payload: { format: "json", body: {} },
      p_operator_kind_basis: "guessed",
    });
    expect(refused.error?.code).toBe("23514");
  });
});

describe("intelligence_operator_cost prices each kind as its twin does", () => {
  const RANGE = { p_from: "2026-12-01", p_to: "2026-12-31" };

  beforeAll(async () => {
    // The first custom result arrives on December 11, before version
    // 2026-12-12 priced custom operators. The rest arrive on December 12.
    const move = async (eventKey: string, receivedAt: string) => {
      const { error } = await service.from("intelligence_events").update({ received_at: receivedAt }).eq("firm_id", firmId).eq("event_key", eventKey);
      expect(error, error?.message).toBeNull();
    };
    await move(RESULT_IDS[0]!, "2026-12-11T19:07:48Z");
    for (const key of [RESULT_IDS[1]!, RESULT_IDS[2]!, SUMMARY_RESULT_ID]) await move(key, "2026-12-12T15:00:00Z");
  });

  it("agrees with summarizeOperatorCost over the firm's rows in the range", async () => {
    const { data, error } = await supervisor.rpc("intelligence_operator_cost", { p_firm_id: firmId, ...RANGE });
    expect(error, error?.message).toBeNull();
    const rows = await service
      .from("intelligence_events")
      .select("received_at, conversation_id, operator_characters, twilio_authored_characters, custom_input_characters, custom_output_characters, operator_kind, operator_kind_basis")
      .eq("firm_id", firmId);
    expect(rows.error).toBeNull();
    const inRange = (rows.data as unknown as OperatorCostRow[]).filter((row) => {
      const day = localDay(row.received_at, harborRidge.timeZone);
      return day >= RANGE.p_from && day <= RANGE.p_to;
    });
    expect(data).toEqual({ from: RANGE.p_from, to: RANGE.p_to, ...summarizeOperatorCost(inRange) });
  });

  it("prices this conversation's results at the custom rates from December 12, and the one before as unpriced", async () => {
    const rows = await service
      .from("intelligence_events")
      .select("received_at, conversation_id, operator_characters, twilio_authored_characters, custom_input_characters, custom_output_characters, operator_kind, operator_kind_basis")
      .eq("conversation_id", CONVERSATION);
    const summary = summarizeOperatorCost(rows.data as unknown as OperatorCostRow[]);
    // December 12: 2,202 × 2 + 60 × 18 = 5,484, 1,962 × 2 + 44 × 18 = 4,716, and the summary's 1,842 × 5 = 9,210.
    expect(summary).toEqual({
      events: 4,
      measured_events: 4,
      unmeasured_events: 0,
      unpriced_events: 1,
      measured_conversations: 1,
      characters: 6_285 + 1_842,
      twilio_authored_characters: 1_842,
      custom_input_characters: 6_159,
      custom_output_characters: 126,
      assumed_custom_events: 1,
      cost_micro_usd: 5_484 + 4_716 + 9_210,
    });
  });
});
