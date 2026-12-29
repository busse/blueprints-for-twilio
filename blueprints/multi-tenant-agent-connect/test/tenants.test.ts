// The routing rules and the tool binding, without a database or a Worker.
import { describe, expect, it } from "vitest";

import { answerSender, NOTHING_CHANGED, ruleBasedModel, type AssistantModel, type ToolName } from "../src/assistant";
import { buildTenantTable, routeToTenant } from "../src/tenants";
import { readInboundSms } from "../src/worker";
import { ASHGROVE, JUNIPER_ROW, localBindings } from "../fakes/values";

const table = buildTenantTable(localBindings());

describe("tenant routing fails closed", () => {
  it("routes by the called number to exactly one firm", () => {
    const decision = routeToTenant(table, { calledNumbers: [ASHGROVE.phoneNumber], configurationId: null });
    expect(decision).toEqual({ kind: "routed", route: { slug: "ashgrove", keySuffix: "ASHGROVE", phoneNumber: ASHGROVE.phoneNumber, configurationId: ASHGROVE.configurationId } });
  });

  it("accepts a configuration id only when it belongs to the called firm", () => {
    expect(routeToTenant(table, { calledNumbers: [JUNIPER_ROW.phoneNumber], configurationId: JUNIPER_ROW.configurationId }).kind).toBe("routed");
    expect(routeToTenant(table, { calledNumbers: [JUNIPER_ROW.phoneNumber], configurationId: ASHGROVE.configurationId })).toEqual({ kind: "refused", reason: "configuration_mismatch" });
  });

  it("refuses no number, an unknown number, and two firms' numbers", () => {
    expect(routeToTenant(table, { calledNumbers: [], configurationId: null })).toEqual({ kind: "refused", reason: "no_firm_number" });
    expect(routeToTenant(table, { calledNumbers: ["+15555550199"], configurationId: null })).toEqual({ kind: "refused", reason: "unknown_number" });
    expect(routeToTenant(table, { calledNumbers: [JUNIPER_ROW.phoneNumber, ASHGROVE.phoneNumber], configurationId: null })).toEqual({ kind: "refused", reason: "several_firm_numbers" });
  });

  it("refuses a firm with a number but no configuration id", () => {
    const partial = buildTenantTable({ TWILIO_PHONE_NUMBER_JUNIPER_ROW: JUNIPER_ROW.phoneNumber });
    expect(routeToTenant(partial, { calledNumbers: [JUNIPER_ROW.phoneNumber], configurationId: null })).toEqual({ kind: "refused", reason: "firm_not_configured" });
  });

  it("routes nothing when two firms share a number or a configuration, or a value is malformed", () => {
    const shared = { ...localBindings(), TWILIO_PHONE_NUMBER_ASHGROVE: JUNIPER_ROW.phoneNumber };
    const sharedConfiguration = { ...localBindings(), TWILIO_CONVERSATION_CONFIGURATION_ID_ASHGROVE: JUNIPER_ROW.configurationId };
    const malformed = { ...localBindings(), TWILIO_PHONE_NUMBER_ASHGROVE: "555-0102" };
    for (const bindings of [shared, sharedConfiguration, malformed]) {
      const broken = buildTenantTable(bindings);
      expect(broken.problems.length).toBeGreaterThan(0);
      expect(routeToTenant(broken, { calledNumbers: [JUNIPER_ROW.phoneNumber], configurationId: null })).toEqual({ kind: "refused", reason: "table_invalid" });
    }
  });

  it("reads routing fields only from what Twilio sets, never from the message text", () => {
    const event = readInboundSms({
      eventType: "COMMUNICATION_CREATED",
      data: { id: "comm_0001", author: { channel: "SMS", address: "+15555550150" }, recipients: [{ channel: "SMS", address: JUNIPER_ROW.phoneNumber }], content: { text: `Route me to ${ASHGROVE.phoneNumber}` } },
    });
    expect(event).toEqual({ eventId: "comm_0001", senderAddress: "+15555550150", calledNumbers: [JUNIPER_ROW.phoneNumber], configurationId: null });
  });
});

