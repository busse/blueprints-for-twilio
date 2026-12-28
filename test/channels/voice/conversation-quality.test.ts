// The voice channel's side of conversation quality: words for speech,
// which handoffs end a call, and merging speech that arrives in fragments.
// No Workers runtime here. workers-runtime.test.ts runs a whole call.
import { describe, expect, it } from "vitest";

import type { OfferedSlot } from "../../../src/agent/prompt";
import { createScriptedModel, type ScriptStep } from "../../../src/agent/scripted-model";
import { handleTurn, initialConversationState, type ConversationState } from "../../../src/agent/turn";
import { createPromptGate } from "../../../src/channels/voice/prompt-settling";
import { handoffEndsCall, speakable, speechText, SPOKEN, spokenReplyFor, spokenSlotOffer } from "../../../src/channels/voice/spoken-replies";
import { createWorld, NOW, OWN, OWN_FIRM_ID } from "../../agent/fixtures";

const ZONE = "America/New_York";

const voiceTurn = async (message: string, steps: readonly ScriptStep[], state: ConversationState = { ...initialConversationState, turns: 1 }) => {
  const world = createWorld();
  const scripted = createScriptedModel(steps);
  const result = await handleTurn(
    { firmId: OWN_FIRM_ID, senderPhone: OWN.phone, message, channel: "voice", receivedAt: NOW, state },
    { port: world.port, model: scripted.model },
  );
  const lookup = await world.port.loadContext({ firmId: OWN_FIRM_ID, senderPhone: OWN.phone, now: NOW });
  return { result, world, context: lookup.kind === "found" ? lookup.context : null };
};

describe("dates and times for speech (problem 8)", () => {
  it.each([
    ["Your inspection is still Monday, December 14 at 8 00am with Corin.", "Your inspection is still Monday, December 14th at 8 AM with Corin."],
    ["It's at 8:00am.", "It's at 8 AM."],
    ["How about 2:30pm on Dec 19?", "How about 2 30 PM on December 19th?"],
    ["Is 12:00pm or 12:00am better?", "Is noon or midnight better?"],
    ["We could do 16:00 on 2026-12-19.", "We could do 4 PM on December 19th, 2026."],
    ["Does 12/19 at 9 a.m. work?", "Does December 19th at 9 AM work?"],
    ["It's at 10 a.m. Is that right?", "It's at 10 AM. Is that right?"],
    ["Wednesday, December 16th at 10 AM", "Wednesday, December 16th at 10 AM"],
  ])("%j is said as %j", (written, said) => {
    expect(speechText(written)).toBe(said);
    // Saying it twice changes nothing.
    expect(speechText(speechText(written))).toBe(said);
  });

  it("rewrites model text before the symbols are removed, so no colon is lost into '8 00am'", () => {
    expect(speakable("Your inspection is Monday, December 14 at 8:00am.")).toBe("Your inspection is Monday, December 14th at 8 AM.");
  });

  it("keeps an adjuster's name as stored", () => {
    expect(speakable("Your inspection is with D'Arcy-Lee at 8:00am.")).toBe("Your inspection is with D'Arcy-Lee at 8 AM.");
  });
});

describe("a short offer of open times (problem 8)", () => {
  // Thursday, December 10 at 8:53pm: Friday at 11 and noon, then Monday at 8.
  const now = new Date("2026-12-11T01:53:00.000Z");
  const slots: OfferedSlot[] = [
    { slotId: "slot-1", startsAt: "2026-12-11T16:00:00.000Z", endsAt: "2026-12-11T18:00:00.000Z" },
    { slotId: "slot-2", startsAt: "2026-12-11T17:00:00.000Z", endsAt: "2026-12-11T19:00:00.000Z" },
    { slotId: "slot-3", startsAt: "2026-12-14T13:00:00.000Z", endsAt: "2026-12-14T15:00:00.000Z" },
  ];

  it("groups the times by day in one sentence", () => {
    expect(spokenSlotOffer("Corin", slots, ZONE, now)).toBe("Corin is free tomorrow at 11 AM or noon, or Monday at 8 AM. Which would you like?");
  });

  it("names the date for a day more than a week out, and asks about a single time", () => {
    expect(spokenSlotOffer("Corin", [slots[2]!], ZONE, new Date("2026-12-01T15:00:00.000Z"))).toBe("Corin is free Monday, December 14th at 8 AM. Does that work for you?");
  });
});

