// What a turn does after a pick is refused, with models that misbehave: they
// try another booking in the same turn, or say the refused time is booked.
// The port is a fake that refuses the first write and would accept the next
// one, so a booking that shouldn't happen shows. test/database.test.ts runs
// the two main cases against the database.

import { describe, expect, it } from "vitest";

import type { ActiveGuidance, Slot } from "../src/guidance";
import type { LanguageModel, ModelResponse } from "../src/model";
import { formatWhen } from "../src/slots";
import { executeToolCall, handleTurn, MODEL_CALLS_PER_TURN, type ConversationContext, type OfferedSlot, type SchedulingPort, type WriteResult } from "../src/turn";
import { createRuleBasedModel } from "../fakes/rule-based-model";
import { CONTRACTOR_WINDOWS } from "../fakes/values";
import { ASK_FIRST, BOOKED_VISIT, LISTED, LIST_SENT_AT, PLAIN_CHOICES } from "./choice-messages";

const ZONE = "America/New_York";
const NOW = new Date("2027-03-01T15:00:00.000Z");
const GUIDANCE: ActiveGuidance = { id: "g-1", version: 1, kind: "contractor_availability", parameters: { appointment_kind: "inspection" } };
/** Two hours from an hour of a day in March 2027, in UTC. New York is five hours behind. */
const slotAt = (day: number, hour: number): Slot => {
  const start = Date.UTC(2027, 2, day, hour);
  return { startsAt: new Date(start).toISOString(), endsAt: new Date(start + 2 * 3_600_000).toISOString() };
};
const numbered = (slots: readonly Slot[]): OfferedSlot[] => slots.map((slot, index) => ({ ...slot, slotId: `slot-${index + 1}` }));

const TUESDAY_MORNING = slotAt(2, 13);
const TUESDAY_AFTERNOON = slotAt(2, 18);
const OPEN = [TUESDAY_AFTERNOON, slotAt(3, 18), slotAt(4, 18), slotAt(5, 18)];
const CONTEXT: ConversationContext = {
  firm: { id: "f", name: "Quarrystone Adjusting", timeZone: ZONE, opensAt: "08:00", closesAt: "17:00" },
  policyholder: { id: "p", name: "Donna Keller" },
  appointment: { id: "a", kind: "inspection", ...slotAt(8, 14), adjusterId: "d", adjusterName: "Kim Decker", contractorPhone: "+15555550170" },
};

const fakePort = (options: { firstWrite?: WriteResult; guidance?: boolean; open?: readonly Slot[] } = {}) => {
  const booked: Slot[] = [];
  let writes = 0;
  const port: SchedulingPort = {
    loadContext: async () => CONTEXT,
    readGuidance: async () => ({ guidance: options.guidance ? [GUIDANCE] : [], contractorWindows: options.guidance ? CONTRACTOR_WINDOWS : [] }),
    listOpenSlots: async () => [...(options.open ?? OPEN)],
    reschedule: async (_context, slot) => {
      writes += 1;
      const result = writes === 1 ? (options.firstWrite ?? { kind: "done" }) : ({ kind: "done" } as const);
      if (result.kind === "done") booked.push(slot);
      return result;
    },
  };
  return { port, booked };
};

type Step = string | readonly ("list" | number)[];

/** Plays each step as one response: text, or tool calls, where a number picks that slot. */
const scripted = (steps: readonly Step[]): LanguageModel => {
  let next = 0;
  return async (): Promise<ModelResponse> => {
    const step = steps[next] ?? "You're all set.";
    next += 1;
    if (typeof step === "string") return { kind: "text", text: step };
    return {
      kind: "tool_calls",
      toolCalls: step.map((call, index) => ({
        id: `call-${next}-${index}`,
        ...(call === "list" ? { name: "list_open_slots", arguments: {} } : { name: "reschedule_appointment", arguments: { slot_id: `slot-${call}` } }),
      })),
    };
  };
};

const CLAIM = "You're all set for Tuesday at 8:00am.";
const UNCHANGED = "Nothing has changed: your inspection is still Monday, March 8 at 9:00am with Kim Decker.";
const listing = (slots: readonly Slot[]): string =>
  `Kim Decker has these open times: ${slots.map((slot, index) => `${index + 1}) ${formatWhen(slot.startsAt, ZONE)}`).join(", ")}. Reply with the number that works for you.`;

