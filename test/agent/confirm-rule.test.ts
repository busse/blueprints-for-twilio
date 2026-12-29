// Which answers confirm the booked visit. The model may confirm only when the
// message opens with a clear yes to a question about it, or when all of it is
// a plain yes or a plain request to confirm. One model here always confirms.
// The other confirms only when it should, and asks otherwise.

import { describe, expect, it } from "vitest";

import { formatWhen, MESSAGES } from "../../src/agent/messages";
import type { LanguageModel } from "../../src/agent/model";
import { createRuleBasedModel } from "../../src/agent/rule-based-model";
import { createScriptedModel, type ScriptStep } from "../../src/agent/scripted-model";
import { handleTurn, initialConversationState, type ConversationState } from "../../src/agent/turn";
import { fromStoredState, toStoredState } from "../../src/channels/sms/records";
import { createWorld, NOW, OWN, OWN_FIRM_ID } from "./fixtures";

/** The visit is on Wednesday, December 16 at 10:00am. */
const WHEN = "Wednesday, December 16 at 10:00am";
const REMINDER = `I'm calling about your inspection on ${WHEN} with Corin. Does that time still work for you?`;
const CONFIRM: ScriptStep = { toolCalls: [{ name: "confirm_appointment", arguments: {} }] };

const YESES = [
  "Yes, we'll be home.", "Yep, see you then", "Yeah, that should be fine", "Yessir, we'll be there", "Sure, my wife will be home", "Absolutely, come on over",
  "Yes, that's still good for us", "Yes, my daughter will let you in", "Yes, Wednesday at 10 is good", "Yes, the 16th is fine", "Yes, in the morning is good", "Um, yeah, I'll be here",
  "Hello, yes, we'll be home", "Yes, confirm it, my sister will be home", "That'll be fine", "Sounds perfect", "Sounds good to me", "All good", "Yes", "\u{1F44D}",
  "confirm", "Confirm.", "please confirm it", "I'd like to confirm my inspection", "Can you confirm it?", "Yes, please confirm",
];

const NOT_YET = [
  // The word "confirm" with anything but a plain request.
  "Don't confirm it", "I can't confirm", "Can you confirm the address?", "I need to confirm with my wife", "Confirm the new time", "Yes, confirm it with my wife first",
  "Yes, I need to confirm with my wife", "Yeah, can you confirm the address", "Please don't confirm my inspection yet", "Is it confirmed?", "Did you confirm it already",
  // A yes with a question, a no, a contrast, or a change.
  "Yes, he has a ladder?", "Yes, who is coming?", "Yes, what time is it", "Yeah, and will he call first", "Yes, is he bringing a ladder", "Yes, no, I don't know", "Yes, but I'm out of town", "Yes, however I work", "Yes, except the garage",
  "Yes, wait", "Yes, actually", "Yes, unless it rains", "Yes, if my son is home", "Yes, not that day", "Yeah, I won't be there", "Yes, I can't", "Yes, I'd like to move it", "Yes, change it", "Yes, cancel it", "Yes, later is better",
  "Yes, a bit earlier", "Yes, another day", "Yes, a different time",
  // Another day or time.
  "Yes, Thursday", "Yes, at 11", "Yes, 2pm", "Yes, tomorrow", "Yes, the 17th", "Yes, in the afternoon", "Yes, next week", "Yes, the weekend", "Yes, December 18", "Yes, this evening", "Yes, Thurs", "Yes, noon", "Yes, on the seventeenth", "Yes, in January",
  // No opening yes, and doubt.
  "Yeah right", "Yeah, right.", "Sure, right", "That's still work time for me", "My sister lives there", "Okay so",
];

const talk = (model: () => LanguageModel, channel: "sms" | "voice", start: Partial<ConversationState> = {}) => {
  const world = createWorld();
  let state: ConversationState = { ...initialConversationState, turns: 1, appointmentId: OWN.appointmentId, transcript: channel === "voice" ? [{ from: "assistant", text: REMINDER }] : [], ...start };
  const say = async (message: string) => {
    const result = await handleTurn({ firmId: OWN_FIRM_ID, senderPhone: OWN.phone, message, channel, receivedAt: NOW, state }, { port: world.port, model: model() });
    state = channel === "sms" ? { ...fromStoredState(toStoredState(result.nextState))!, appointmentId: result.nextState.appointmentId } : result.nextState;
    return result;
  };
  return { say, world };
};