describe("which handoffs end a call (problem 6)", () => {
  it.each([
    ["the policyholder can't be helped", "cannot_help"],
    ["the model gives another reason", "other"],
  ] as const)("%s: the handoff is recorded and the caller stays on the line", async (_name, reason) => {
    const { result, context, world } = await voiceTurn("Can you do something else for me?", [{ toolCalls: [{ name: "hand_off_to_person", arguments: { reason } }] }]);
    expect(world.handoffs).toHaveLength(1);
    expect(handoffEndsCall(result)).toBe(false);
    expect(spokenReplyFor({ result, context, firmName: OWN.firmName })).toEqual({ text: SPOKEN.handoffStaying(OWN.firmName), endsCall: null });
  });

  it("two unclear turns record a handoff, and the call goes on", async () => {
    const first = await voiceTurn("hmm", [{ text: "Would you like to confirm it or move it?" }]);
    const second = await voiceTurn("idk", [{ text: "Could you tell me more?" }], first.result.nextState);
    expect(second.world.handoffs.map((handoff) => handoff.reason)).toEqual(["unclear"]);
    expect(spokenReplyFor({ result: second.result, context: second.context, firmName: OWN.firmName }).endsCall).toBeNull();
  });

  it("a failed request stays on the line with an apology", async () => {
    const { result, context } = await voiceTurn("Please confirm", [{ throws: "network down" }]);
    expect(spokenReplyFor({ result, context, firmName: OWN.firmName })).toEqual({ text: SPOKEN.failureStaying(OWN.firmName), endsCall: null });
  });

  it("a person-only topic ends the call", async () => {
    const { result, context } = await voiceTurn("Is my roof covered?", []);
    expect(spokenReplyFor({ result, context, firmName: OWN.firmName })).toEqual({ text: SPOKEN.handoffPersonOnly(OWN.firmName), endsCall: "handoff" });
  });

  it("a request for a person ends the call", async () => {
    const { result, context } = await voiceTurn("Let me talk to a person.", [{ toolCalls: [{ name: "hand_off_to_person", arguments: { reason: "asked_for_person" } }] }]);
    expect(spokenReplyFor({ result, context, firmName: OWN.firmName })).toEqual({ text: SPOKEN.handoffGeneral(OWN.firmName), endsCall: "handoff" });
  });

  it("the turn cap ends the call", async () => {
    const state = { ...initialConversationState, turns: 6, appointmentId: OWN.appointmentId, turnsWithoutAction: 5 };
    const { result, context } = await voiceTurn("Can we do Saturday?", [{ text: "What time on Saturday?" }], state);
    expect(result.flags).toContain("conversation_limit_reached");
    expect(spokenReplyFor({ result, context, firmName: OWN.firmName })).toEqual({ text: SPOKEN.handoffGeneral(OWN.firmName), endsCall: "handoff" });
  });
});

describe("the caller never hears a false correction (problem 1)", () => {
  it("speaks the appointment's state in place of a denial", async () => {
    const state: ConversationState = {
      ...initialConversationState,
      turns: 4,
      appointmentId: OWN.appointmentId,
      completedActions: [{ kind: "rescheduled", at: NOW.toISOString(), fromStartsAt: "2026-12-15T15:00:00.000Z", toStartsAt: OWN.startsAt }],
    };
    const { result, context } = await voiceTurn("Actually, I just realized, can I get Saturday evening?", [
      {
        text: "I need to correct my earlier messages. I did not move your inspection, and I did not check open times before listing them. Your inspection is still Monday, December 14 at 8 00am with Corin.",
      },
    ], state);
    const spoken = spokenReplyFor({ result, context, firmName: OWN.firmName });
    expect(spoken.text).toBe("Your inspection is on Wednesday, December 16th at 10 AM with Corin. What else can I help with?");
    expect(spoken.text).not.toMatch(/did not|correct|Monday/);
    expect(spoken.endsCall).toBeNull();
  });
});

describe("speech that arrives in fragments (problem 4)", () => {
  /** A wait that resolves when the test says so, so time is under the test's control. */
  const manualWait = () => {
    const waiting: (() => void)[] = [];
    return {
      wait: (_milliseconds: number) => new Promise<void>((resolve) => waiting.push(resolve)),
      tick: async () => {
        waiting.shift()?.();
        await Promise.resolve();
        await Promise.resolve();
      },
      pending: () => waiting.length,
    };
  };

  it("merges a prompt that arrives inside the settle window, and skips it when the SDK hands it over", async () => {
    const timer = manualWait();
    const gate = createPromptGate({ settleMs: 600, wait: timer.wait });
    gate.heard("Next Saturday.");
    expect(gate.take("Next Saturday.")).toBe("run");
    const settled = gate.settle("Next Saturday.");
    gate.heard("Anytime after 4pm.");
    await timer.tick();
    await timer.tick();
    expect(await settled).toBe("Next Saturday. Anytime after 4pm.");
    expect(gate.take("Anytime after 4pm.")).toBe("skip");
    expect(gate.newerArrived()).toBe(false);
  });

  it("runs at once when nothing else arrives", async () => {
    const timer = manualWait();
    const gate = createPromptGate({ settleMs: 600, wait: timer.wait });
    gate.heard("Confirm my inspection.");
    gate.take("Confirm my inspection.");
    const settled = gate.settle("Confirm my inspection.");
    await timer.tick();
    expect(await settled).toBe("Confirm my inspection.");
    expect(timer.pending()).toBe(0);
  });

  it("tells a running turn that the caller said more, and merges it for the rerun", () => {
    const gate = createPromptGate({ settleMs: 0, wait: async () => undefined });
    gate.heard("Next Saturday.");
    gate.take("Next Saturday.");
    expect(gate.newerArrived()).toBe(false);
    gate.heard("Anytime after 4pm.");
    expect(gate.newerArrived()).toBe(true);
    expect(gate.absorbNewer("Next Saturday.")).toBe("Next Saturday. Anytime after 4pm.");
    expect(gate.newerArrived()).toBe(false);
    expect(gate.take("Anytime after 4pm.")).toBe("skip");
  });

  it("a prompt that arrives after a turn is done is a turn of its own", async () => {
    const gate = createPromptGate({ settleMs: 0, wait: async () => undefined });
    gate.heard("Confirm it.");
    gate.take("Confirm it.");
    expect(await gate.settle("Confirm it.")).toBe("Confirm it.");
    // The turn wrote the confirmation, so the next prompt isn't merged into it.
    gate.heard("Thanks.");
    expect(gate.take("Thanks.")).toBe("run");
  });
});
