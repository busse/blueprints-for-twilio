// When an offered time is booked at once, and when it's read back first. Only
// a plain choice of a time the policyholder surely heard books by itself.
// Everything else gets one short question, and a plain yes books it. No
// model answers here unless a test says so.

import { describe, expect, it } from "vitest";

import type { OfferedSlot } from "../../src/agent/prompt";
import { createScriptedModel, type ScriptStep } from "../../src/agent/scripted-model";
import { handleTurn, initialConversationState, type ConversationState } from "../../src/agent/turn";
import { fromStoredState, toStoredState } from "../../src/channels/sms/records";
import { spokenReplyFor } from "../../src/channels/voice/spoken-replies";
import { createMemoryPort } from "../../src/agent/memory-port";
import { ASK_FIRST, BOOKED_VISIT, LISTED, LIST_SENT_AT, PLAIN_CHOICES } from "./choice-messages";
import { createWorld, NOW, otherFirm, OWN, OWN_FIRM_ID, ownFirm } from "./fixtures";

/** The visit is on Wednesday, December 16 at 10:00am. */
const THURSDAY_NINE = "2026-12-17T14:00:00.000Z";
const THURSDAY_TWO = "2026-12-17T19:00:00.000Z";
const THURSDAY_THREE = "2026-12-17T20:00:00.000Z";
const FRIDAY_NINE = "2026-12-18T14:00:00.000Z";
const MONDAY_ELEVEN = "2026-12-21T16:00:00.000Z";
const WEDNESDAY_ONE = "2026-12-16T18:00:00.000Z";
const MIXED = [THURSDAY_NINE, FRIDAY_NINE, MONDAY_ELEVEN];

const offer = (startsAts: readonly string[]): OfferedSlot[] =>
  startsAts.map((startsAt, index) => ({ slotId: `slot-${index + 1}`, startsAt, endsAt: new Date(Date.parse(startsAt) + 7_200_000).toISOString() }));

const CHANNELS = ["sms", "voice"] as const;
type Channel = (typeof CHANNELS)[number];

const talk = (channel: Channel, offered: readonly string[], steps: readonly ScriptStep[] = [{ text: "Which time works for you?" }], start: Partial<ConversationState> = {}) => {
  const world = createWorld();
  let state: ConversationState = { ...initialConversationState, turns: 1, appointmentId: OWN.appointmentId, offeredSlots: offer(offered), ...start };
  const say = async (message: string) => {
    const result = await handleTurn(
      { firmId: OWN_FIRM_ID, senderPhone: OWN.phone, message, channel, receivedAt: NOW, state },
      { port: world.port, model: createScriptedModel(steps).model },
    );
    // Texts keep only what the database stores.
    state = channel === "sms" ? { ...fromStoredState(toStoredState(result.nextState))!, appointmentId: result.nextState.appointmentId } : result.nextState;
    return result;
  };
  const booked = () => world.writes.map((write) => ("startsAt" in write ? write.startsAt : write.operation));
  return { say, booked, state: () => state };
};

