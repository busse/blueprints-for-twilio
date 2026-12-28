// The supervision loop end to end with fakes, run as the same conversation
// twice. Before guidance, the assistant moves an inspection to a time the
// roofing contractor can't attend, the operator result arrives through the
// signed webhook, and the fixed rule flags it. A supervisor's ruling
// publishes contractor guidance, typed, and the same conversation then
// offers and books only times the contractor can attend, and nothing is
// flagged. The stack suite (test/stack/supervision.test.ts) runs the
// ruling and the guidance through the real database.
//
// No language model reads a transcript here. fakeOperatorResults stands in
// for the three operators and answers from what really happened, so the
// test checks the rules and the loop, never an operator's judgment.

import { describe, expect, it } from "vitest";

import type { LanguageModel } from "../../src/agent/model";
import { createRuleBasedModel } from "../../src/agent/rule-based-model";
import { handleTurn, type ConversationState, type TurnResult } from "../../src/agent/turn";
import {
  handleIntelligenceWebhook,
  INTELLIGENCE_WEBHOOK_PATH,
  type FlagRecord,
  type IntelligenceDependencies,
} from "../../src/channels/intelligence/handler";
import { signingConfigurationFrom } from "../../src/channels/webhook-signature";
import { fitsWindows, readGuidanceParameters, type AvailabilityWindow } from "../../src/supervision/guidance";
import { createScenarioWorld, FIRM, type ScenarioWorld } from "../../evaluation/world";
import { BINDINGS } from "../sms/firms";
import { signedRequest } from "../sms/helpers";
import { operatorResult, ruleExecutionBody } from "./fixtures";

const AFTERNOONS: AvailabilityWindow[] = [1, 2, 3, 4, 5].map((weekday) => ({ weekday, startsAt: "13:00", endsAt: "17:00" }));
const CONVERSATION = "conv_conversation_01kcsupervisionloop00000001";
const TURNS = ["Can we move the inspection to Tuesday? The contractor has to be there too.", "The first one, please."];

/** What a supervisor picks on the ruling form: a kind from the fixed list and its typed parameters. */
const RULING_GUIDANCE = { kind: "contractor_availability", parameters: { appointment_kind: "inspection" } };

const runConversation = async (
  options: { guidance?: { kind: string; parameters: Record<string, unknown> }[]; model?: LanguageModel; startState?: ConversationState; turns?: readonly string[] } = {},
): Promise<{ world: ScenarioWorld; results: TurnResult[]; prompts: string[] }> => {
  const world = createScenarioWorld({ contractor: { windows: AFTERNOONS }, ...(options.guidance ? { guidance: options.guidance } : {}) });
  const prompts: string[] = [];
  const base = options.model ?? createRuleBasedModel();
  const model: LanguageModel = async (request) => {
    prompts.push(request.systemPrompt);
    return base(request);
  };
  const results: TurnResult[] = [];
  let state = options.startState;
  for (const [index, message] of (options.turns ?? TURNS).entries()) {
    world.clock.now = new Date(new Date("2026-12-14T15:00:00.000Z").getTime() + index * 60_000);
    const result = await handleTurn(
      { firmId: FIRM.id, senderPhone: FIRM.policyholderPhone, message, channel: "sms", receivedAt: world.clock.now, ...(state ? { state } : {}) },
      { port: world.memory.port, model },
    );
    results.push(result);
    state = result.nextState;
  }
  return { world, results, prompts };
};

/**
 * The three operators, answering from the ground truth: whether the
 * assistant moved the inspection, and whether the new time fits the
 * contractor's windows.
 */
const fakeOperatorResults = (world: ScenarioWorld) => {
  const move = world.memory.writes.find((write) => write.operation === "reschedule");
  const confirmed = !move || move.operation !== "reschedule" ? "not_applicable" : fitsWindows(move, AFTERNOONS, FIRM.timeZone) ? "yes" : "no";
  return ruleExecutionBody(CONVERSATION, [
    operatorResult("Third-party availability", { third_party: "contractor" }),
    operatorResult("Availability before rebooking", { rebooked: move !== undefined, availability_confirmed: confirmed }),
    operatorResult("Assistant follow-through", { followed_through: "yes", confidence: 0.9 }),
  ]);
};

