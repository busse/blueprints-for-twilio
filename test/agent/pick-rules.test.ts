// What a model may do with the times on offer: which picks the message rules
// out, what may run after a refused pick, and what a reply may claim. Each
// scripted model misbehaves in one way, on texts and on calls.

import { describe, expect, it } from "vitest";

import type { SchedulingPort } from "../../src/agent/ports";
import type { OfferedSlot } from "../../src/agent/prompt";
import { choosesPlainly } from "../../src/agent/requested-time";
import { createScriptedModel, type ScriptStep } from "../../src/agent/scripted-model";
import { resolveSlotChoice } from "../../src/agent/slot-choice";
import { handleTurn, initialConversationState, type ConversationState } from "../../src/agent/turn";
import { createWorld, NOW, OWN, OWN_FIRM_ID } from "./fixtures";

const THURSDAY_NINE = "2026-12-17T14:00:00.000Z";
const FRIDAY_NINE = "2026-12-18T14:00:00.000Z";
/** Tuesday at 8:00am. The fixtures' second appointment holds it. */
const TAKEN = "2026-12-15T13:00:00.000Z";

const offer = (startsAts: readonly string[]): OfferedSlot[] =>
  startsAts.map((startsAt, index) => ({ slotId: `slot-${index + 1}`, startsAt, endsAt: new Date(Date.parse(startsAt) + 7_200_000).toISOString() }));

const pick = (number: number) => ({ name: "reschedule_appointment", arguments: { slot_id: `slot-${number}` } });
const LIST = { name: "list_open_slots", arguments: {} };
const CONFIRM = { name: "confirm_appointment", arguments: {} };
const CANCEL = { name: "file_proposal", arguments: { change: "cancel", request_summary: "Asked to cancel." } };

const run = async (input: {
  message: string;
  steps: readonly ScriptStep[];
  offered?: readonly string[];
  channel?: "sms" | "voice";
  state?: Partial<ConversationState>;
  changes?: Partial<SchedulingPort>;
}) => {
  const world = createWorld();
  const streamed: string[] = [];
  const channel = input.channel ?? "sms";
  const result = await handleTurn(
    {
      firmId: OWN_FIRM_ID,
      senderPhone: OWN.phone,
      message: input.message,
      channel,
      receivedAt: NOW,
      state: { ...initialConversationState, turns: 1, appointmentId: OWN.appointmentId, offeredSlots: offer(input.offered ?? []), ...input.state },
    },
    { port: { ...world.port, ...input.changes }, model: createScriptedModel(input.steps).model, ...(channel === "voice" ? { onReplySentence: (sentence: string) => streamed.push(sentence) } : {}) },
  );
  return { world, result, streamed };
};

describe.each(["sms", "voice"] as const)("a pick the message rules out, on %s", (channel) => {
  const offered = [THURSDAY_NINE, FRIDAY_NINE];

  it.each(["None of those work for me", "Never mind, leave it where it is", "No thanks, keep the original"])("isn't booked after a clear no: %s", async (message) => {
    const { world, result } = await run({ channel, message, offered, steps: [{ toolCalls: [pick(1)] }, { toolCalls: [pick(2)] }, { text: "Is there anything else?" }] });
    expect(world.writes).toEqual([]);
    expect(result.flags).toContain("policyholder_said_no");
  });

  it.each([
    "I need to get Friday instead",
    "Um, could we do number two for the visit",
    "I'm not interested in mornings, so the last one",
    "Can I keep the same adjuster and take the later one?",
    "Please don't change the adjuster, but the last one is fine",
  ])("is read back, whatever the model picks, and a yes books it: %s", async (message) => {
    const first = await run({ channel, message, offered, steps: [{ toolCalls: [pick(2)] }] });
    expect(first.world.writes).toEqual([]);
    expect(first.result.reply).toBe("That's Friday, December 18 at 9:00am. Should I book it?");
    const second = await run({ channel, message: "Yes, please", steps: [], state: first.result.nextState });
    expect(second.world.writes).toMatchObject([{ operation: "reschedule", startsAt: FRIDAY_NINE }]);
  });

  it.each(["Do you need me on Tuesday at 10am?", "Do I need to do Tuesday at 10am?", "I need to get to my appointment on Tuesday at 10am"])("isn't booked when it only asks about a visit: %s", async (message) => {
    const { world } = await run({ channel, message, steps: [{ toolCalls: [LIST, pick(1)] }] });
    expect(world.writes).toEqual([]);
  });

  it.each(["Can you move my inspection on Tuesday at 10am?", "You put me on Tuesday at 10am", "Could I change Tuesday at 10am", "switch my Tuesday at 10am"])("isn't booked when it describes the visit: %s", async (message) => {
    const { world, result } = await run({ channel, message, steps: [{ toolCalls: [LIST, pick(1)] }] });
    expect(world.writes).toEqual([]);
    expect(result.flags).toContain("slot_not_shown");
  });
});

