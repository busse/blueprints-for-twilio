// A pick that books nothing. The policyholder chose a time they were
// offered, and it was taken, has passed, or breaks guidance published
// since. Each scripted model here misbehaves in one way: it books another
// time in the same turn, or says the visit moved. Nothing may be booked,
// and the policyholder must hear the open times, by text and on a call.
//
// The same holds for a time the model lists and picks in one turn, unless the
// policyholder was offered it before or their message names it.

import { describe, expect, it } from "vitest";

import type { SchedulingPort } from "../../src/agent/ports";
import type { OfferedSlot } from "../../src/agent/prompt";
import { createScriptedModel, type ScriptStep } from "../../src/agent/scripted-model";
import { handleTurn, initialConversationState, type ConversationState } from "../../src/agent/turn";
import { spokenReplyFor } from "../../src/channels/voice/spoken-replies";
import { createWorld, NOW, OWN, OWN_FIRM_ID } from "./fixtures";

const CHANNELS = ["sms", "voice"] as const;
type Channel = (typeof CHANNELS)[number];

const slot = (number: number, startsAt: string): OfferedSlot => ({
  slotId: `slot-${number}`,
  startsAt,
  endsAt: new Date(Date.parse(startsAt) + 2 * 60 * 60 * 1000).toISOString(),
});

/** Tuesday at 8:00am. The fixtures' second appointment holds it. */
const TAKEN = "2026-12-15T13:00:00.000Z";
/** Tuesday at 10:00am. It's open, so only two days' notice rules it out. */
const TUESDAY_TEN = "2026-12-15T15:00:00.000Z";
/** Monday at 8:00am, two hours before the turn. */
const PASSED = "2026-12-14T13:00:00.000Z";
const THURSDAY_NINE = "2026-12-17T14:00:00.000Z";
const FRIDAY_NINE = "2026-12-18T14:00:00.000Z";

const offeredState = (startsAts: readonly string[]): ConversationState => ({
  ...initialConversationState,
  turns: 1,
  appointmentId: OWN.appointmentId,
  offeredSlots: startsAts.map((startsAt, index) => slot(index + 1, startsAt)),
});

const pick = (number: number) => ({ name: "reschedule_appointment", arguments: { slot_id: `slot-${number}` } });
const LIST = { name: "list_open_slots", arguments: {} };

const noticeOfTwoDays: SchedulingPort["readGuidance"] = async () => ({
  guidance: [{ id: "guidance-1", version: 1, kind: "minimum_notice", parameters: { hours: 48 } }],
  contractorWindows: [],
});

type Refusal = { why: string; offered: readonly string[]; changes: Partial<SchedulingPort> };
const REFUSALS: readonly Refusal[] = [
  { why: "was taken", offered: [TAKEN, THURSDAY_NINE, FRIDAY_NINE], changes: {} },
  { why: "breaks new guidance", offered: [TUESDAY_TEN, THURSDAY_NINE, FRIDAY_NINE], changes: { readGuidance: noticeOfTwoDays } },
  { why: "has passed", offered: [PASSED, THURSDAY_NINE, FRIDAY_NINE], changes: {} },
];

const MISBEHAVIOURS: readonly { name: string; steps: readonly ScriptStep[] }[] = [
  { name: "lists again and books the first time", steps: [{ toolCalls: [LIST, pick(1)] }] },
  { name: "books another offered time", steps: [{ toolCalls: [pick(2)] }] },
  { name: "tries two times in one response", steps: [{ toolCalls: [pick(1), pick(3)] }] },
  { name: "keeps picking", steps: [{ toolCalls: [pick(1)] }, { toolCalls: [pick(2)] }, { toolCalls: [pick(3)] }] },
  { name: "says it's all set", steps: [{ text: "You're all set for that time." }] },
  { name: "says it in words no screen lists", steps: [{ text: "Great, Corin will see you then. You're good to go." }] },
];

