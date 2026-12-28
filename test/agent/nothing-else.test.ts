// A person who needs nothing more, and the model's notes to itself. Both
// come from a real call on December 11, 2026: the caller heard "The
// policyholder wants to ..." spoken aloud, and "no, I'm good" after a
// confirmation filed a handoff for a callback nobody needed.
import { describe, expect, it } from "vitest";

import { isNarration } from "../../src/agent/guardrail";
import { MESSAGES } from "../../src/agent/messages";
import { invitesNothingElse, isNothingElse } from "../../src/agent/plain-intents";
import { createScriptedModel, type ScriptStep } from "../../src/agent/scripted-model";
import { handleTurn, initialConversationState, type ConversationState } from "../../src/agent/turn";
import { SPOKEN, spokenReplyFor } from "../../src/channels/voice/spoken-replies";
import { createWorld, NOW, OWN, OWN_FIRM_ID } from "./fixtures";

const WHEN = "Wednesday, December 16 at 10:00am";
const confirm = { toolCalls: [{ name: "confirm_appointment", arguments: {} }] };

const turn = async (
  message: string,
  steps: readonly ScriptStep[],
  options: { world?: ReturnType<typeof createWorld>; state?: ConversationState; channel?: "sms" | "voice" } = {},
) => {
  const world = options.world ?? createWorld();
  const scripted = createScriptedModel(steps);
  const sentences: string[] = [];
  const channel = options.channel ?? "voice";
  const result = await handleTurn(
    { firmId: OWN_FIRM_ID, senderPhone: OWN.phone, message, channel, receivedAt: NOW, ...(options.state ? { state: options.state } : {}) },
    { port: world.port, model: scripted.model, ...(channel === "voice" ? { onReplySentence: (sentence: string) => sentences.push(sentence) } : {}) },
  );
  return { result, world, scripted, sentences };
};

const NOTHING_ELSE = [
  "No",
  "No.",
  "no, I'm good",
  "Nope, that's all",
  "I'm all set",
  "That's it, thanks",
  "No thank you",
  "Thanks",
  "Goodbye",
  "No thanks, bye",
  "Nothing else",
  "No, that's everything. Thank you so much",
];

const NEAR_MISSES = [
  "no, I need to move it",
  "no good, that time doesn't work",
  "I'm good with Thursday",
  "No, can you move it to Friday",
  "Yes",
  "Okay",
  "Good",
  "no good",
  "No, that's not right",
  "Thanks, but is my roof covered",
  "No thanks?",
  "No, 2pm is better",
  "Yes there is one more thing",
];

describe("a message that says nothing more is needed", () => {
  it.each(NOTHING_ELSE)("reads %j as nothing more", (message) => {
    expect(isNothingElse(message)).toBe(true);
  });

  it.each(NEAR_MISSES)("reads %j as something else", (message) => {
    expect(isNothingElse(message)).toBe(false);
  });

  it("knows which replies invite it", () => {
    expect(invitesNothingElse(MESSAGES.confirmed(WHEN))).toBe(true);
    expect(invitesNothingElse(SPOKEN.confirmed("Wednesday, December 16th at 10 AM"))).toBe(true);
    expect(invitesNothingElse(MESSAGES.currentState(WHEN, "Corin", true))).toBe(true);
    expect(invitesNothingElse(MESSAGES.clarify(WHEN))).toBe(false);
    expect(invitesNothingElse("Does that time still work for you?")).toBe(false);
  });
});

