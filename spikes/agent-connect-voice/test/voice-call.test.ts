import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  FAKE_ACCOUNT_SID,
  FAKE_AGENT_PHONE_NUMBER,
  FAKE_CONVERSATION_CONFIGURATION_ID,
  FAKE_CUSTOMER_PHONE_NUMBER,
  FAKE_VOICE_PUBLIC_DOMAIN,
  buildFakeCallSid,
} from "../src/fixtures.js";
import { SLOW_REPLY_TRIGGER, STUB_AGENT_REPLY, splitIntoTokens } from "../src/stub-agent.js";
import { describeCall, readAllOutboundCalls, readCallState } from "./call-state.js";
import {
  buildVoiceWebhookFields,
  isFinalTextToken,
  isTextToken,
  openRelaySocket,
  parseConversationRelayTwiml,
  postSignedForm,
  waitUntil,
  type ParsedTwiml,
  type ReceivedMessage,
  type RelayConnection,
} from "./fake-conversation-relay.js";
import { startSpikeWorker, type SpikeWorker } from "./spike-worker.js";

const EXPECTED_TOKENS = splitIntoTokens(STUB_AGENT_REPLY).map((token) => ({ type: "text", token, last: false }));
const FINAL_MARKER = { type: "text", token: "", last: true };

const textMessagesFrom = (connection: RelayConnection, startIndex: number) =>
  connection.received.slice(startIndex).filter(isTextToken).map((entry: ReceivedMessage) => entry.message);

const placeIncomingCall = async (worker: SpikeWorker, callSid: string) => {
  const response = await postSignedForm(worker, "/twiml", buildVoiceWebhookFields(callSid, "ringing"));
  const twiml = await response.text();
  return {
    status: response.status,
    contentType: response.headers.get("content-type"),
    instanceId: response.headers.get("x-call-session-instance"),
    twiml,
    parsed: parseConversationRelayTwiml(twiml),
  };
};