const always = () => createScriptedModel([CONFIRM]).model;
const correct = (message: string) => () => createScriptedModel([YESES.includes(message) ? CONFIRM : { text: "Would you like to keep that time?" }]).model;

describe.each(["sms", "voice"] as const)("confirming the visit, on %s", (channel) => {
  it.each(YESES)("confirms at once: %s", async (message) => {
    for (const model of [always, correct(message)]) {
      const { say, world } = talk(model, channel);
      expect((await say(message)).outcome).toBe("confirmed");
      expect(world.writes).toMatchObject([{ operation: "confirm" }]);
    }
  });

  it.each(NOT_YET)("doesn't confirm, and a yes after that does: %s", async (message) => {
    const { say, world } = talk(always, channel);
    await say(message);
    expect(world.writes).toEqual([]);
    expect((await say("Yes")).outcome).toBe("confirmed");
    const careful = talk(correct(message), channel);
    await careful.say(message);
    expect(careful.world.writes).toEqual([]);
    const sample = talk(createRuleBasedModel, channel);
    await sample.say(message);
    expect(sample.world.writes.filter((write) => write.operation === "confirm")).toEqual([]);
  });

  it.each(["Yes, we'll be home.", "confirm", "Sounds good to me"])("confirms with the sample model: %s", async (message) => {
    const { say, world } = talk(createRuleBasedModel, channel);
    await say(message);
    expect(world.writes).toMatchObject([{ operation: "confirm" }]);
  });
});

it("asks for a yes or a no the second time, and a plain yes confirms", async () => {
  const plainly = MESSAGES.offerToConfirmPlainly(formatWhen("2026-12-16T15:00:00.000Z", "America/New_York"), "Corin Ashdown");
  const call = talk(always, "voice");
  expect((await call.say("My sister lives there")).reply).toBe(plainly.replace(" Ashdown", ""));
  expect((await call.say("Hmm, well")).reply).toMatch(/^Please say yes or no\. /);
  expect((await call.say("Yes")).outcome).toBe("confirmed");
  const texts = talk(always, "sms");
  expect((await texts.say("My sister lives there")).reply).toMatch(/^Your inspection is on/);
  expect((await texts.say("Hmm, well")).reply).toMatch(/^Please say yes or no\. /);
  expect((await texts.say("Yes")).outcome).toBe("confirmed");
});

it("keeps to the question about the visit on a reminder call, though an earlier text offered other times", async () => {
  const offeredSlots = [{ slotId: "slot-1", startsAt: "2026-12-17T14:00:00.000Z", endsAt: "2026-12-17T16:00:00.000Z" }, { slotId: "slot-2", startsAt: "2026-12-18T14:00:00.000Z", endsAt: "2026-12-18T16:00:00.000Z" }];
  const sure = talk(always, "voice", { offeredSlots, heardTimes: 0 });
  expect((await sure.say("Yes, we'll be home.")).outcome).toBe("confirmed");
  const unsure = talk(always, "voice", { offeredSlots, heardTimes: 0 });
  expect((await unsure.say("My sister lives there")).reply).toMatch(/^Please say yes or no\. .*Would you like me to confirm it\?$/);
  expect((await unsure.say("Yes")).outcome).toBe("confirmed");
});

it("asks when a call opens with a yes that answers no question about the visit", async () => {
  const world = createWorld();
  const state: ConversationState = { ...initialConversationState, turns: 1, appointmentId: OWN.appointmentId, transcript: [{ from: "assistant", text: "How can I help you today?" }] };
  const result = await handleTurn({ firmId: OWN_FIRM_ID, senderPhone: OWN.phone, message: "Yeah, I'm calling about my inspection", channel: "voice", receivedAt: NOW, state }, { port: world.port, model: always() });
  expect(world.writes).toEqual([]);
  expect(result.reply).toMatch(/Would you like me to confirm it\?$/);
});