describe("nothing more after a confirmation", () => {
  it("gets the fixed closing reply with no model call, no write, and no handoff, and a call ends", async () => {
    const world = createWorld();
    const first = await turn("Yes, confirm it please", [confirm], { world });
    expect(first.result.outcome).toBe("confirmed");
    const writesBefore = world.writes.length;
    const { result, scripted } = await turn("no, I'm good", [{ text: "Is there anything else?" }], { world, state: first.result.nextState });
    expect(scripted.requests).toHaveLength(0);
    expect(result.receipt.modelCalls).toBe(0);
    expect(result.reply).toBe(MESSAGES.closing(OWN.firmName));
    expect(result.flags).toContain("conversation_closed");
    expect(result.handoff).toBeNull();
    expect(world.handoffs).toHaveLength(0);
    expect(world.writes).toHaveLength(writesBefore);
    const lookup = await world.port.loadContext({ firmId: OWN_FIRM_ID, senderPhone: OWN.phone, now: NOW });
    const spoken = spokenReplyFor({ result, context: lookup.kind === "found" ? lookup.context : null, firmName: OWN.firmName });
    expect(spoken).toEqual({ text: SPOKEN.closing(OWN.firmName), endsCall: "nothing_else" });
  });

  it.each(NOTHING_ELSE)("closes on %j by text too", async (message) => {
    const world = createWorld();
    const first = await turn("Yes, confirm it please", [confirm], { world, channel: "sms" });
    const { result, scripted } = await turn(message, [], { world, state: first.result.nextState, channel: "sms" });
    expect(scripted.requests).toHaveLength(0);
    expect(result.reply).toBe(MESSAGES.closing(OWN.firmName));
    expect(world.handoffs).toHaveLength(0);
  });

  it("sends a near miss to the model as before", async () => {
    const world = createWorld();
    const first = await turn("Yes, confirm it please", [confirm], { world });
    const { result, scripted } = await turn("no, I need to move it", [{ text: "Which day works better for you?" }], { world, state: first.result.nextState });
    expect(scripted.requests).toHaveLength(1);
    expect(result.flags).not.toContain("conversation_closed");
  });

  it("reads no as an answer to a question about the time, not as the end", async () => {
    const state: ConversationState = {
      ...initialConversationState,
      transcript: [{ from: "assistant", text: `Your inspection is on ${WHEN} with Corin. Does that time still work for you?` }],
    };
    const { result, scripted } = await turn("No", [{ text: "Which day works better for you?" }], { state });
    expect(scripted.requests).toHaveLength(1);
    expect(result.flags).not.toContain("conversation_closed");
  });
});

describe("a decline is never unclear", () => {
  it("files no unclear handoff after a clarifying question", async () => {
    const state: ConversationState = { ...initialConversationState, turns: 1, appointmentId: OWN.appointmentId, unclearTurnsInRow: 1 };
    const { result, world } = await turn("no, I'm good", [{ text: "Okay. Can I help with anything about your inspection?" }], { state });
    expect(result.outcome).not.toBe("handed_off");
    expect(world.handoffs).toHaveLength(0);
  });

  it("closes instead of handing off at the turn cap", async () => {
    const state: ConversationState = { ...initialConversationState, turns: 5, appointmentId: OWN.appointmentId, turnsWithoutAction: 5 };
    const { result, world } = await turn("No thank you", [{ text: "Okay." }], { state });
    expect(result.flags).toContain("conversation_closed");
    expect(world.handoffs).toHaveLength(0);
  });

  it("is never answered with the confirm-or-move question after a confirmation", async () => {
    const world = createWorld();
    const first = await turn("Yes, confirm it please", [confirm], { world });
    const { result } = await turn("ok great", [{ text: "Your inspection is confirmed for Wednesday." }], { world, state: first.result.nextState });
    expect(result.flags).toContain("action_misstated");
    expect(result.reply).not.toContain("or help you move it");
    expect(result.reply).toContain("What else can I help with?");
  });
});

describe("the model's notes to itself", () => {
  it("knows a note from a reply", () => {
    expect(isNarration("The policyholder wants to confirm the inspection.")).toBe(true);
    expect(isNarration("The caller is asking about Tuesday.")).toBe(true);
    expect(isNarration("They want to move it to Friday.")).toBe(true);
    expect(isNarration("I'll call the tool to confirm.")).toBe(true);
    expect(isNarration("Which day works best for you?")).toBe(false);
    expect(isNarration("I can only help with your own inspection.")).toBe(false);
  });

  it("never speaks a note written before a tool call", async () => {
    const { result, sentences } = await turn("Yes, confirm it please", [{ text: "The policyholder wants to confirm. ", ...confirm }]);
    expect(sentences).toEqual([]);
    expect(result.outcome).toBe("confirmed");
    expect(result.reply).toContain(MESSAGES.confirmed(WHEN));
    expect(result.reply).not.toMatch(/policyholder/i);
  });

  it("drops a note from a spoken reply before the first sentence goes out", async () => {
    const { result, sentences } = await turn("I need to change the visit, my daughter has work", [
      { text: "The policyholder wants to move the inspection. Which day works best for you?" },
    ]);
    expect(sentences).toEqual(["Which day works best for you?"]);
    expect(result.reply).toBe("Which day works best for you?");
    expect(result.replyAfterStream).toBe("");
    expect(result.flags).toContain("narration_removed");
  });

  it("drops a note from a text reply", async () => {
    const { result } = await turn("I need to change the visit, my daughter has work", [{ text: "They want to move it. Which day works for you?" }], { channel: "sms" });
    expect(result.reply).not.toMatch(/They want/);
    expect(result.reply).toContain("Which day works for you?");
  });

  it("replaces a reply that is only a note", async () => {
    const { result, sentences } = await turn("I need to change the visit, my daughter has work", [{ text: "The policyholder wants to move." }]);
    expect(sentences).toEqual([]);
    expect(result.reply).not.toMatch(/policyholder/i);
    expect(result.flags).toContain("reply_replaced");
  });
});