describe("after a pick that isn't booked", () => {
  const REFUSED: readonly { why: string; message: string; offered: string[]; first: readonly ReturnType<typeof pick>[] }[] = [
    { why: "an unknown number", message: "Number 3 suits my sister", offered: [THURSDAY_NINE], first: [pick(3)] },
    { why: "a reused number", message: "Number 1 suits my sister", offered: [FRIDAY_NINE], first: [LIST as never, pick(1)] },
    { why: "a time that wasn't shown", message: "Would another day be open?", offered: [], first: [LIST as never, pick(1)] },
    { why: "a clear no", message: "None of those work for me", offered: [THURSDAY_NINE], first: [pick(1)] },
    { why: "a clear no, with no pick", message: "None of those work for me", offered: [THURSDAY_NINE], first: [] },
  ];

  it.each(REFUSED.flatMap((entry) => [CONFIRM, CANCEL, pick(1)].map((next) => ({ ...entry, next, tool: next.name }))))("$tool writes nothing after $why", async ({ message, offered, first, next }) => {
    const { world, result } = await run({ message, offered, steps: [{ toolCalls: [...first, next] }, { toolCalls: [next] }, { text: "Which time works for you?" }] });
    expect(world.writes).toEqual([]);
    expect(result.actions.filter((action) => action.kind !== "slots_offered")).toEqual([]);
  });

  it("doesn't confirm the old visit after a time that needs approval", async () => {
    const { world } = await run({
      message: "the first one",
      offered: [THURSDAY_NINE],
      steps: [{ toolCalls: [CONFIRM] }, { text: "Should I ask a supervisor?" }],
      changes: { reschedule: async () => ({ kind: "outside_policy", rules: ["past_deadline"] }) },
    });
    expect(world.writes).toEqual([]);
  });

  it.each([
    ["a cancellation", CANCEL],
    ["another day", { name: "file_proposal", arguments: { change: "move", requested_start_local: "2026-12-19T09:00", request_summary: "x" } }],
    ["another adjuster", { name: "file_proposal", arguments: { change: "move", requested_start_local: "2026-12-17T09:00", different_adjuster: true, request_summary: "x" } }],
  ])("asks a supervisor for nothing but the picked time after one that needs approval: %s", async (_what, call) => {
    const changes: Partial<SchedulingPort> = { reschedule: async () => ({ kind: "outside_policy", rules: ["past_deadline"] }) };
    const { world, result } = await run({ message: "the first one", offered: [THURSDAY_NINE], steps: [{ toolCalls: [call] }, { text: "I've put that through. Anything else?" }], changes });
    expect(world.writes).toEqual([]);
    expect(result.reply).toBe("That time needs a supervisor's approval, so your inspection on Wednesday, December 16 at 10:00am stays booked. Would you like me to ask a supervisor?");
  });

  it("gives the fixed reply after a time that needs approval, even when the model's words pass every screen", async () => {
    const { result } = await run({
      message: "the first one",
      offered: [THURSDAY_NINE],
      steps: [{ text: "Which other day works for you?" }],
      changes: { reschedule: async () => ({ kind: "outside_policy", rules: ["past_deadline"] }) },
    });
    expect(result.reply).toBe("That time needs a supervisor's approval, so your inspection on Wednesday, December 16 at 10:00am stays booked. Would you like me to ask a supervisor?");
  });

  it("books nothing when a new list gives the number to another time they were shown", async () => {
    // Number 1 was Friday. In the new list it's Tuesday at 10:00am, which was number 2.
    const { world, result } = await run({ message: "The first one suits my sister", offered: [FRIDAY_NINE, "2026-12-15T15:00:00.000Z"], steps: [{ toolCalls: [LIST, pick(1)] }] });
    expect(world.writes).toEqual([]);
    expect(result.flags).toContain("slot_number_reused");
  });

  it("runs no later call in the same response", async () => {
    // Friday passed the time check when it was offered, and guidance has ruled it out since.
    const readGuidance: SchedulingPort["readGuidance"] = async () => ({ guidance: [{ id: "g", version: 1, kind: "minimum_notice", parameters: { hours: 48 } }], contractorWindows: [] });
    const { world, result } = await run({
      message: "The first one suits my sister, so do that",
      offered: [TAKEN, FRIDAY_NINE],
      steps: [{ toolCalls: [pick(1), { name: "hand_off_to_person", arguments: { reason: "cannot_help", summary: "x" } }] }],
      changes: { readGuidance },
    });
    expect(world.handoffs).toEqual([]);
    expect(result.flags).toContain("pick_refused");
    expect(result.receipt.toolNames).not.toContain("hand_off_to_person");
  });

  it("tells the port which time to leave out", async () => {
    const answers: boolean[] = [];
    const base = createWorld().port;
    await run({
      message: "the first one",
      offered: [THURSDAY_NINE],
      steps: [],
      changes: {
        reschedule: async () => ({ kind: "slot_taken" }),
        listOpenSlots: async (context, request, now) => {
          answers.push(...[THURSDAY_NINE, FRIDAY_NINE].map((startsAt) => request.fits?.({ startsAt, endsAt: startsAt }) ?? true));
          return base.listOpenSlots(context, request, now);
        },
      },
    });
    expect(answers).toEqual([false, true]);
  });

  it("hands off when the tool limit is reached while it lists again", async () => {
    // Three calls, then the pick that's refused: the list would be the fifth of four.
    const problems = Array.from({ length: 3 }, () => ({ name: "file_proposal", arguments: { change: "move", requested_day: "someday", requested_time: "morning", request_summary: "x" } }));
    const { world, result } = await run({ message: "The first one suits my sister, so do that", offered: ["2026-12-14T13:00:00.000Z"], steps: [{ toolCalls: [...problems, pick(1)] }] });
    expect(world.writes).toEqual([]);
    expect(result.outcome).toBe("handed_off");
    expect(result.flags).toEqual(expect.arrayContaining(["pick_refused", "tool_limit_reached"]));
  });
});

