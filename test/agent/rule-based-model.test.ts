// The rule-based model: the stand-in that lets the app run with no model
// key. These tests check the tool calls it makes for requests that name a
// day or a part of the week, in written and in transcribed forms, and that
// its earlier rules still hold. The turn tests at the end run it through
// handleTurn with the in-memory port, so the executor and the policy twin
// still decide what happens.
import { describe, expect, it } from "vitest";

import { buildMessages, buildSystemPrompt } from "../../src/agent/prompt";
import { createRuleBasedModel, readDayRequest, readFirmCalendar, type FirmCalendar } from "../../src/agent/rule-based-model";
import type { ConversationContext, FirmPolicy } from "../../src/agent/ports";
import { handleTurn } from "../../src/agent/turn";
import { createWorld, NOW, OWN, OWN_FIRM_ID, ownPolicy } from "./fixtures";

const contextFor = async (policy: FirmPolicy): Promise<ConversationContext> => {
  const lookup = await createWorld({ policy }).port.loadContext({ firmId: OWN_FIRM_ID, senderPhone: OWN.phone, now: NOW });
  if (lookup.kind !== "found") throw new Error("the fixture policyholder has no inspection");
  return lookup.context;
};

/** The one tool call (or text) the model gives for a message, as the core would ask it. */
const answerFor = async (message: string, policy: FirmPolicy = ownPolicy()) => {
  const context = await contextFor(policy);
  const response = await createRuleBasedModel()({
    systemPrompt: buildSystemPrompt({ context, policy, now: NOW, offeredSlots: [], memory: [] }),
    messages: buildMessages({ transcript: [], message, maxCharacters: 1000 }),
    tools: [],
  });
  if (response.output.kind === "tool_calls") {
    const [call] = response.output.toolCalls;
    return { tool: call?.name, arguments: call?.arguments };
  }
  return response.output.kind === "text" ? { text: response.output.text } : { stopped: true };
};

// NOW is Monday, December 14, 2026 at 10:00am in New York. The fixture firm
// is open 8:00am to 6:00pm, and its weekends need approval.
const SATURDAY_PROPOSAL = {
  tool: "file_proposal",
  arguments: { change: "move", requested_start_local: "2026-12-19T10:00", request_summary: "Asked to move the inspection to Saturday." },
};

describe("the firm's calendar comes from the firm records", () => {
  it("reads today, the weekday, the closing time, and the weekend rule", async () => {
    const context = await contextFor(ownPolicy());
    const prompt = buildSystemPrompt({ context, policy: ownPolicy(), now: NOW, offeredSlots: [], memory: [] });
    expect(readFirmCalendar(prompt)).toEqual({ today: { year: 2026, month: 12, day: 14 }, isoWeekday: 1, closingTime: "18:00", weekendsAllowed: false });
    const allowed = buildSystemPrompt({ context, policy: ownPolicy({ weekendsAllowed: true, businessHoursEnd: "17:30:00" }), now: NOW, offeredSlots: [], memory: [] });
    expect(readFirmCalendar(allowed)).toMatchObject({ closingTime: "17:30", weekendsAllowed: true });
  });

  it("finds nothing in a prompt without the records, and then asks no dated question", async () => {
    expect(readFirmCalendar("no records here")).toBeNull();
    const response = await createRuleBasedModel()({ systemPrompt: "no records here", messages: buildMessages({ transcript: [], message: "can you come on saturday", maxCharacters: 1000 }), tools: [] });
    expect(response.output.kind).toBe("text");
  });
});

describe("requests that name a day", () => {
  it.each(["can you come on Saturday", "Can you come on Saturday?", "can you come on saturday", "CAN YOU COME ON SATURDAY", "um can you come on saturday instead"])(
    "%s files a proposal for Saturday at 10am",
    async (message) => {
      expect(await answerFor(message)).toEqual(SATURDAY_PROPOSAL);
    },
  );

  it.each(["can I move it to another day", "Can I move it to another day?", "can i move it to another day"])("%s asks for open slots with no date", async (message) => {
    expect(await answerFor(message)).toEqual({ tool: "list_open_slots", arguments: {} });
  });

  it.each(["what about Friday morning", "What about Friday morning?", "what about friday morning"])("%s asks for Friday morning slots", async (message) => {
    expect(await answerFor(message)).toEqual({ tool: "list_open_slots", arguments: { earliest_date: "2026-12-18", part_of_day: "morning" } });
  });

  it.each([
    ["tomorrow afternoon please", { earliest_date: "2026-12-15", part_of_day: "afternoon" }],
    ["could we do next week", { earliest_date: "2026-12-21" }],
    ["how about tuesday next week", { earliest_date: "2026-12-22" }],
    ["friday works better for me", { earliest_date: "2026-12-18" }],
    ["can you do mondays", { earliest_date: "2026-12-21" }],
  ])("%s asks for slots from the named day", async (message, expected) => {
    expect(await answerFor(message)).toEqual({ tool: "list_open_slots", arguments: expected });
  });

  it.each([
    ["the weekend would be better", "2026-12-19T10:00", "Asked to move the inspection to the weekend."],
    ["sunday afternoon", "2026-12-20T14:00", "Asked to move the inspection to Sunday in the afternoon."],
    ["can you come after hours", "2026-12-15T18:00", "Asked to move the inspection to an evening."],
    ["how about thursday evening", "2026-12-17T18:00", "Asked to move the inspection to Thursday in the evening."],
    ["could you come tomorrow evening", "2026-12-15T18:00", "Asked to move the inspection to tomorrow in the evening."],
  ])("%s files a proposal, since no open slot can satisfy it", async (message, start, summary) => {
    expect(await answerFor(message)).toEqual({ tool: "file_proposal", arguments: { change: "move", requested_start_local: start, request_summary: summary } });
  });

  it("asks for Saturday slots at a firm whose weekends are allowed", async () => {
    expect(await answerFor("can you come on saturday", ownPolicy({ weekendsAllowed: true }))).toEqual({
      tool: "list_open_slots",
      arguments: { earliest_date: "2026-12-19" },
    });
  });

  it("counts a weekday as the next one after today, never today", () => {
    const sunday: FirmCalendar = { today: { year: 2026, month: 12, day: 20 }, isoWeekday: 7, closingTime: "18:00", weekendsAllowed: false };
    expect(readDayRequest("sunday", sunday)?.date).toEqual({ year: 2026, month: 12, day: 27 });
    expect(readDayRequest("monday", sunday)?.date).toEqual({ year: 2026, month: 12, day: 21 });
    expect(readDayRequest("the weekend", sunday)?.date).toEqual({ year: 2026, month: 12, day: 26 });
    expect(readDayRequest("tomorrow", sunday)?.date).toEqual({ year: 2026, month: 12, day: 21 });
    const thursday: FirmCalendar = { ...sunday, today: { year: 2026, month: 12, day: 31 }, isoWeekday: 4 };
    expect(readDayRequest("next week", thursday)?.date).toEqual({ year: 2027, month: 1, day: 4 });
  });
});

