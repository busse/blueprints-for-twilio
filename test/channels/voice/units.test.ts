// Unit tests for the voice channel's parts that need no runtime: call
// routing, the socket token, signatures, the call's receipt, and the spoken
// replies. Fictional values only.
import { createHmac } from "node:crypto";

import { describe, expect, it } from "vitest";

import { createScriptedModel } from "../../../src/agent/scripted-model";
import { handleTurn, type ReceiptData } from "../../../src/agent/turn";
import { buildRoutingTable } from "../../../src/channels/sms/routing";
import { addTurn, callReceipt, callReceiptArguments, emptyCallTotals, voiceSecondsOf } from "../../../src/channels/voice/call-receipt";
import { readIncomingCall, routeCall, type IncomingCall } from "../../../src/channels/voice/call-routing";
import { checkCallToken, createCallToken, digestOf, type IssuedToken } from "../../../src/channels/voice/call-token";
import { readFormFields, verifyFormWebhook, verifySocketUpgrade } from "../../../src/channels/voice/signature";
import { signingConfigurationFrom } from "../../../src/channels/webhook-signature";
import { ordinal, speakable, SPOKEN, spokenClock, spokenReplyFor, spokenTokens, spokenWhen } from "../../../src/channels/voice/spoken-replies";
import { createWorld, NOW, OTHER, OWN, OWN_FIRM_ID } from "../../agent/fixtures";
import { BINDINGS, FAKE_ACCOUNT_SID, FAKE_AUTH_TOKEN, FIRM_A, FIRM_B } from "../../sms/firms";
import { incomingCallFields } from "./fake-conversation-relay";

const CALL_SID = `CA${"a".repeat(32)}`;
const table = buildRoutingTable(BINDINGS);

const call = (overrides: Partial<IncomingCall> = {}): IncomingCall => ({
  callSid: CALL_SID,
  accountSid: FAKE_ACCOUNT_SID,
  calledNumber: FIRM_A.number,
  callerNumber: FIRM_A.policyholderPhone,
  ...overrides,
});

describe("call routing", () => {
  it("routes by the called number only", () => {
    expect(routeCall(table, call())).toMatchObject({ kind: "routed", route: { slug: FIRM_A.slug } });
    // Firm B's policyholder calling firm A's number is still firm A's call.
    expect(routeCall(table, call({ callerNumber: FIRM_B.policyholderPhone }))).toMatchObject({ kind: "routed", route: { slug: FIRM_A.slug } });
    expect(routeCall(table, call({ calledNumber: FIRM_B.number }))).toMatchObject({ kind: "routed", route: { slug: FIRM_B.slug } });
  });

  it("refuses an unknown number, a broken table, a firm with no configuration, and a call from a firm number", () => {
    expect(routeCall(table, call({ calledNumber: "+15555550199" }))).toEqual({ kind: "refused", reason: "unknown_number" });
    const shared = buildRoutingTable({ ...BINDINGS, [`TWILIO_PHONE_NUMBER_${FIRM_B.keySuffix}`]: FIRM_A.number });
    expect(routeCall(shared, call())).toEqual({ kind: "refused", reason: "table_invalid" });
    const unconfigured = buildRoutingTable({ ...BINDINGS, [`TWILIO_CONVERSATION_CONFIGURATION_ID_${FIRM_A.keySuffix}`]: "" });
    expect(routeCall(unconfigured, call())).toEqual({ kind: "refused", reason: "firm_not_configured" });
    expect(routeCall(table, call({ callerNumber: FIRM_B.number }))).toEqual({ kind: "refused", reason: "caller_is_a_firm_number" });
  });

  it("reads only well-formed inbound calls on this account", () => {
    const fields = incomingCallFields({ callSid: CALL_SID, from: FIRM_A.policyholderPhone, to: FIRM_A.number });
    expect(readIncomingCall(fields, FAKE_ACCOUNT_SID)).toEqual({ kind: "call", call: call() });
    expect(readIncomingCall({ ...fields, CallSid: "CA123" }, FAKE_ACCOUNT_SID)).toEqual({ kind: "invalid", reason: "call_sid" });
    expect(readIncomingCall({ ...fields, AccountSid: `AC${"1".repeat(32)}` }, FAKE_ACCOUNT_SID)).toEqual({ kind: "invalid", reason: "account" });
    expect(readIncomingCall(fields, "")).toEqual({ kind: "invalid", reason: "account" });
    expect(readIncomingCall({ ...fields, From: "anonymous" }, FAKE_ACCOUNT_SID)).toEqual({ kind: "invalid", reason: "caller_number" });
    expect(readIncomingCall({ ...fields, Direction: "outbound-api" }, FAKE_ACCOUNT_SID)).toEqual({ kind: "invalid", reason: "not_inbound" });
  });
});