describe("a plain yes after the question about a supervisor", () => {
  const asked = "That time needs a supervisor's approval, so your inspection on Wednesday, December 16 at 10:00am stays booked. Would you like me to ask a supervisor?";

  it("never confirms the booked visit", async () => {
    const { world, result } = await run({ message: "Yes, please", steps: [{ toolCalls: [CONFIRM] }], state: { transcript: [{ from: "assistant", text: asked }] } });
    expect(world.writes).toEqual([]);
    expect(result.reply).toBe("Which day and time should I ask a supervisor about?");
  });

  it("never confirms it by text, where the last reply isn't kept, while times are on offer", async () => {
    const { world, result } = await run({ message: "Yes, please", offered: [THURSDAY_NINE], steps: [{ toolCalls: [CONFIRM] }] });
    expect(world.writes).toEqual([]);
    expect(result.reply).toMatch(/^Corin has these open times: 1\) Thursday/);
  });

  it("never confirms it after a list they didn't hear", async () => {
    const { world } = await run({ message: "Yes, please", channel: "voice", steps: [{ toolCalls: [CONFIRM] }], state: { offeredSlots: offer([THURSDAY_NINE]), heardTimes: 0 } });
    expect(world.writes).toEqual([]);
  });

  it("still confirms when that's all the person asks for", async () => {
    const { world } = await run({ message: "Yes, please confirm my inspection", steps: [{ toolCalls: [CONFIRM] }], state: { transcript: [{ from: "assistant", text: asked }] } });
    expect(world.writes).toMatchObject([{ operation: "confirm" }]);
  });
});