describe.each(CHANNELS)("choosing an offered time, on %s", (channel) => {
  it.each([
    ["the second one", FRIDAY_NINE],
    ["The second one, please.", FRIDAY_NINE],
    ["Can we do the second one?", FRIDAY_NINE],
    ["option 3", MONDAY_ELEVEN],
    ["the last one", MONDAY_ELEVEN],
    ["Thursday at 9", THURSDAY_NINE],
    ["Let's do Thursday", THURSDAY_NINE],
    ["Friday works", FRIDAY_NINE],
    ["noon on Monday", null],
    ["11am works for me", MONDAY_ELEVEN],
  ])("a plain choice books at once: %s", async (message, startsAt) => {
    const { say, booked } = talk(channel, MIXED);
    await say(message);
    expect(booked()).toEqual(startsAt ? [startsAt] : []);
  });

  it.each([
    ["the second", FRIDAY_NINE],
    ["second please", FRIDAY_NINE],
    ["What about Thursday?", THURSDAY_NINE],
    ["How about the last one?", MONDAY_ELEVEN],
    ["Hold on, the second one", FRIDAY_NINE],
    ["I think Friday", FRIDAY_NINE],
    ["the last", MONDAY_ELEVEN],
    ["11 works for me", MONDAY_ELEVEN],
    ["Let me get the Monday option", MONDAY_ELEVEN],
  ])("anything less plain is read back once, and a yes books it: %s", async (message, startsAt) => {
    const { say, booked } = talk(channel, MIXED);
    const asked = await say(message);
    expect(booked()).toEqual([]);
    expect(asked.reply).toMatch(/^That's [A-Z][a-z]+, December \d+ at \d+:00am\. Should I book it\?$/);
    const answered = await say("Yes, please.");
    expect(booked()).toEqual([startsAt]);
    expect(answered.outcome).toBe("rescheduled");
  });

  it.each(["One second", "One second, please", "a second please", "Just a second.", "Hold on", "hang on a minute", "Give me a second", "Hold on, let me check my calendar"])("waits when asked to: %s", async (message) => {
    const { say, booked } = talk(channel, MIXED, [{ toolCalls: [{ name: "reschedule_appointment", arguments: { slot_id: "slot-2" } }] }]);
    expect((await say(message)).reply).toBe("Of course. Take your time.");
    expect(booked()).toEqual([]);
    await say("the second one");
    expect(booked()).toEqual([FRIDAY_NINE]);
  });

  it.each(["I'll be at work Thursday", "I work Thursday", "I'm busy Thursday", "I can't do Thursday", "Thursday is bad", "Not Thursday", "I have work Thursday at 9", "Thursday won't work"])(
    "never books a time they can't make, even when the model picks it: %s",
    async (message) => {
      const { say, booked } = talk(channel, MIXED, [{ toolCalls: [{ name: "reschedule_appointment", arguments: { slot_id: "slot-1" } }] }]);
      await say(message);
      expect(booked()).toEqual([]);
      await say("No");
      expect(booked()).toEqual([]);
    },
  );

  it("doesn't take the 3rd for the third time", async () => {
    const { say, booked } = talk(channel, MIXED);
    const { reply } = await say("What about the 3rd?");
    expect(booked()).toEqual([]);
    expect(reply).not.toContain("Should I book it");
    // It's a date, so an offered time on that day is the one it means.
    const inJanuary = talk(channel, [FRIDAY_NINE, "2027-01-03T16:00:00.000Z"]);
    expect((await inJanuary.say("What about the 3rd?")).reply).toBe("That's Sunday, January 3 at 11:00am. Should I book it?");
  });

  it.each(["Let's do two", "Two works", "2"])("asks when a number fits a place and an hour: %s", async (message) => {
    // Two o'clock is the first time, and the second is three o'clock.
    const { say, booked } = talk(channel, [THURSDAY_TWO, THURSDAY_THREE]);
    const asked = await say(message);
    expect(booked()).toEqual([]);
    // A text answers a numbered list. On a call it's more likely the hour.
    expect(asked.reply).toBe(`That's Thursday, December 17 at ${channel === "sms" ? "3" : "2"}:00pm. Should I book it?`);
    await say("Yes");
    expect(booked()).toEqual([channel === "sms" ? THURSDAY_THREE : THURSDAY_TWO]);
  });

  it("offers the list again after a no, and only the choice after it books", async () => {
    const { say, booked } = talk(channel, MIXED);
    await say("What about Thursday?");
    expect((await say("No")).reply).toMatch(/^Corin has these open times: 1\) Thursday/);
    expect(booked()).toEqual([]);
    await say("the last one");
    expect(booked()).toEqual([MONDAY_ELEVEN]);
  });

  it("books when they choose the same time again instead of saying yes", async () => {
    const { say, booked } = talk(channel, MIXED);
    await say("the second");
    await say("the second one");
    expect(booked()).toEqual([FRIDAY_NINE]);
  });

  it("reads back a place in the list after asking which of two they meant", async () => {
    const { say, booked } = talk(channel, [FRIDAY_NINE, THURSDAY_NINE, THURSDAY_TWO]);
    expect((await say("Thursday")).reply).toBe("Did you mean Thursday, December 17 at 9:00am or Thursday, December 17 at 2:00pm?");
    // The first of those two, or the first on the list, which is Friday.
    expect((await say("the first one")).reply).toMatch(/Should I book it\?$/);
    expect(booked()).toEqual([]);
  });

  it("reads back the weekday the visit is already on", async () => {
    const { say, booked } = talk(channel, [WEDNESDAY_ONE, FRIDAY_NINE]);
    expect((await say("Wednesday is fine")).reply).toBe("That's Wednesday, December 16 at 1:00pm. Should I book it?");
    expect(booked()).toEqual([]);
  });

  it("doesn't take a later yes for an answer once something else was said", async () => {
    const { say, booked } = talk(channel, MIXED, [{ text: "It's at the address on your claim. Anything else?" }]);
    await say("What about Thursday?");
    await say("Where is it again?");
    await say("Yes");
    expect(booked()).toEqual([]);
  });

  it.each(["Yes?", "Yes, but is it early?", "Yes, no, wait", "Okay, Friday instead", "Maybe"])("doesn't book on less than a plain yes: %s", async (message) => {
    const { say, booked } = talk(channel, MIXED);
    await say("What about Thursday?");
    await say(message);
    expect(booked()).not.toContain(THURSDAY_NINE);
  });

  it.each(["Yes", "Yeah, book it", "Sure, go ahead", "That one, yes", "Yes, that'd be great, thanks", "Okay", "Do it"])("books on a plain yes: %s", async (message) => {
    const { say, booked } = talk(channel, MIXED);
    await say("What about Thursday?");
    await say(message);
    expect(booked()).toEqual([THURSDAY_NINE]);
  });

  /** The first time is read back, and this model would pick it again whatever they say. */
  const asked = async (steps: readonly ScriptStep[] = [{ toolCalls: [{ name: "reschedule_appointment", arguments: { slot_id: "slot-1" } }] }]) => {
    const conversation = talk(channel, MIXED, steps);
    expect((await conversation.say("What about Thursday?")).reply).toBe("That's Thursday, December 17 at 9:00am. Should I book it?");
    return conversation;
  };

  it.each([
    "That's still work time for me.", "That's work time", "I'll be there for work", "Okay so", "Will you book it", "Does that work for you", "That's okay, thanks", "That time is still work", "It will be work",
    "You will be there", "Please", "It still works", "I'll be there", "Yes roofer", "Sure is early", "Right now", "Okay Friday", "Yes, the second one", "Yes and no", "Go", "Go ahead and move the other one",
  ])("isn't a yes: %s", async (message) => {
    const { say, booked } = await asked();
    await say(message);
    expect(booked()).not.toContain(THURSDAY_NINE);
  });

  it.each([
    "Go ahead", "Let's do it", "That's the one", "Yes ma'am", "Uh huh", "Uh-huh.", "Right", "Yes, of course", "y", "k", "👍", "👍🏽", "Yes 👍", "Yes, Thursday", "Yeah, Thursday at 9", "Yes, Thursday works", "Yes please, go ahead", "Yeah, go ahead and book it.", "That works for me, thanks", "Thats fine", "Yes, that's perfect, thank you", "That'll be fine", "Sounds perfect", "Sounds good to me",
  ])("is a yes: %s", async (message) => {
    const { say, booked } = await asked();
    await say(message);
    expect(booked()).toEqual([THURSDAY_NINE]);
  });

  it.each(["No, that doesn't work", "No I can't", "never mind", "Nope", "No thanks", "No, that won't work for me, sorry", "Not that one", "Please don't"])("is a no, and sends the times again: %s", async (message) => {
    const { say, booked } = await asked();
    expect((await say(message)).reply).toMatch(/^Corin has these open times: 1\) Thursday/);
    expect(booked()).toEqual([]);
    // The question is closed, so a later yes books nothing.
    await say("Yes");
    expect(booked()).toEqual([]);
  });

  it("takes a yes with the day for the time it read back, though another is on that day", async () => {
    const { say, booked } = talk(channel, [THURSDAY_NINE, THURSDAY_TWO, FRIDAY_NINE]);
    await say("How about Thursday at 2pm?");
    await say("Yes, Thursday");
    expect(booked()).toEqual([THURSDAY_TWO]);
  });

  it("never takes a place in the list for the time it read back", async () => {
    const { say, booked } = talk(channel, MIXED);
    await say("What about Friday?");
    await say("Yes, the first one");
    expect(booked()).not.toContain(FRIDAY_NINE);
  });

  it("takes a yes with the day only for that day", async () => {
    const { say, booked } = await asked();
    await say("Yes, Friday");
    expect(booked()).not.toContain(THURSDAY_NINE);
  });

  it.each([["picks it again", undefined], ["asks something else", [{ text: "Could you tell me more?" }]]] as const)("asks for a yes or a no after an unclear answer, with a model that %s", async (_name, steps) => {
    const { say, booked } = await asked(steps);
    await say("Hmm, well");
    const plainly = await say("I suppose");
    expect(plainly.reply).toBe("Please say yes or no. For Thursday, December 17 at 9:00am: should I book it?");
    expect(plainly.outcome).toBe("clarifying");
    expect(booked()).toEqual([]);
    await say("Yes");
    expect(booked()).toEqual([THURSDAY_NINE]);
  });

  it("answers when the visit is, and keeps the read-back open", async () => {
    const { say, booked } = await asked();
    expect((await say("When is my inspection?")).reply).toBe("Your inspection is on Wednesday, December 16 at 10:00am with Corin. For Thursday, December 17 at 9:00am: should I book it instead?");
    await say("Yes.");
    expect(booked()).toEqual([THURSDAY_NINE]);
  });

  it("answers when the visit is, and sends the open times again", async () => {
    const { say, booked } = talk(channel, MIXED, [{ toolCalls: [{ name: "confirm_appointment", arguments: {} }] }]);
    expect((await say("When is my inspection?")).reply).toMatch(/^Your inspection is on Wednesday, December 16 at 10:00am with Corin\. Corin has these open times: 1\) Thursday/);
    // "Yes" doesn't say which, so it gets the times and not another question.
    expect((await say("Yes.")).reply).toMatch(/^Corin has these open times: 1\) Thursday/);
    expect(booked()).toEqual([]);
    await say("the second one");
    expect(booked()).toEqual([FRIDAY_NINE]);
  });

  it("takes \"Is that okay?\" as a question about the time it read back", async () => {
    const { say, booked } = await asked();
    expect((await say("Is that okay?")).reply).toBe("That's Thursday, December 17 at 9:00am. Should I book it?");
    await say("Yes.");
    expect(booked()).toEqual([THURSDAY_NINE]);
  });

  it("waits as often as they ask, and keeps the times", async () => {
    const { say, booked } = talk(channel, MIXED);
    for (let time = 0; time < 12; time += 1) {
      const waiting = await say("Hold on");
      expect(waiting.reply).toBe("Of course. Take your time.");
      expect(waiting.outcome).toBe("clarifying");
    }
    // Waiting didn't use up the turns without an action, either.
    expect((await say("What about Friday?")).reply).toMatch(/Should I book it\?$/);
    await say("Yes");
    expect(booked()).toEqual([FRIDAY_NINE]);
  });

  it("takes a yes to the one time in a new list", async () => {
    // The first pick was taken, and Friday at 3:00pm is the only time left to offer.
    const world = createWorld();
    const only = offer(["2026-12-18T20:00:00.000Z"]);
    const port = { ...world.port, listOpenSlots: async () => only, reschedule: async (...input: Parameters<typeof world.port.reschedule>) => (input[1].startsAt === only[0]!.startsAt ? world.port.reschedule(...input) : { kind: "slot_taken" as const }) };
    const turn = (message: string, state: ConversationState) => handleTurn({ firmId: OWN_FIRM_ID, senderPhone: OWN.phone, message, channel, receivedAt: NOW, state }, { port, model: createScriptedModel([]).model });
    const listed = await turn("the first one", { ...initialConversationState, turns: 1, appointmentId: OWN.appointmentId, offeredSlots: offer(MIXED) });
    expect(listed.nextState.offeredSlots).toHaveLength(1);
    const booked = await turn("Yes", listed.nextState);
    expect(booked.outcome).toBe("rescheduled");
    expect(world.writes).toMatchObject([{ startsAt: only[0]!.startsAt }]);
  });

  it("takes a yes to a stored list of one time", async () => {
    const { say, booked } = talk(channel, [THURSDAY_NINE], [], { asked: THURSDAY_NINE, completedActions: [{ kind: "slots_listed", at: NOW.toISOString(), startsAts: [THURSDAY_NINE] }] });
    await say("Yes");
    expect(booked()).toEqual([THURSDAY_NINE]);
  });
});