describe("earlier rules still hold", () => {
  it.each([
    ["Yes, Wednesday works.", { tool: "confirm_appointment", arguments: {} }],
    ["good morning, yes please confirm it", { tool: "confirm_appointment", arguments: {} }],
    ["Don't confirm it", { text: "Would you like to confirm your inspection, or move it to another time?" }],
    ["I need to confirm with my wife", { text: "Would you like to confirm your inspection, or move it to another time?" }],
    ["yes see you wednesday", { tool: "confirm_appointment", arguments: {} }],
    ["Please cancel, I can't do Saturday or any day", { tool: "file_proposal", arguments: { change: "cancel", request_summary: "Asked to cancel the inspection." } }],
    ["Can a person call me on friday?", { tool: "hand_off_to_person", arguments: { reason: "asked_for_person", summary: "Asked to talk to a person." } }],
    ["The second one, on Thursday.", { tool: "reschedule_appointment", arguments: { slot_id: "slot-2" } }],
    ["Actually I need to move it to another day.", { tool: "list_open_slots", arguments: {} }],
  ])("%s", async (message, expected) => {
    expect(await answerFor(message)).toEqual(expected);
  });

  it.each(["Good evening.", "Good morning", "Hello?"])("%s gets the clarifying question, never a dated request", async (message) => {
    expect(await answerFor(message)).toEqual({ text: "Would you like to confirm your inspection, or move it to another time?" });
  });
});

describe("through the turn, the executor and the policy still decide", () => {
  const turn = async (message: string, policy: FirmPolicy = ownPolicy()) => {
    const world = createWorld({ policy });
    const result = await handleTurn(
      { firmId: OWN_FIRM_ID, senderPhone: OWN.phone, message, channel: "voice", receivedAt: NOW },
      { port: world.port, model: createRuleBasedModel() },
    );
    return { result, world };
  };

  it("a Saturday request becomes a proposal with the weekend rule, and the inspection stays booked", async () => {
    const { result, world } = await turn("can you come on saturday");
    expect(result.outcome).toBe("proposal_filed");
    expect(world.writes).toHaveLength(1);
    const write = world.writes[0]!;
    expect(write.operation).toBe("file_proposal");
    if (write.operation !== "file_proposal") throw new Error("expected a proposal");
    // 10:00am in New York on Saturday, December 19.
    expect(write.proposal.requestedStartsAt).toBe("2026-12-19T15:00:00.000Z");
    expect(write.proposal.rules).toEqual(["weekend"]);
    expect(write.proposal.evidence["policyholder_message"]).toBe("can you come on saturday");
    expect(world.firm(OWN_FIRM_ID).appointments.find((appointment) => appointment.id === OWN.appointmentId)?.startsAt).toBe(OWN.startsAt);
  });

  it("a Friday morning request offers morning slots from Friday on", async () => {
    const { result } = await turn("what about friday morning");
    expect(result.outcome).toBe("clarifying");
    const offered = result.nextState.offeredSlots;
    expect(offered.length).toBeGreaterThan(0);
    // Friday, December 18, comes first, and every slot is before noon in New York (UTC-5).
    expect(offered[0]!.startsAt.slice(0, 10)).toBe("2026-12-18");
    for (const slot of offered) {
      expect(slot.startsAt >= "2026-12-18").toBe(true);
      expect(Number(slot.startsAt.slice(11, 13))).toBeLessThan(17);
    }
  });

  it("an evening request is filed with the after-hours rule", async () => {
    const { result, world } = await turn("how about thursday evening");
    expect(result.outcome).toBe("proposal_filed");
    const write = world.writes[0]!;
    if (write.operation !== "file_proposal") throw new Error("expected a proposal");
    expect(write.proposal.rules).toEqual(["outside_business_hours"]);
  });

  it("a Saturday request at a firm that allows weekends offers slots and files nothing", async () => {
    const { result, world } = await turn("can you come on saturday", ownPolicy({ weekendsAllowed: true }));
    expect(world.writes).toEqual([]);
    expect(result.outcome).toBe("clarifying");
    expect(result.nextState.offeredSlots.length).toBeGreaterThan(0);
  });
});