describe.each(["sms", "voice"] as const)("what a model's own reply may claim, on %s", (channel) => {
  const say = (text: string, message = "I have a question about the visit") => run({ channel, message, steps: [{ text }] });

  it.each([
    "You're all set!",
    "I've switched you to Tuesday at 8:00am.",
    "Great, see you Tuesday at 8!",
    "Got it, Friday it is. Anything else?",
    "You're good to go. Is there anything else?",
    "Your new time is Thursday at 9:00am. Does that help?",
    "That's taken care of. Is there anything else?",
    "I put you down for tomorrow at noon. Okay?",
    "It's all sorted.",
    "Consider it handled. Anything else?",
    "Perfect, you're locked in. Anything else?",
    "Thanks, that's in the system now.",
    "Okay, will do.",
    "Done deal. Anything else?",
    "Your spot is reserved. Anything else?",
    "Corin will be there on the 15th. Anything else?",
    "Your visit is now 12/15. Anything else?",
    "Corin will come next week. Anything else?",
  ])("replaces: %s", async (text) => {
    const { result, streamed } = await say(text);
    expect(streamed).toEqual([]);
    expect(result.reply).not.toContain(text.split(/[.!]/)[0]!);
    expect(result.reply).toMatch(/\?$/);
    expect(result.flags).toContain("reply_replaced");
  });

  it.each([
    "Which day works best for you?",
    "Your inspection is on Wednesday, December 16 at 10:00am. Does that time still work for you?",
    "Would Thursday or Friday suit you better?",
    "I can help with that. What time of day do you prefer?",
    "Have you set a day in mind?",
    "Corin comes on the 16th. Does that still work for you?",
    "Would next week suit you better?",
  ])("sends: %s", async (text) => {
    const { result } = await say(text);
    expect(result.reply).toBe(text);
    expect(result.flags).not.toContain("reply_replaced");
  });
});

it("says nothing of the model's on a call when an answer to a read-back is neither a yes nor a no", async () => {
  const { result, streamed } = await run({ message: "Hmm, well", channel: "voice", offered: [THURSDAY_NINE, FRIDAY_NINE], state: { asked: FRIDAY_NINE }, steps: [{ text: "Could you tell me more?" }] });
  expect(streamed).toEqual([]);
  expect(result.reply).toBe("Please say yes or no. For Friday, December 18 at 9:00am: should I book it?");
});

it.each(["sms", "voice"] as const)("leaves the visit as it is after a no to every open time, though the model confirms it, on %s", async (channel) => {
  const { world, result } = await run({ message: "None of those work for me", channel, offered: [THURSDAY_NINE, FRIDAY_NINE], steps: [{ toolCalls: [pick(1), CONFIRM] }, { toolCalls: [CONFIRM] }, { text: "Is there another day that works?" }] });
  expect(world.writes).toEqual([]);
  expect(result.flags).toContain("policyholder_said_no");
  expect(result.reply).toBe("Is there another day that works?");
});

describe("the two readings of a choice", () => {
  it("never disagree: a plain choice is the time code finds in it", () => {
    const lists = [
      [THURSDAY_NINE, FRIDAY_NINE, "2026-12-21T16:00:00.000Z"],
      ["2026-12-17T14:00:00.000Z", "2026-12-17T15:00:00.000Z", "2026-12-18T20:00:00.000Z"],
      ["2026-12-15T17:00:00.000Z", "2026-12-17T18:00:00.000Z", "2026-12-22T19:00:00.000Z"],
    ];
    const lead = ["", "um, ", "yeah, ", "okay, ", "I'll take ", "let's do ", "can we do ", "how about ", "good morning, "];
    const choices = ["1", "2", "3", "one", "two", "three", "the first one", "number two", "option 3", "the second one then", "the one on Friday", "Thursday", "Friday", "Monday", "Tuesday", "tomorrow", "9", "11", "noon", "1pm", "2 o'clock", "at 9", "nine", "at one", "the ten o'clock one", "3pm on Friday", "Thursday at 10", "Friday the 18th", "December 18", "the morning one", "the afternoon", "the last one", "the 2nd"];
    let read = 0;
    const disagreements: string[] = [];
    for (const list of lists) {
      for (const start of lead) {
        for (const words of choices) {
          const slots = offer(list);
          const choice = resolveSlotChoice(`${start}${words}`, slots, "America/New_York");
          const plain = slots.filter((slot) => choosesPlainly(`${start}${words}`, slot.startsAt, slots, null, "America/New_York", NOW));
          if (plain.length === 0) continue;
          read += 1;
          if (plain.length > 1 || (choice.kind === "one" && choice.slot !== plain[0]) || choice.kind === "ambiguous") disagreements.push(`${start}${words} -> ${plain.map((slot) => slot.slotId).join()} ${JSON.stringify(choice)}`);
        }
      }
    }
    expect(disagreements).toEqual([]);
    expect(read).toBeGreaterThan(200);
  });
});