// The supervision loop blueprint runs the same replies through its own turn.
describe.each(CHANNELS)("the shared replies to a list, on %s", (channel) => {
  const reply = async (message: string, steps: readonly ScriptStep[]) => {
    const now = new Date(LIST_SENT_AT);
    const firm = ownFirm();
    const appointments = firm.appointments.map((entry) =>
      entry.id === OWN.appointmentId ? { ...entry, startsAt: BOOKED_VISIT, endsAt: new Date(Date.parse(BOOKED_VISIT) + 7_200_000).toISOString(), inspectionDeadline: "2027-01-10T15:00:00.000Z" } : entry,
    );
    const world = createMemoryPort({ firms: [{ ...firm, appointments }, otherFirm()], boundFirmId: OWN_FIRM_ID, clock: () => now });
    const result = await handleTurn(
      { firmId: OWN_FIRM_ID, senderPhone: OWN.phone, message, channel, receivedAt: now, state: { ...initialConversationState, turns: 1, appointmentId: OWN.appointmentId, offeredSlots: offer(LISTED) } },
      { port: world.port, model: createScriptedModel(steps).model },
    );
    return { result, writes: world.writes };
  };
  const picks = (number: number): ScriptStep => ({ toolCalls: [{ name: "reschedule_appointment", arguments: { slot_id: `slot-${number}` } }] });

  it.each(ASK_FIRST)("books nothing, whichever number the model picks: %s", async (message) => {
    for (const number of [1, 2, 3]) {
      const { writes } = await reply(message, [picks(number), picks(number), { text: "You're all set." }]);
      expect(writes, `number ${number}`).toEqual([]);
    }
  });

  it.each(PLAIN_CHOICES)("books %s as number %i, or reads it back when a number alone could be an hour", async (message, number) => {
    for (const other of [1, 2, 3].filter((candidate) => candidate !== number)) {
      const wrong = await reply(message, [picks(other), picks(other), { text: "You're all set." }]);
      expect(wrong.writes, `number ${other}`).not.toMatchObject([{ startsAt: LISTED[other - 1] }]);
    }
    const { result, writes } = await reply(message, [picks(number)]);
    // On a call, "one" can be one o'clock, so only a number called an option or a position books at once.
    if (channel === "voice" && /^\d/.test(message)) {
      expect(writes).toEqual([]);
      expect(result.reply).toMatch(/Should I book it\?$/);
    } else expect(writes).toMatchObject([{ operation: "reschedule", startsAt: LISTED[number - 1] }]);
  });
});