describe("voice call through a Durable Object, orchestrated mode", () => {
  let worker: SpikeWorker;
  const callSid = buildFakeCallSid(1);
  let incomingCall: Awaited<ReturnType<typeof placeIncomingCall>>;
  let parsedTwiml: ParsedTwiml;
  let connection: RelayConnection;

  beforeAll(async () => {
    worker = await startSpikeWorker({ voiceMode: "orchestrated" });
  });

  afterAll(async () => {
    await worker.miniflare.dispose();
  });

  it("A: answers a signed incoming-call webhook with Conversation Relay TwiML", async () => {
    incomingCall = await placeIncomingCall(worker, callSid);
    parsedTwiml = incomingCall.parsed;

    expect(incomingCall.status).toBe(200);
    expect(incomingCall.contentType).toBe("application/xml");
    expect(parsedTwiml.relayAttributes["url"]).toBe(`wss://${FAKE_VOICE_PUBLIC_DOMAIN}/ws?callSid=${callSid}`);
    expect(parsedTwiml.actionUrl).toBe(`https://${FAKE_VOICE_PUBLIC_DOMAIN}/conversation-relay-callback`);
    expect(parsedTwiml.relayAttributes["welcomeGreeting"]).toBe("Hello! How can I assist you today?");
    // The SDK pre-creates the conversation, routes the call to it by id,
    // and drops conversationConfiguration from the TwiML.
    expect(parsedTwiml.relayAttributes["conversationId"]).toMatch(/^conv_conversation_/);
    expect(parsedTwiml.relayAttributes["conversationConfiguration"]).toBeUndefined();
    expect(parsedTwiml.parameters["tacConversationId"]).toBe(parsedTwiml.relayAttributes["conversationId"]);

    const state = await readCallState(worker, callSid);
    expect(state.instanceId).toBe(incomingCall.instanceId);
    expect(state.outboundCalls.map(describeCall)).toEqual([
      `GET conversations.twilio.com/v2/ControlPlane/Configurations/${FAKE_CONVERSATION_CONFIGURATION_ID}`,
      "POST conversations.twilio.com/v2/Conversations",
    ]);
    const createBody = JSON.parse(state.outboundCalls[1]?.requestBody ?? "{}") as unknown;
    expect(createBody).toEqual({
      configurationId: FAKE_CONVERSATION_CONFIGURATION_ID,
      participants: [
        { type: "CUSTOMER", addresses: [{ channel: "VOICE", address: FAKE_CUSTOMER_PHONE_NUMBER }] },
        { type: "AI_AGENT", addresses: [{ channel: "VOICE", address: FAKE_AGENT_PHONE_NUMBER }] },
      ],
    });
  });

  it("A: rejects an incoming-call webhook signed with the wrong token", async () => {
    const response = await postSignedForm(
      worker,
      "/twiml",
      buildVoiceWebhookFields(buildFakeCallSid(99), "ringing"),
      "wrong-dummy-token",
    );
    expect(response.status).toBe(403);
    await response.arrayBuffer();
  });

  it("B: rejects a WebSocket upgrade signed with the wrong token", async () => {
    await expect(
      openRelaySocket(worker, parsedTwiml.relayAttributes["url"] ?? "", "wrong-dummy-token"),
    ).rejects.toThrow(/403/);
  });

  it("B: routes the signed WebSocket upgrade to the same Durable Object and registers the call on setup", async () => {
    connection = await openRelaySocket(worker, parsedTwiml.relayAttributes["url"] ?? "");
    expect(connection.instanceId).toBe(incomingCall.instanceId);

    connection.sendSetup(callSid, parsedTwiml.parameters);
    await waitUntil(async () => (await readCallState(worker, callSid)).sessionActive);

    const state = await readCallState(worker, callSid);
    expect(state.conversationId).toBe(parsedTwiml.relayAttributes["conversationId"]);
    expect(state.socketTracked).toBe(true);
    expect(state.diagnostics.setupEvents).toEqual([{ callSid }]);
    expect(state.outboundCalls.map(describeCall).slice(2)).toEqual([
      `GET conversations.twilio.com/v2/Conversations/${state.conversationId}/Participants`,
    ]);
  });

  it("C: streams the stub agent's reply as text tokens for a prompt", async () => {
    const startIndex = connection.received.length;
    connection.sendPrompt("Hello, I would like to book a visit.");
    await connection.waitForMessage(isFinalTextToken, 5_000, startIndex);

    expect(textMessagesFrom(connection, startIndex)).toEqual([...EXPECTED_TOKENS, FINAL_MARKER]);
  });

  it("C: ignores a partial prompt (last: false)", async () => {
    const startIndex = connection.received.length;
    connection.sendPrompt("Hello, I would", false);
    // Send a dtmf afterwards and read state, so the partial prompt has been processed.
    connection.send({ type: "dtmf", digit: "1" });
    await waitUntil(async () => (await readCallState(worker, callSid)).diagnostics.receivedMessageTypes.includes("dtmf"));
    expect(connection.received.length).toBe(startIndex);
  });

  it("C: stops the stream and sends a final marker when the caller interrupts", async () => {
    const startIndex = connection.received.length;
    connection.sendPrompt(`Could you ${SLOW_REPLY_TRIGGER}?`);
    await connection.waitForMessage(isTextToken, 5_000, startIndex);
    connection.sendInterrupt("This", 180);
    await connection.waitForMessage(isFinalTextToken, 5_000, startIndex);
    // Wait past the stub agent's next token to show nothing more is sent.
    await new Promise((resolve) => setTimeout(resolve, 600));

    const messages = textMessagesFrom(connection, startIndex);
    expect(messages[0]).toEqual(EXPECTED_TOKENS[0]);
    expect(messages.at(-1)).toEqual(FINAL_MARKER);
    expect(messages.length).toBeLessThan(EXPECTED_TOKENS.length);

    const state = await readCallState(worker, callSid);
    expect(state.diagnostics.interrupts).toEqual([
      { conversationId: state.conversationId, utteranceUntilInterrupt: "This" },
    ]);
  });

  it("C: answers a second full prompt on the same session", async () => {
    const startIndex = connection.received.length;
    connection.sendPrompt("Is Tuesday free?");
    await connection.waitForMessage(isFinalTextToken, 5_000, startIndex);
    expect(textMessagesFrom(connection, startIndex)).toEqual([...EXPECTED_TOKENS, FINAL_MARKER]);

    const state = await readCallState(worker, callSid);
    expect(state.instanceId).toBe(incomingCall.instanceId);
    expect(state.diagnostics.turns.map((turn) => turn.callerText)).toEqual([
      "Hello, I would like to book a visit.",
      `Could you ${SLOW_REPLY_TRIGGER}?`,
      "Is Tuesday free?",
    ]);
    expect(state.diagnostics.turns.every((turn) => turn.conversationId === state.conversationId)).toBe(true);
    expect(state.diagnostics.turns.every((turn) => turn.sessionObjectIsSameAsFirstTurn)).toBe(true);
    // The interrupted turn returns only the text sent before the interrupt.
    expect(state.diagnostics.turns[1]?.reply).not.toBe(STUB_AGENT_REPLY);
    expect(state.diagnostics.turns[2]?.reply).toBe(STUB_AGENT_REPLY);
  });

  it("C: releases the session and the socket when the call's socket closes", async () => {
    await connection.close();
    await waitUntil(async () => !(await readCallState(worker, callSid)).sessionActive);

    const state = await readCallState(worker, callSid);
    expect(state.instanceId).toBe(incomingCall.instanceId);
    expect(state.sessionPresent).toBe(false);
    expect(state.socketTracked).toBe(false);
    expect(state.diagnostics.disconnectedConversationIds).toEqual([state.conversationId]);
    // workerd also fires an error event ("Network connection lost.") right
    // after this clean close, which the SDK logs as a channel error. Only the
    // close is asserted here because the error event arrives later.
    expect(state.diagnostics.socketEvents[0]).toBe("close 1000 Call ended clean=true");
    expect(state.diagnostics.callEndedEvents).toEqual([{ conversationId: state.conversationId, callSid }]);
  });

  it("D: routes the action callback and the status callback to the same Durable Object", async () => {
    const actionResponse = await postSignedForm(worker, "/conversation-relay-callback", {
      ...buildVoiceWebhookFields(callSid, "completed"),
      SessionId: `VX${callSid.slice(2)}`,
      SessionStatus: "ended",
      SessionDuration: "42",
    });
    expect(actionResponse.status).toBe(200);
    expect(await actionResponse.text()).toBe("OK");
    expect(actionResponse.headers.get("x-call-session-instance")).toBe(incomingCall.instanceId);

    const statusResponse = await postSignedForm(worker, "/twilio/call-events/status", {
      ...buildVoiceWebhookFields(callSid, "completed"),
      CallDuration: "45",
      Timestamp: "Thu, 10 Dec 2026 12:00:45 +0000",
    });
    expect(statusResponse.status).toBe(200);
    expect(statusResponse.headers.get("x-call-session-instance")).toBe(incomingCall.instanceId);
    await statusResponse.arrayBuffer();

    const state = await readCallState(worker, callSid);
    expect(state.diagnostics.callStatusEvents).toEqual([{ callSid, callStatus: "completed" }]);
  });

  it("D: rejects an action callback for another account", async () => {
    const response = await postSignedForm(worker, "/conversation-relay-callback", {
      ...buildVoiceWebhookFields(callSid, "completed"),
      AccountSid: `AC${"1".repeat(32)}`,
    });
    expect(response.status).toBe(403);
    await response.arrayBuffer();
  });

  it("F: made only Conversation Orchestrator calls, sent nothing to Segment, and let nothing leave the Worker", async () => {
    const state = await readCallState(worker, callSid);
    expect(state.outboundCalls.map(describeCall)).toEqual([
      `GET conversations.twilio.com/v2/ControlPlane/Configurations/${FAKE_CONVERSATION_CONFIGURATION_ID}`,
      "POST conversations.twilio.com/v2/Conversations",
      `GET conversations.twilio.com/v2/Conversations/${state.conversationId}/Participants`,
    ]);
    const allCalls = await readAllOutboundCalls(worker);
    expect(allCalls.filter((call) => call.host.endsWith("segment.io"))).toEqual([]);
    expect(worker.escapedRequests).toEqual([]);
  });
});