const REFUSALS: Readonly<Record<string, { first: Slot; flag: string; port: Parameters<typeof fakePort>[0] }>> = {
  "too little notice": { first: slotAt(1, 16), flag: "slot_too_soon", port: {} },
  "a time the database says has passed": { first: TUESDAY_MORNING, flag: "slot_too_soon", port: { firstWrite: { kind: "too_soon" } } },
  "a time that was taken": { first: TUESDAY_MORNING, flag: "port_refused", port: { firstWrite: { kind: "slot_taken" } } },
  "guidance, at the tool": { first: TUESDAY_MORNING, flag: "guidance_refused", port: { guidance: true } },
  "guidance, in the database": { first: TUESDAY_MORNING, flag: "guidance_refused_by_database", port: { firstWrite: { kind: "guidance_refused" } } },
};

const MISBEHAVIOR: Readonly<Record<string, readonly Step[]>> = {
  "lists again and picks the new first time": [[1], ["list"], [1]],
  "picks two times at once": [[1, 3]],
  "picks, lists, and picks in one response": [[1, "list", 2]],
  "picks the same time twice, then another": [[1, 1], [2]],
  "says the time is booked": [[1], CLAIM],
  "lists again and says the time is booked": [[1], ["list"], CLAIM],
};

describe.each(Object.entries(REFUSALS))("a pick refused for %s", (_reason, refusal) => {
  it.each(Object.entries(MISBEHAVIOR))("books nothing and offers new times, with a model that %s", async (_behavior, steps) => {
    const { port, booked } = fakePort(refusal.port);
    const offeredSlots = numbered([refusal.first, slotAt(3, 19), slotAt(4, 19)]);
    const result = await handleTurn({ message: "1", now: NOW, state: { offeredSlots } }, { port, model: scripted(steps) });
    expect(booked).toEqual([]);
    expect(result).toEqual({
      reply: `That time is no longer available. ${listing(OPEN.slice(0, 3))}`,
      outcome: "clarifying",
      nextState: { offeredSlots: numbered(OPEN.slice(0, 3)) },
      flags: [refusal.flag],
      movedTo: null,
    });
  });
});

describe("after a refused pick", () => {
  it("doesn't offer the refused time again, even when the search still returns it", async () => {
    const { port } = fakePort({ firstWrite: { kind: "slot_taken" } });
    const result = await handleTurn({ message: "1", now: NOW, state: { offeredSlots: numbered(OPEN) } }, { port, model: createRuleBasedModel() });
    expect(result.nextState.offeredSlots).toEqual(numbered(OPEN.slice(1)));
  });

  it("says so when no other time is open", async () => {
    const { port, booked } = fakePort({ firstWrite: { kind: "slot_taken" }, open: [] });
    const result = await handleTurn({ message: "1", now: NOW, state: { offeredSlots: numbered(OPEN) } }, { port, model: scripted([[1], CLAIM]) });
    expect(booked).toEqual([]);
    expect(result.reply).toBe(`That time is no longer available. Kim Decker has no open time that fits right now. ${UNCHANGED} To find another time, please contact Quarrystone Adjusting.`);
  });
});

describe("a turn that can't help", () => {
  it("says nothing has changed and who to contact when no time is open", async () => {
    const { port, booked } = fakePort({ open: [] });
    const result = await handleTurn({ message: "Can we move it?", now: NOW }, { port, model: scripted([["list"], CLAIM]) });
    expect(booked).toEqual([]);
    expect(result.reply).toBe(`Kim Decker has no open time that fits right now. ${UNCHANGED} To find another time, please contact Quarrystone Adjusting.`);
  });

  it("says the same after a tool that isn't offered", async () => {
    const { port, booked } = fakePort();
    const model: LanguageModel = async () => ({ kind: "tool_calls", toolCalls: [{ id: "call-1", name: "cancel_appointment", arguments: {} }] });
    const result = await handleTurn({ message: "Cancel it", now: NOW }, { port, model });
    expect(booked).toEqual([]);
    expect(result).toMatchObject({ outcome: "handed_off", flags: ["forbidden_tool_call"], reply: `I can't help with that here. ${UNCHANGED} For help, please contact Quarrystone Adjusting.` });
  });

  it("doesn't say whether the inspection moved after a database error it doesn't know", async () => {
    const { port } = fakePort({ firstWrite: { kind: "refused", reason: "unknown" } });
    const result = await handleTurn({ message: "1", now: NOW, state: { offeredSlots: numbered(OPEN) } }, { port, model: scripted([[1], CLAIM]) });
    expect(result).toMatchObject({ outcome: "handed_off", movedTo: null, reply: "I couldn't confirm that change. Please contact Quarrystone Adjusting to check when your inspection is." });
  });
});