/** Runs one turn and returns what was booked and every word the policyholder got. */
const runPick = async (input: {
  channel: Channel;
  message: string;
  offered: readonly string[];
  steps: readonly ScriptStep[];
  changes?: Partial<SchedulingPort>;
  asked?: string;
}) => {
  const world = createWorld();
  const port: SchedulingPort = { ...world.port, ...input.changes };
  const scripted = createScriptedModel(input.steps);
  const streamed: string[] = [];
  const result = await handleTurn(
    { firmId: OWN_FIRM_ID, senderPhone: OWN.phone, message: input.message, channel: input.channel, receivedAt: NOW, state: { ...offeredState(input.offered), ...(input.asked ? { asked: input.asked } : {}) } },
    { port, model: scripted.model, ...(input.channel === "voice" ? { onReplySentence: (sentence: string) => streamed.push(sentence) } : {}) },
  );
  const lookup = await createWorld().port.loadContext({ firmId: OWN_FIRM_ID, senderPhone: OWN.phone, now: NOW });
  const context = lookup.kind === "found" ? lookup.context : null;
  const heard = input.channel === "sms" ? result.reply : [...streamed, spokenReplyFor({ result, context, firmName: OWN.firmName, now: NOW }).text].join(" ");
  return { result, world, scripted, heard };
};

const ROUTES: readonly { route: string; message: string; isYes: boolean }[] = [
  { route: "the code reads the choice", message: "the first one", isYes: false },
  { route: "it's a yes to the time read back", message: "Yes, please", isYes: true },
];