describe("voice call through a Durable Object, relay-only mode", () => {
  let worker: SpikeWorker;
  const callSid = buildFakeCallSid(2);

  beforeAll(async () => {
    worker = await startSpikeWorker({ voiceMode: "relay-only" });
  });

  afterAll(async () => {
    await worker.miniflare.dispose();
  });

  it("runs a call with no outbound HTTP calls and cleans up on the action callback", async () => {
    const incomingCall = await placeIncomingCall(worker, callSid);
    expect(incomingCall.status).toBe(200);
    expect(incomingCall.parsed.relayAttributes["conversationId"]).toBeUndefined();
    expect(incomingCall.parsed.relayAttributes["conversationConfiguration"]).toBeUndefined();
    expect(incomingCall.parsed.parameters).toEqual({});

    const connection = await openRelaySocket(worker, incomingCall.parsed.relayAttributes["url"] ?? "");
    connection.sendSetup(callSid, {});
    const startIndex = connection.received.length;
    connection.sendPrompt("Hello");
    await connection.waitForMessage(isFinalTextToken, 5_000, startIndex);
    expect(textMessagesFrom(connection, startIndex)).toEqual([...EXPECTED_TOKENS, FINAL_MARKER]);

    const liveState = await readCallState(worker, callSid);
    // Without Conversation Orchestrator the SDK uses the CallSid as the conversation id.
    expect(liveState.conversationId).toBe(callSid);
    expect(liveState.sessionActive).toBe(true);

    // In relay-only mode the SDK releases the session on a completed action
    // callback, even while the socket is still open.
    const callbackResponse = await postSignedForm(worker, "/conversation-relay-callback", {
      ...buildVoiceWebhookFields(callSid, "completed"),
      SessionStatus: "ended",
    });
    expect(callbackResponse.status).toBe(200);
    expect(callbackResponse.headers.get("x-call-session-instance")).toBe(incomingCall.instanceId);
    await callbackResponse.arrayBuffer();

    const releasedState = await readCallState(worker, callSid);
    expect(releasedState.sessionActive).toBe(false);
    expect(releasedState.diagnostics.callEndedEvents).toEqual([{ conversationId: callSid, callSid }]);

    await connection.close();
    expect(releasedState.outboundCalls).toEqual([]);
    expect(worker.escapedRequests).toEqual([]);
  });

  it("hangs up through the twilio REST client and releases the session", async () => {
    const hangUpCallSid = buildFakeCallSid(4);
    const incomingCall = await placeIncomingCall(worker, hangUpCallSid);
    const connection = await openRelaySocket(worker, incomingCall.parsed.relayAttributes["url"] ?? "");
    connection.sendSetup(hangUpCallSid, {});
    // In relay-only mode the session starts on the first prompt, not on setup.
    const startIndex = connection.received.length;
    connection.sendPrompt("Hello");
    await connection.waitForMessage(isFinalTextToken, 5_000, startIndex);

    const response = await worker.miniflare.dispatchFetch(`http://localhost/calls/${hangUpCallSid}/hang-up`, {
      method: "POST",
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ hungUp: true });

    const state = await readCallState(worker, hangUpCallSid);
    expect(state.sessionActive).toBe(false);
    expect(state.outboundCalls.map(describeCall)).toEqual([
      `POST api.twilio.com/2010-04-01/Accounts/${FAKE_ACCOUNT_SID}/Calls/${hangUpCallSid}.json`,
    ]);
    expect(state.outboundCalls[0]?.requestBody).toBe("Status=completed");
    await connection.close();
    expect(worker.escapedRequests).toEqual([]);
  });
});