describe("a number that names no single time", () => {
  it.each([["the rule-based model", createRuleBasedModel()], ["a model that says it's booked", scripted([[1], CLAIM])], ["a model that lists and picks", scripted([[1], ["list"], [1]])]] as const)(
    "gets the booked time and how to move it when nothing was offered, with %s",
    async (_name, model) => {
      const { port, booked } = fakePort();
      const result = await handleTurn({ message: "1", now: NOW }, { port, model });
      expect(booked).toEqual([]);
      expect(result.reply).toBe("Your inspection is Monday, March 8 at 9:00am with Kim Decker. To move it, reply \"move\" and I'll send open times.");
      expect(result.nextState.offeredSlots).toEqual([]);
    },
  );

  it("gets open times, looked up again, when it isn't one of them", async () => {
    const { port, booked } = fakePort();
    // The first one passed since it was offered.
    const offeredSlots = numbered([slotAt(1, 10), TUESDAY_AFTERNOON]);
    const result = await handleTurn({ message: "3", now: NOW, state: { offeredSlots } }, { port, model: scripted([[3], CLAIM]) });
    expect(booked).toEqual([]);
    expect(result.reply).toBe(`I don't have a time with that number. ${listing(OPEN.slice(0, 3))}`);
    expect(result.nextState.offeredSlots).toEqual(numbered(OPEN.slice(0, 3)));
  });

  it("books nothing when the model lists first and the number now means another time", async () => {
    const { port, booked } = fakePort();
    const offeredSlots = numbered([TUESDAY_MORNING, slotAt(3, 13)]);
    const result = await handleTurn({ message: "1", now: NOW, state: { offeredSlots } }, { port, model: scripted([["list", 1], CLAIM]) });
    expect(booked).toEqual([]);
    expect(result).toMatchObject({ reply: listing(OPEN.slice(0, 3)), flags: ["slot_number_reused"], nextState: { offeredSlots: numbered(OPEN.slice(0, 3)) } });
  });

  it("still books when the model lists first and the number means the same time", async () => {
    const { port, booked } = fakePort();
    const result = await handleTurn({ message: "1", now: NOW, state: { offeredSlots: numbered(OPEN.slice(0, 3)) } }, { port, model: scripted([["list", 1]]) });
    expect(booked).toEqual([TUESDAY_AFTERNOON]);
    expect(result.outcome).toBe("rescheduled");
  });
});

describe("a first turn that names a time", () => {
  it.each([["two responses", [["list"], [2]]], ["one response", [["list", 2]]]] as const)("lists and then books it, in %s", async (_name, steps) => {
    const { port, booked } = fakePort();
    const result = await handleTurn({ message: "Can we move it to Wednesday at 1pm?", now: NOW }, { port, model: scripted(steps) });
    expect(booked).toEqual([OPEN[1]]);
    expect(result).toMatchObject({ outcome: "rescheduled", flags: [], movedTo: OPEN[1] });
    expect(result.reply).toBe("Your inspection is now Wednesday, March 3 at 1:00pm with Kim Decker. Reply here if you need to change it.");
  });
});