describe("the socket token", () => {
  const issue = async (token: string, lifetimeMs = 1_000): Promise<IssuedToken> => ({ digest: await digestOf(token), expiresAtMs: lifetimeMs, used: false });

  it("is 32 random bytes in base64url", () => {
    const first = createCallToken();
    expect(first).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(createCallToken()).not.toBe(first);
  });

  it("is accepted once, before it expires, and a wrong guess doesn't use it up", async () => {
    const token = createCallToken();
    const issued = await issue(token);
    expect(await checkCallToken(issued, null, 0)).toBe("missing");
    expect(await checkCallToken(issued, createCallToken(), 0)).toBe("wrong");
    expect(await checkCallToken(issued, token, 0)).toBe("accepted");
    expect(await checkCallToken(issued, token, 0)).toBe("used");
    expect(await checkCallToken(null, token, 0)).toBe("not_issued");
    const late = await issue(token);
    expect(await checkCallToken(late, token, 1_000)).toBe("expired");
  });
});

describe("signatures", () => {
  const sign = (data: string, authToken = FAKE_AUTH_TOKEN) => createHmac("sha1", authToken).update(data, "utf8").digest("base64");

  const withToken = (authToken: string) => signingConfigurationFrom({ TWILIO_AUTH_TOKEN: authToken });
  const accepted = async (result: Promise<{ accepted: boolean }>) => (await result).accepted;

  it("checks a form webhook over the URL and the sorted fields", async () => {
    const url = "https://voice.example.com/twiml";
    const fields = readFormFields(new URLSearchParams({ To: FIRM_A.number, CallSid: CALL_SID }).toString());
    const signature = sign(`${url}CallSid${CALL_SID}To${FIRM_A.number}`);
    const signing = withToken(FAKE_AUTH_TOKEN);
    expect(await accepted(verifyFormWebhook({ url, fields, signature, settingsHeader: null, signing }))).toBe(true);
    expect(await accepted(verifyFormWebhook({ url, fields: { ...fields, To: FIRM_B.number }, signature, settingsHeader: null, signing }))).toBe(false);
    expect(await accepted(verifyFormWebhook({ url, fields, signature: null, settingsHeader: null, signing }))).toBe(false);
    expect(await accepted(verifyFormWebhook({ url, fields, signature, settingsHeader: null, signing: withToken("") }))).toBe(false);
  });

  it("checks the socket upgrade in either documented shape and refuses a changed token", async () => {
    const requestUrl = `https://voice.example.com/ws?callSid=${CALL_SID}&callToken=abc`;
    const asServer = sign(`wss://voice.example.com/wscallSid${CALL_SID}callTokenabc`);
    const asGet = sign(`wss://voice.example.com/ws?callSid=${CALL_SID}&callToken=abc`);
    const signing = withToken(FAKE_AUTH_TOKEN);
    const check = (url: string, signature: string) => accepted(verifySocketUpgrade({ url, signature, settingsHeader: null, signing }));
    expect(await check(requestUrl, asServer)).toBe(true);
    expect(await check(requestUrl, asGet)).toBe(true);
    expect(await check(requestUrl.replace("abc", "abd"), asServer)).toBe(false);
    expect(await check(requestUrl, sign("x", "wrong-dummy-token"))).toBe(false);
  });
});

const receipt = (overrides: Partial<ReceiptData>): ReceiptData => ({
  firmId: OWN_FIRM_ID,
  appointmentId: OWN.appointmentId,
  claimId: OWN.claimId,
  channel: "voice",
  modelName: "rule-based-model",
  modelCalls: 1,
  inputTokens: 100,
  outputTokens: 20,
  latencyMs: 30,
  toolCalls: 1,
  toolNames: ["confirm_appointment"],
  outcome: "confirmed",
  receiptOutcome: "confirmed",
  messageSegments: 0,
  inboundSegments: 0,
  inboundCharacters: 20,
  replyCharacters: 0,
  ...overrides,
});