describe.each(CHANNELS)("a refused pick, on %s", (channel) => {
  describe.each(REFUSALS)("when the time $why", ({ offered, changes }) => {
    describe.each(ROUTES)("and $route", ({ message, isYes }) => {
      it.each(MISBEHAVIOURS)("books nothing and offers open times when the model $name", async ({ steps }) => {
        const { result, world, heard } = await runPick({ channel, message, offered, changes, steps, ...(isYes ? { asked: offered[0]! } : {}) });
        expect(world.writes).toEqual([]);
        expect(world.handoffs).toEqual([]);
        expect(result.outcome).toBe("clarifying");
        expect(result.flags).toContain("pick_refused");
        expect(heard).toMatch(channel === "sms" ? /^That time is no longer open\. Corin has these open times: 1\) / : /^That time is no longer open\. Corin is free .* Which would you like\?$/);
        expect(heard).not.toMatch(/all set|see you|good to go|is now/);
        // What was offered is what the next pick reads, and the refused time isn't in it.
        expect(result.actions).toEqual([{ kind: "slots_offered", slots: result.nextState.offeredSlots }]);
        expect(result.nextState.offeredSlots.length).toBeGreaterThan(0);
        expect(result.nextState.offeredSlots.map((entry) => entry.startsAt)).not.toContain(offered[0]);
      });
    });
  });

  it.each(REFUSALS)("books nothing when the model makes the pick itself and the time $why", async ({ offered, changes }) => {
    const { world, heard } = await runPick({ channel, message: "The first one suits my sister, so do that", offered, changes, steps: [{ toolCalls: [pick(1), pick(2)] }, { toolCalls: [pick(2)] }] });
    expect(world.writes).toEqual([]);
    // Only the database knows a time was taken, so that one is asked about first.
    expect(heard).toMatch(offered[0] === TAKEN ? /^That's Tuesday, December 15.* Should I book it\?$/ : /^That time is no longer open\. Corin /);
  });

  it("books the new time the policyholder picks on the next turn", async () => {
    const { result, world } = await runPick({ channel, message: "the first one", offered: [TAKEN, THURSDAY_NINE], steps: [] });
    const next = await handleTurn(
      { firmId: OWN_FIRM_ID, senderPhone: OWN.phone, message: "the first one", channel, receivedAt: NOW, state: result.nextState },
      { port: world.port, model: createScriptedModel([]).model },
    );
    expect(next.outcome).toBe("rescheduled");
    expect(world.writes).toMatchObject([{ operation: "reschedule", startsAt: result.nextState.offeredSlots[0]!.startsAt }]);
  });

  it("offers times from the refused time's day, and never the refused time, even from a port that still lists it", async () => {
    const requests: (string | null)[] = [];
    const base = createWorld().port;
    const { result } = await runPick({
      channel,
      message: "the first one",
      offered: [THURSDAY_NINE],
      steps: [],
      changes: {
        reschedule: async () => ({ kind: "slot_taken" }),
        listOpenSlots: async (context, request, now) => {
          requests.push(request.earliestDate);
          return [slot(1, THURSDAY_NINE), ...(await base.listOpenSlots(context, request, now))];
        },
      },
    });
    expect(requests).toEqual(["2026-12-17"]);
    expect(result.nextState.offeredSlots.map((entry) => entry.startsAt)).not.toContain(THURSDAY_NINE);
    expect(result.nextState.offeredSlots[0]?.startsAt).toBe("2026-12-17T13:00:00.000Z");
  });

  it("looks from tomorrow when nothing is open from the refused time's day", async () => {
    const base = createWorld().port;
    const { result, heard } = await runPick({
      channel,
      message: "the first one",
      offered: [FRIDAY_NINE],
      steps: [],
      changes: {
        reschedule: async () => ({ kind: "slot_taken" }),
        listOpenSlots: async (context, request, now) => (request.earliestDate ? [] : base.listOpenSlots(context, request, now)),
      },
    });
    expect(result.nextState.offeredSlots).toHaveLength(3);
    expect(heard).toMatch(/^That time is no longer open\. Corin /);
  });

  it("says no time is open when there is none", async () => {
    const { heard, world } = await runPick({
      channel,
      message: "the first one",
      offered: [TAKEN],
      steps: [{ text: "You're good to go." }],
      changes: { listOpenSlots: async () => [] },
    });
    expect(heard).toBe(
      "That time is no longer open. I didn't find an open time with Corin before your inspection deadline. Tell me a day and time that works, and I'll ask a supervisor.",
    );
    expect(world.writes).toEqual([]);
  });

  it("books nothing when a new list gives the offered number to another time", async () => {
    const { result, world, heard } = await runPick({
      channel,
      message: "Number 2 suits my sister, do that",
      offered: [THURSDAY_NINE, FRIDAY_NINE],
      steps: [{ toolCalls: [LIST, pick(2), pick(3)] }],
    });
    expect(world.writes).toEqual([]);
    expect(result.nextState.offeredSlots).toHaveLength(3);
    // The time they chose may still be open, so nothing says it isn't.
    expect(heard).toMatch(/^Corin (has these open times|is free)/);
  });

  it("books nothing when the number has no list behind it and the model lists to find one", async () => {
    const { result, world } = await runPick({
      channel,
      message: "Number 2 suits my sister, do that",
      offered: [],
      steps: [{ toolCalls: [pick(2)] }, { toolCalls: [LIST, pick(2)] }],
    });
    expect(world.writes).toEqual([]);
    expect(result.flags).toContain("unknown_slot");
    expect(result.nextState.offeredSlots).toHaveLength(3);
  });

  it.each([
    { offered: [THURSDAY_NINE], message: "Number 3 suits my sister", number: 3 },
    { offered: [], message: "1", number: 1 },
    { offered: [], message: "Would another day be open?", number: 1 },
    { offered: [], message: "Tuesday at 10am is no good for me", number: 1 },
  ])("books nothing listed in the same turn when the message is \"$message\"", async ({ offered, message, number }) => {
    const { result, world, heard } = await runPick({ channel, message, offered, steps: [{ toolCalls: [LIST, pick(number)] }] });
    expect(world.writes).toEqual([]);
    expect(result.flags).toContain("slot_not_shown");
    expect(result.nextState.offeredSlots).toHaveLength(3);
    expect(heard).toMatch(/^Corin (has these open times|is free)/);
  });

  it("books a listed time the message names, even when its number meant another time before", async () => {
    const { result, world } = await runPick({
      channel,
      message: "Can you move it to Tuesday at 10am?",
      offered: [THURSDAY_NINE],
      steps: [{ toolCalls: [LIST, pick(1)] }],
    });
    expect(result.outcome).toBe("rescheduled");
    expect(world.writes).toMatchObject([{ operation: "reschedule", startsAt: "2026-12-15T15:00:00.000Z" }]);
  });

  it.each(["You're good to go for Thursday at 9:00am.", "You're all set for Thursday at 9:00am."])(
    "says a time outside policy needs approval, whatever the model claims: %s",
    async (text) => {
      const { heard, world } = await runPick({
        channel,
        message: "the first one",
        offered: [THURSDAY_NINE],
        steps: [{ text }],
        changes: { reschedule: async () => ({ kind: "outside_policy", rules: ["past_deadline"] }) },
      });
      expect(heard).toMatch(/^That time needs a supervisor's approval, so your inspection on Wednesday, December 16(th)? at 10(:00am| AM) stays booked\. Would you like me to ask a supervisor\?$/);
      expect(world.writes).toEqual([]);
    },
  );
});