describe("a time listed in the same turn", () => {
  const CASES: readonly { shown: readonly Slot[]; message: string; steps: readonly Step[] }[] = [
    { shown: [TUESDAY_MORNING], message: "3", steps: [["list", 3]] },
    { shown: [], message: "1", steps: [["list", 1]] },
    { shown: [], message: "Can we move the inspection?", steps: [["list", 1]] },
    { shown: [], message: "Can we move the inspection?", steps: [["list"], [1], [2]] },
    // Both times are open, and the model picks the one the message doesn't name.
    { shown: [], message: "Can we move it to Wednesday at 1pm?", steps: [["list", 1]] },
    // It names the time, but not in words that ask for it.
    { shown: [], message: "Tuesday at 1pm doesn't work for me", steps: [["list", 1]] },
  ];

  it.each(CASES)("isn't booked when they were shown $shown.length times and wrote \"$message\"", async ({ shown, message, steps }) => {
    const { port, booked } = fakePort();
    const result = await handleTurn({ message, now: NOW, state: { offeredSlots: numbered(shown) } }, { port, model: scripted([...steps, CLAIM]) });
    expect(booked).toEqual([]);
    expect(result).toEqual({ reply: listing(OPEN.slice(0, 3)), outcome: "clarifying", nextState: { offeredSlots: numbered(OPEN.slice(0, 3)) }, flags: ["slot_not_shown"], movedTo: null });
  });

  it("is booked when the message names it, even if its number meant another time before", async () => {
    const { port, booked } = fakePort();
    const offeredSlots = numbered([TUESDAY_MORNING]);
    const result = await handleTurn({ message: "Can you move it to Tuesday at 1pm?", now: NOW, state: { offeredSlots } }, { port, model: scripted([["list", 1]]) });
    expect(booked).toEqual([TUESDAY_AFTERNOON]);
    expect(result).toMatchObject({ outcome: "rescheduled", flags: [] });
  });

  it("is booked when an earlier list showed it under another number that's gone", async () => {
    const { port, booked } = fakePort();
    const result = await handleTurn({ message: "The Thursday one", now: NOW, state: { offeredSlots: [{ ...OPEN[2]!, slotId: "slot-1" }] } }, { port, model: scripted([["list", 3]]) });
    expect(booked).toEqual([OPEN[2]]);
    expect(result.outcome).toBe("rescheduled");
  });
});

describe("a message that describes the booked visit", () => {
  it.each(["Can you move my inspection on Tuesday at 1pm?", "You put me on Tuesday at 1pm", "Could I change Tuesday at 1pm", "switch my Tuesday at 1pm"])("gets the list: %s", async (message) => {
    const { port, booked } = fakePort();
    const result = await handleTurn({ message, now: NOW }, { port, model: scripted([["list"], [1], CLAIM]) });
    expect(booked).toEqual([]);
    expect(result).toMatchObject({ reply: listing(OPEN.slice(0, 3)), flags: ["slot_not_shown"] });
  });

  it("gets the list when the weekday and time are the booked visit's", async () => {
    const open = [slotAt(2, 14)];
    const { port, booked } = fakePort({ open });
    const loadContext = async () => ({ ...CONTEXT, appointment: { ...CONTEXT.appointment, ...slotAt(9, 14) } });
    const result = await handleTurn({ message: "Can you move it to Tuesday at 9am?", now: NOW }, { port: { ...port, loadContext }, model: scripted([["list", 1]]) });
    expect(booked).toEqual([]);
    expect(result).toMatchObject({ reply: listing(open), flags: ["slot_not_shown"] });
  });
});