describe("voice call with analytics left on", () => {
  let worker: SpikeWorker;

  beforeAll(async () => {
    worker = await startSpikeWorker({ voiceMode: "relay-only", analyticsDisabled: "false" });
  });

  afterAll(async () => {
    await worker.miniflare.dispose();
  });

  it("flushes Segment events on the SDK's own timer while the Durable Object holds the call", async () => {
    const callSid = buildFakeCallSid(3);
    const incomingCall = await placeIncomingCall(worker, callSid);
    const connection = await openRelaySocket(worker, incomingCall.parsed.relayAttributes["url"] ?? "");
    connection.sendSetup(callSid, {});
    const startIndex = connection.received.length;
    connection.sendPrompt("Hello");
    await connection.waitForMessage(isFinalTextToken, 5_000, startIndex);

    // Segment's client flushes every 10 seconds. A stateless Worker request
    // ends before that, but a Durable Object holding an open socket does not.
    const waitedMilliseconds = await waitUntil(
      async () => (await readCallState(worker, callSid)).outboundCalls.length > 0,
      15_000,
      250,
    );
    expect(waitedMilliseconds).toBeGreaterThan(5_000);

    const state = await readCallState(worker, callSid);
    expect(state.outboundCalls.map(describeCall)).toEqual(["POST api.segment.io/v1/batch"]);
    type SegmentBatch = { batch?: { event?: string; anonymousId?: string }[] };
    const batch = (JSON.parse(state.outboundCalls[0]?.requestBody ?? "{}") as SegmentBatch).batch ?? [];
    expect(batch.map((entry) => entry.event)).toEqual([
      "Websocket Connected",
      "Conversation Started",
      "Conversation Initialized",
      "Response Sent",
    ]);
    expect(batch.every((entry) => entry.anonymousId === FAKE_ACCOUNT_SID)).toBe(true);

    await connection.close();
    expect(worker.escapedRequests).toEqual([]);
  });
});