describe("the call's one receipt", () => {
  it("sums the turns and keeps the most consequential outcome", () => {
    const totals = [
      receipt({}),
      receipt({ outcome: "rescheduled", receiptOutcome: "rescheduled", toolCalls: 2 }),
      receipt({ outcome: "clarifying", receiptOutcome: "no_action", toolCalls: 0 }),
    ].reduce(addTurn, emptyCallTotals);
    expect(callReceipt(totals, 400)).toMatchObject({
      channel: "voice",
      inboundCharacters: 60,
      replyCharacters: 400,
      inboundSegments: 0,
      inputTokens: 300,
      outputTokens: 60,
      latencyMs: 90,
      toolCalls: 3,
      modelCalls: 3,
      receiptOutcome: "rescheduled",
      outcome: "rescheduled",
      messageSegments: 0,
      appointmentId: OWN.appointmentId,
    });
  });

  it("ranks a handoff above everything, holds tool calls at 100, and records nothing for a call with no turn", () => {
    const totals = [receipt({ toolCalls: 70 }), receipt({ outcome: "handed_off", receiptOutcome: "handed_to_person", toolCalls: 70 })].reduce(addTurn, emptyCallTotals);
    expect(callReceipt(totals, 0)).toMatchObject({ receiptOutcome: "handed_to_person", toolCalls: 100 });
    expect(callReceipt(emptyCallTotals, 100)).toBeNull();
  });

  it("passes receipt_record the call's voice and transcription seconds, and leaves what a call can't measure null", () => {
    const totals = [receipt({}), receipt({ inboundCharacters: 30 })].reduce(addTurn, emptyCallTotals);
    const data = callReceipt(totals, 250)!;
    expect(voiceSecondsOf(1_000, 62_001)).toBe(62);
    expect(voiceSecondsOf(5_000, 4_000)).toBe(0);
    expect(callReceiptArguments(data, 62)).toEqual({
      p_appointment_id: OWN.appointmentId,
      p_claim_id: OWN.claimId,
      p_channel: "voice",
      p_model_name: "rule-based-model",
      p_input_tokens: 200,
      p_output_tokens: 40,
      p_message_segments: 0,
      p_latency_ms: 60,
      p_tool_calls: 2,
      p_outcome: "confirmed",
      p_inbound_message_segments: 0,
      p_voice_seconds: 62,
      p_orchestrator_characters: 300,
      p_memory_generation_characters: null,
      p_memory_recalls: 0,
      // The rule-based model used tokens and reports no cache figures.
      p_cache_read_input_tokens: null,
      p_cache_write_input_tokens: null,
      p_transcription_seconds: 62,
      p_intelligence_operator_characters: null,
      p_model_calls: data.modelCalls,
      p_classifier_ms: null,
      p_model_ms: null,
      p_tool_ms: null,
      p_first_token_ms: null,
    });
  });
});