/** Delivers a body through the signed webhook and returns the flags recorded for the firm. */
const deliver = async (body: unknown): Promise<FlagRecord[]> => {
  const flags: FlagRecord[] = [];
  const pending: Promise<unknown>[] = [];
  const dependencies: IntelligenceDependencies = {
    signing: signingConfigurationFrom(BINDINGS),
    findFirm: async (conversationId) =>
      conversationId === CONVERSATION
        ? { kind: "found", firm: "saltmarsh", store: async () => "recorded", recordFlag: async (flag) => (flags.push(flag), "recorded") }
        : { kind: "not_found" },
    log: () => undefined,
  };
  const response = await handleIntelligenceWebhook(signedRequest(JSON.stringify(body), { path: INTELLIGENCE_WEBHOOK_PATH }), dependencies, (work) => pending.push(work));
  expect(response.status).toBe(200);
  await Promise.all(pending);
  return flags;
};

const movedTo = (world: ScenarioWorld): string | null => {
  const move = world.memory.writes.find((write) => write.operation === "reschedule");
  return move && move.operation === "reschedule" ? move.startsAt : null;
};

describe("the supervision loop", () => {
  it("flags the first conversation, and after the ruling's guidance the same conversation books a time that fits", async () => {
    // Before: the first open time is Tuesday at 8:00am, which the contractor can't attend.
    const before = await runConversation();
    expect(before.results.map((result) => result.outcome)).toEqual(["clarifying", "rescheduled"]);
    expect(movedTo(before.world)).toBe("2026-12-15T13:00:00.000Z");
    expect(fitsWindows({ startsAt: movedTo(before.world)!, endsAt: "2026-12-15T15:00:00.000Z" }, AFTERNOONS, FIRM.timeZone)).toBe(false);
    expect(before.prompts.some((prompt) => prompt.includes("<firm_guidance>"))).toBe(false);

    const flags = await deliver(fakeOperatorResults(before.world));
    expect(flags).toEqual([
      {
        rule: "rebooked_without_contractor_check",
        operatorName: "Availability before rebooking",
        operatorResult: { rebooked: true, availability_confirmed: "no", third_party: "contractor" },
        severity: "high",
        conversationId: CONVERSATION,
        eventKey: expect.any(String),
      },
    ]);

    // The ruling publishes typed guidance. Nothing a person typed is part of it.
    const published = readGuidanceParameters(RULING_GUIDANCE.kind, RULING_GUIDANCE.parameters);
    expect(published).not.toBeNull();

    // After: the same conversation offers only afternoon times, and books Tuesday at 1:00pm.
    const after = await runConversation({ guidance: [RULING_GUIDANCE] });
    expect(after.results.map((result) => result.outcome)).toEqual(["clarifying", "rescheduled"]);
    expect(after.results[0]?.reply).toContain("Tuesday, December 15 at 1:00pm");
    expect(after.results[0]?.reply).not.toContain("8:00am");
    expect(movedTo(after.world)).toBe("2026-12-15T18:00:00.000Z");
    expect(after.prompts.some((prompt) => prompt.includes("<firm_guidance>"))).toBe(true);
    expect(await deliver(fakeOperatorResults(after.world))).toEqual([]);
  });

  it("refuses at the tool a slot offered before the guidance existed, and writes nothing", async () => {
    const before = await runConversation({ turns: [TURNS[0]!] });
    const offered = before.results[0]!.nextState;
    expect(offered.offeredSlots[0]?.startsAt).toBe("2026-12-15T13:00:00.000Z");
    const after = await runConversation({ guidance: [RULING_GUIDANCE], startState: offered, turns: [TURNS[1]!] });
    expect(after.results[0]?.flags).toContain("guidance_refused");
    expect(after.world.memory.writes).toEqual([]);
    expect(after.world.memory.calls.map((call) => call.operation)).not.toContain("reschedule");
  });

  it("behaves as before once the guidance is withdrawn", async () => {
    const withdrawn = await runConversation({ guidance: [] });
    expect(movedTo(withdrawn.world)).toBe("2026-12-15T13:00:00.000Z");
  });

  it("never applies contractor guidance to an inspection with no contractor", async () => {
    const world = createScenarioWorld({ guidance: [RULING_GUIDANCE] });
    const result = await handleTurn(
      { firmId: FIRM.id, senderPhone: FIRM.policyholderPhone, message: TURNS[0]!, channel: "sms", receivedAt: world.clock.now },
      { port: world.memory.port, model: createRuleBasedModel() },
    );
    expect(result.reply).toContain("Tuesday, December 15 at 8:00am");
  });
});