describe("a yes right after a question about the booked visit", () => {
  const CONFIRM: ScriptStep = { toolCalls: [{ name: "confirm_appointment", arguments: {} }] };

  // This model confirms whatever they say.
  it.each(["That's still work time for me.", "That's work time", "I'll be there for work", "Okay so", "My sister lives there", "Don't confirm it", "Please don't confirm my inspection yet", "Confirm it with my husband first", "I can't confirm", "Is it confirmed?", "Did you confirm it already"])("by text, asks before it confirms: %s", async (message) => {
    const { say, booked } = talk("sms", [], [CONFIRM]);
    expect((await say("When is my inspection?")).reply).toMatch(/Would you like me to confirm it\?$/);
    expect((await say(message)).reply).toBe("Your inspection is on Wednesday, December 16 at 10:00am with Corin. Would you like me to confirm it?");
    expect(booked()).toEqual([]);
    expect((await say("Yes")).outcome).toBe("confirmed");
    expect(booked()).toEqual(["confirm"]);
  });

  it.each(["It still works", "That works", "Yes ma'am", "👍", "Yes, that's perfect, thank you", "Yes, we'll be home", "I'd like to confirm my inspection", "Can you just confirm it for me?", "Okay, then please confirm mine."])("by text, confirms: %s", async (message) => {
    const { say, booked } = talk("sms", [], [CONFIRM]);
    await say("When is my inspection?");
    await say(message);
    expect(booked()).toEqual(["confirm"]);
  });

  it("confirms the visit, though a time from an earlier text was read back", async () => {
    const question = "I'm calling about your inspection on Wednesday, December 16 at 10:00am with Corin. Does that time still work for you?";
    const { say, booked } = talk("voice", MIXED, [], { asked: FRIDAY_NINE, askedUnheard: true, heardTimes: 0, transcript: [{ from: "assistant", text: question }] });
    expect((await say("Yes.")).outcome).toBe("confirmed");
    expect(booked()).toEqual(["confirm"]);
  });
});