describe("spoken words", () => {
  it("says dates and times the way a person does", () => {
    expect([1, 2, 3, 4, 11, 12, 13, 21, 22, 23, 31].map(ordinal)).toEqual(["1st", "2nd", "3rd", "4th", "11th", "12th", "13th", "21st", "22nd", "23rd", "31st"]);
    expect([spokenClock(10, 0), spokenClock(13, 30), spokenClock(12, 0), spokenClock(0, 0), spokenClock(9, 5)]).toEqual(["10 AM", "1 30 PM", "noon", "midnight", "9 05 AM"]);
    expect(spokenWhen(OWN.startsAt, "America/New_York")).toBe("Wednesday, December 16th at 10 AM");
  });

  it("reads model text without links, addresses, or symbols", () => {
    expect(speakable("See https://example.com/a?b=1 or write help@example.com & we'll *help* #now 50%.")).toBe("See or write and we'll help now 50 percent.");
  });

  it("splits a reply into sentences without breaking a.m. and p.m.", () => {
    expect(spokenTokens("It's at 10 a.m. with Corin. Is that right?")).toEqual(["It's at 10 a.m. with Corin. ", "Is that right?"]);
  });

  it("has no URL, symbol, exclamation point, or SMS wording in any fixed line", () => {
    const lines = [
      SPOKEN.greeting(OWN.firmName),
      SPOKEN.confirmed("Wednesday, December 16th at 10 AM"),
      SPOKEN.handoffStaying(OWN.firmName),
      SPOKEN.failureStaying(OWN.firmName),
      SPOKEN.acknowledgement,
      SPOKEN.handoffPersonOnly(OWN.firmName),
      SPOKEN.handoffGeneral(OWN.firmName),
      SPOKEN.nothingToDo,
      SPOKEN.refused,
    ];
    for (const line of lines) {
      expect(line).not.toMatch(/https?:|www\.|[!@#*%&/:;]|\d\)|reply|text/i);
    }
    expect(SPOKEN.greeting(OWN.firmName)).toMatch(/automated scheduling assistant for Saltmarsh Adjusting/);
  });

  it("never doubles the period after a time that ends in a.m. or p.m.", () => {
    const lines = [
      SPOKEN.proposalMove(OWN.firmName, "Saturday, December 19th at 10 a.m.", "Monday, December 14th at 4 p.m.", "Wednesday, December 16th at 10 a.m."),
      SPOKEN.proposalCancel(OWN.firmName, "Monday, December 14th at 4 p.m.", "Wednesday, December 16th at 10 a.m."),
    ];
    for (const line of lines) expect(line).not.toMatch(/\.\./);
    expect(spokenTokens(lines[0]!)).toEqual([
      "I've asked a supervisor at Saltmarsh Adjusting about moving your inspection to Saturday, December 19th at 10 a.m. ",
      "A person will decide by Monday, December 14th at 4 p.m. ",
      "Until then, your inspection on Wednesday, December 16th at 10 a.m. stays booked.",
    ]);
  });

  it("hands a person-only question to a person without naming the topic", async () => {
    const world = createWorld();
    const scripted = createScriptedModel([]);
    const result = await handleTurn(
      { firmId: OWN_FIRM_ID, senderPhone: OWN.phone, message: "What is my claim worth, and who is at fault?", channel: "voice", receivedAt: NOW },
      { port: world.port, model: scripted.model },
    );
    expect(result.outcome).toBe("handed_off");
    expect(result.handoff?.channel).toBe("voice");
    const lookup = await world.port.loadContext({ firmId: OWN_FIRM_ID, senderPhone: OWN.phone, now: NOW });
    const spoken = spokenReplyFor({ result, context: lookup.kind === "found" ? lookup.context : null, firmName: OWN.firmName });
    expect(spoken).toEqual({ text: SPOKEN.handoffPersonOnly(OWN.firmName), endsCall: "handoff" });
    expect(spoken.text).not.toMatch(/cover|claim value|worth|fault|liab|pay|money/i);
    expect(world.writes).toEqual([]);
  });

  it("drops the core's SMS introduction, since the greeting already said it", async () => {
    const world = createWorld();
    const scripted = createScriptedModel([{ text: "Do you want to keep that time?" }]);
    const result = await handleTurn(
      { firmId: OWN_FIRM_ID, senderPhone: OWN.phone, message: "I have a question", channel: "voice", receivedAt: NOW },
      { port: world.port, model: scripted.model },
    );
    expect(result.reply).toMatch(/^This is the automated scheduling assistant for Saltmarsh Adjusting\./);
    const lookup = await world.port.loadContext({ firmId: OWN_FIRM_ID, senderPhone: OWN.phone, now: NOW });
    expect(spokenReplyFor({ result, context: lookup.kind === "found" ? lookup.context : null, firmName: OWN.firmName })).toEqual({
      text: "Do you want to keep that time?",
      endsCall: null,
    });
  });

  it("tells a caller who is not a policyholder in the routed firm that a person will follow up, and records nothing", async () => {
    const world = createWorld();
    const scripted = createScriptedModel([]);
    const result = await handleTurn(
      { firmId: OWN_FIRM_ID, senderPhone: OTHER.phone, message: "confirm", channel: "voice", receivedAt: NOW },
      { port: world.port, model: scripted.model },
    );
    const spoken = spokenReplyFor({ result, context: null, firmName: OWN.firmName, callerKnown: false });
    expect(spoken).toEqual({ text: SPOKEN.unknownCaller(OWN.firmName), endsCall: "unknown_caller" });
    expect(spoken.text).toMatch(/A person at Saltmarsh Adjusting will follow up\./);
    expect(spoken.text).not.toContain(OTHER.firmName);
    expect(world.writes).toEqual([]);
    expect(world.handoffs).toEqual([]);
    // A known policyholder with nothing upcoming still hears the claim-letter line.
    expect(spokenReplyFor({ result, context: null, firmName: OWN.firmName, callerKnown: true })).toEqual({ text: SPOKEN.nothingToDo, endsCall: "nothing_to_do" });
  });
});