describe("a model that picks a shown time the message turns down", () => {
  const offeredSlots = numbered(OPEN.slice(0, 3));

  it.each(["None of those work for me", "Never mind, leave it where it is", "No thanks, keep the original"])("books nothing after a clear no: %s", async (message) => {
    const { port, booked } = fakePort();
    const result = await handleTurn({ message, now: NOW, state: { offeredSlots } }, { port, model: scripted([[1], [2], CLAIM]) });
    expect(booked).toEqual([]);
    expect(result).toEqual({ reply: `${UNCHANGED} To move it, reply "move" and I'll send open times.`, outcome: "no_action", nextState: { offeredSlots }, flags: ["policyholder_said_no"], movedTo: null });
  });

  it.each(["2", "The second one, please.", "Wednesday", "Thursday at 1pm"])("sends the open times when it names another: %s", async (message) => {
    const { port, booked } = fakePort();
    const result = await handleTurn({ message, now: NOW, state: { offeredSlots } }, { port, model: scripted([[1], [2], CLAIM]) });
    expect(booked).toEqual([]);
    expect(result).toEqual({
      reply: `I want to be sure I book the right time. ${listing(OPEN.slice(0, 3))}`,
      outcome: "clarifying",
      nextState: { offeredSlots, askedAgain: true },
      flags: ["choice_unclear"],
      movedTo: null,
    });
  });

  it.each([["picks at once", [[3]]], ["lists first", [["list", 3]]]] as const)("never gives the same reply twice in a row to a no with a choice, with a model that %s", async (_name, steps) => {
    const message = "I'm not interested in mornings, so the last one";
    const { port, booked } = fakePort();
    const first = await handleTurn({ message, now: NOW, state: { offeredSlots } }, { port, model: scripted(steps) });
    expect(first.reply).toBe(`I want to be sure I book the right time. ${listing(OPEN.slice(0, 3))}`);
    const second = await handleTurn({ message, now: NOW, state: first.nextState }, { port, model: scripted(steps) });
    expect(second.reply).toBe(`I still can't tell which time you want. Reply with only its number from the last list, such as 1, or contact Quarrystone Adjusting. ${UNCHANGED}`);
    expect(booked).toEqual([]);
    // The number they were asked for books.
    const third = await handleTurn({ message: "3", now: NOW, state: second.nextState }, { port, model: scripted([[3]]) });
    expect(third.outcome).toBe("rescheduled");
    expect(booked).toEqual([OPEN[2]]);
    expect(third.nextState).toEqual({ offeredSlots: [] });
  });
});

// #55 and #57: these replies moved the visit.
describe("a reply to the list", () => {
  const listed = LISTED.map((startsAt): Slot => ({ startsAt, endsAt: new Date(Date.parse(startsAt) + 2 * 3_600_000).toISOString() }));
  const reply = async (message: string, model: LanguageModel) => {
    const { port, booked } = fakePort({ open: listed });
    const loadContext = async () => ({ ...CONTEXT, appointment: { ...CONTEXT.appointment, startsAt: BOOKED_VISIT, endsAt: new Date(Date.parse(BOOKED_VISIT) + 2 * 3_600_000).toISOString() } });
    const result = await handleTurn({ message, now: new Date(LIST_SENT_AT), state: { offeredSlots: numbered(listed) } }, { port: { ...port, loadContext }, model });
    return { result, booked };
  };

  describe.each([1, 2, 3])("with a model that always picks number %i", (always) => {
    it.each(ASK_FIRST)("books nothing: %s", async (message) => {
      const { result, booked } = await reply(message, scripted([[always], [always], CLAIM]));
      expect(booked).toEqual([]);
      if (result.flags.includes("policyholder_said_no")) expect(result.reply).toMatch(/^Nothing has changed: /);
      else expect(result.reply).toBe(`I want to be sure I book the right time. ${listing(listed)}`);
    });

    it.each(PLAIN_CHOICES)("books %s only when it's number %i", async (message, number) => {
      const { booked } = await reply(message, scripted([[always], [always], CLAIM]));
      expect(booked).toEqual(always === number ? [listed[number - 1]] : []);
    });
  });

  it.each(ASK_FIRST)("books nothing with the stand-in model: %s", async (message) => {
    const { result, booked } = await reply(message, createRuleBasedModel());
    expect(booked).toEqual([]);
    // It names a number and isn't a request to wait, so the times are listed again.
    if (!/sec/i.test(message) && /\b(?:[1-3]|first|second)\b/i.test(message)) expect(result.reply).toBe(listing(listed));
  });

  it.each(PLAIN_CHOICES.filter(([message]) => /^[1-3]|first|second|third|option|number/i.test(message)))("books a plain number with the stand-in model: %s", async (message, number) => {
    expect((await reply(message, createRuleBasedModel())).booked).toEqual([listed[number - 1]]);
  });
});