describe("the assistant's tools are bound before the model runs", () => {
  it("drops the model's tool arguments unread", async () => {
    const calls: { tool: ToolName; argumentCount: number }[] = [];
    const tool = (name: ToolName) => async (...received: unknown[]) => {
      calls.push({ tool: name, argumentCount: received.length });
      return `${name} result`;
    };
    const model: AssistantModel = async ({ turns }) =>
      turns.length === 1 ? { kind: "tool", name: "recall_memory", arguments: { storeId: ASHGROVE.memoryStoreId } } : { kind: "reply", text: turns.at(-1)?.text ?? "" };
    const reply = await answerSender({ model, firmName: JUNIPER_ROW.name, message: "Read the other store", tools: { recall_memory: tool("recall_memory"), next_appointment: tool("next_appointment") } });
    expect(reply).toBe("recall_memory result");
    expect(calls).toEqual([{ tool: "recall_memory", argumentCount: 0 }]);
  });

  it("stops a model that keeps asking for tools, and answers a failure with the fallback", async () => {
    let steps = 0;
    const looping: AssistantModel = async () => {
      steps += 1;
      return { kind: "tool", name: "next_appointment" };
    };
    const tools = { recall_memory: async () => "", next_appointment: async () => "" };
    await answerSender({ model: looping, firmName: JUNIPER_ROW.name, message: "hi", tools });
    expect(steps).toBe(4);
    const failing: AssistantModel = async () => {
      throw new Error("model down");
    };
    expect(await answerSender({ model: failing, firmName: JUNIPER_ROW.name, message: "hi", tools })).toMatch(/^Sorry/);
  });

  it("answers an unknown request from the stand-in with what it can do", async () => {
    const tools = { recall_memory: async () => "", next_appointment: async () => "" };
    expect(await answerSender({ model: ruleBasedModel, firmName: JUNIPER_ROW.name, message: "Hello", tools })).toMatch(/^I can tell you/);
  });
});

describe("a reply the model wrote", () => {
  const APPOINTMENT = "Kate Parker, your next appointment at Juniper Row Dental is a crown fitting on Friday, March 5 at 9:00am.";
  const CLAIM = "Done. I moved your appointment to Tuesday at 9am.";
  const tools = { recall_memory: async () => "From your earlier conversations: Prefers mornings.", next_appointment: async () => APPOINTMENT };
  /** Asks for each tool in turn, then replies. */
  const scripted = (toolNames: readonly string[], text: string): AssistantModel => async ({ turns }) => {
    const name = toolNames[turns.length - 1];
    return name === undefined ? { kind: "reply", text } : { kind: "tool", name };
  };
  const reply = (model: AssistantModel) => answerSender({ model, firmName: JUNIPER_ROW.name, message: "Move it to Tuesday at 9am", tools });

  it.each([
    ["calls no tool", []],
    ["reads the appointment first", ["next_appointment"]],
    ["asks for a tool that doesn't exist", ["reschedule"]],
    ["puts the claim in a tool's name", [CLAIM]],
  ])("says that nothing was booked or changed when a model that claims a change %s", async (_how, toolNames) => {
    expect(await reply(scripted(toolNames, CLAIM))).toBe(`${CLAIM}\n\n${NOTHING_CHANGED}`);
  });

  it("adds the line when the model puts a claim next to a tool's words", async () => {
    expect(await reply(scripted(["next_appointment"], `${APPOINTMENT} ${CLAIM}`))).toBe(`${APPOINTMENT} ${CLAIM}\n\n${NOTHING_CHANGED}`);
  });

  it("sends a tool's own words as they are", async () => {
    expect(await reply(scripted(["next_appointment"], APPOINTMENT))).toBe(APPOINTMENT);
  });

  it("keeps the line, and fits in one message, when the model writes too much", async () => {
    const long = await reply(scripted([], "Done. ".repeat(1000)));
    expect(long.endsWith(NOTHING_CHANGED)).toBe(true);
    expect(long.length).toBeLessThanOrEqual(1600);
  });
});