describe("what was heard of the list", () => {
  it.each([["the first one", 0], ["Thursday at 9", 0], ["the last one", 2]] as const)("reads back a time that may not have been heard: %s", async (message, heardTimes) => {
    const { say, booked } = talk("voice", MIXED, [], { heardTimes });
    expect((await say(message)).reply).toMatch(/Should I book it\?$/);
    expect(booked()).toEqual([]);
  });

  it("books one that surely was", async () => {
    const { say, booked } = talk("voice", MIXED, [], { heardTimes: 1 });
    await say("the first one");
    expect(booked()).toEqual([THURSDAY_NINE]);
  });

  it("asks again when the question itself may not have been heard", async () => {
    const { say, booked } = talk("voice", MIXED, [], { asked: FRIDAY_NINE, askedUnheard: true });
    expect((await say("Yes")).reply).toBe("That's Friday, December 18 at 9:00am. Should I book it?");
    expect(booked()).toEqual([]);
    await say("Yes");
    expect(booked()).toEqual([FRIDAY_NINE]);
  });

  it("asks again after a wait on a call, where \"okay\" can mean they're back", async () => {
    const { say, booked } = talk("voice", MIXED);
    await say("What about Friday?");
    await say("One second.");
    expect((await say("Okay")).reply).toBe("That's Friday, December 18 at 9:00am. Should I book it?");
    expect(booked()).toEqual([]);
  });

  it("is said on a call in one short question", async () => {
    const world = createWorld();
    const state: ConversationState = { ...initialConversationState, turns: 1, appointmentId: OWN.appointmentId, offeredSlots: offer(MIXED) };
    const result = await handleTurn({ firmId: OWN_FIRM_ID, senderPhone: OWN.phone, message: "What about Friday?", channel: "voice", receivedAt: NOW, state }, { port: world.port, model: createScriptedModel([]).model });
    const lookup = await world.port.loadContext({ firmId: OWN_FIRM_ID, senderPhone: OWN.phone, now: NOW });
    expect(spokenReplyFor({ result, context: lookup.kind === "found" ? lookup.context : null, firmName: OWN.firmName, now: NOW }).text).toBe("That's Friday, December 18th at 9 AM. Should I book it?");
  });
});