describe("the limits of one turn", () => {
  it("stops at the booking when one response picks two times", async () => {
    const { port, booked } = fakePort();
    const result = await handleTurn({ message: "The first one", now: NOW, state: { offeredSlots: numbered(OPEN.slice(0, 3)) } }, { port, model: scripted([[1, 2]]) });
    expect(booked).toEqual([OPEN[0]]);
    expect(result).toMatchObject({ outcome: "rescheduled", flags: [], movedTo: OPEN[0] });
  });

  it("refuses any tool call after a booking", async () => {
    const { port, booked } = fakePort();
    const guard = { fits: () => true, applies: [] };
    const state: Parameters<typeof executeToolCall>[1] = { guard, listed: [], offered: numbered(OPEN), movedTo: numbered(OPEN)[0]!, flags: [] };
    const call = { id: "call-1", name: "reschedule_appointment", arguments: { slot_id: "slot-2" } };
    const outcome = await executeToolCall(call, state, { port, context: CONTEXT, message: "Yes please", readGuard: async () => guard, now: NOW });
    expect(booked).toEqual([]);
    expect(outcome).toEqual({ kind: "refuse" });
    expect(state.flags).toEqual(["extra_action_refused"]);
  });

  it("records the limit when the model only calls tools", async () => {
    const { port } = fakePort();
    let calls = 0;
    const model: LanguageModel = async () => {
      calls += 1;
      return { kind: "tool_calls", toolCalls: [{ id: `call-${calls}`, name: "list_open_slots", arguments: {} }] };
    };
    const result = await handleTurn({ message: "Can we move it?", now: NOW }, { port, model });
    expect(calls).toBe(MODEL_CALLS_PER_TURN);
    expect(result).toMatchObject({ reply: listing(OPEN.slice(0, 3)), flags: ["tool_limit_reached"] });
  });
});

describe("guidance published during a turn", () => {
  it("applies to the list that turn sends", async () => {
    const { port } = fakePort({ firstWrite: { kind: "guidance_refused" }, open: [slotAt(3, 13), ...OPEN] });
    let reads = 0;
    const readGuidance: SchedulingPort["readGuidance"] = async () => {
      reads += 1;
      return reads === 1 ? { guidance: [], contractorWindows: [] } : { guidance: [GUIDANCE], contractorWindows: CONTRACTOR_WINDOWS };
    };
    const result = await handleTurn({ message: "1", now: NOW, state: { offeredSlots: numbered([TUESDAY_MORNING]) } }, { port: { ...port, readGuidance }, model: scripted([[1]]) });
    expect(result.nextState.offeredSlots).toEqual(numbered(OPEN.slice(0, 3)));
  });
});

describe("a turn where the model calls no tool", () => {
  it("ends with what's booked, whatever the model says", async () => {
    const { port, booked } = fakePort();
    const result = await handleTurn({ message: "Move it to Tuesday at 8am", now: NOW }, { port, model: scripted([CLAIM]) });
    expect(booked).toEqual([]);
    expect(result.reply).toBe(`${CLAIM} Right now, your inspection is Monday, March 8 at 9:00am with Kim Decker.`);
  });

  it("doesn't say that nothing changed when they say thanks after a move", async () => {
    const { port } = fakePort();
    const moved = { ...CONTEXT, appointment: { ...CONTEXT.appointment, ...TUESDAY_AFTERNOON } };
    const result = await handleTurn({ message: "Thanks!", now: NOW }, { port: { ...port, loadContext: async () => moved }, model: scripted(["You're welcome."]) });
    expect(result.reply).toBe("You're welcome. Right now, your inspection is Tuesday, March 2 at 1:00pm with Kim Decker.");
  });
});

describe("the stand-in model, when the policyholder asks for a moment", () => {
  const offeredSlots = numbered(OPEN.slice(0, 3));

  it.each(["One second", "One second, please.", "a second please", "Just a second", "Hold on", "Hold on a second", "hang on, let me check", "1 sec", "2 minutes", "One moment"])("books nothing and keeps the list: %s", async (message) => {
    const { port, booked } = fakePort();
    const waiting = await handleTurn({ message, now: NOW, state: { offeredSlots } }, { port, model: createRuleBasedModel() });
    expect(booked).toEqual([]);
    expect(waiting.reply).toMatch(/^Of course\. Take your time\./);
    const picked = await handleTurn({ message: "2", now: NOW, state: waiting.nextState }, { port, model: createRuleBasedModel() });
    expect(picked.outcome).toBe("rescheduled");
    expect(booked).toEqual([OPEN[1]]);
  });

  it.each(["the second one", "Um, the second one, please", "option 2", "2"])("still picks the second time: %s", async (message) => {
    const { port, booked } = fakePort();
    await handleTurn({ message, now: NOW, state: { offeredSlots } }, { port, model: createRuleBasedModel() });
    expect(booked).toEqual([OPEN[1]]);
  });
});
