// Keeps two Conversation Relay sockets open for a little over 3 minutes in
// the local runtime. One gets a small message every 30 seconds, the other
// gets nothing. Afterwards both get a prompt, to check that the Durable
// Object and the SDK's call state are still the ones from the start.
// Run `npm run idle` after `npm test` has built the bundle. Local only: the
// local runtime does not apply Cloudflare's production eviction rules.

import { buildFakeCallSid } from "../src/fixtures.js";
import { readAllOutboundCalls, readCallState, describeCall } from "./call-state.js";
import {
  buildVoiceWebhookFields,
  isFinalTextToken,
  openRelaySocket,
  parseConversationRelayTwiml,
  postSignedForm,
  waitUntil,
  type RelayConnection,
} from "./fake-conversation-relay.js";
import { startSpikeWorker, type SpikeWorker } from "./spike-worker.js";

const IDLE_MILLISECONDS = 200_000;
const MESSAGE_INTERVAL_MILLISECONDS = 30_000;

const pause = (milliseconds: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, milliseconds));

type OpenCall = { callSid: string; connection: RelayConnection; closedEarly: boolean };

const startCall = async (worker: SpikeWorker, callSid: string): Promise<OpenCall> => {
  const response = await postSignedForm(worker, "/twiml", buildVoiceWebhookFields(callSid, "ringing"));
  const parsedTwiml = parseConversationRelayTwiml(await response.text());
  const connection = await openRelaySocket(worker, parsedTwiml.relayAttributes["url"] ?? "");
  connection.sendSetup(callSid, parsedTwiml.parameters);
  await waitUntil(async () => (await readCallState(worker, callSid)).sessionActive);
  const startIndex = connection.received.length;
  connection.sendPrompt("First prompt before the idle period");
  await connection.waitForMessage(isFinalTextToken, 5_000, startIndex);
  const openCall: OpenCall = { callSid, connection, closedEarly: false };
  connection.socket.addEventListener("close", () => {
    openCall.closedEarly = true;
  });
  return openCall;
};

const describeSnapshot = async (worker: SpikeWorker, call: OpenCall) => {
  const state = await readCallState(worker, call.callSid);
  return {
    instanceId: state.instanceId,
    conversationId: state.conversationId,
    sessionActive: state.sessionActive,
    socketTracked: state.socketTracked,
    turns: state.diagnostics.turns.length,
    socketEvents: state.diagnostics.socketEvents,
    clientSawClose: call.closedEarly,
  };
};

const worker = await startSpikeWorker({ voiceMode: "orchestrated" });
const chattyCall = await startCall(worker, buildFakeCallSid(301));
const silentCall = await startCall(worker, buildFakeCallSid(302));
const chattyBefore = await describeSnapshot(worker, chattyCall);
const silentBefore = await describeSnapshot(worker, silentCall);
console.log("Before idle", { chattyBefore, silentBefore });

const idleStartedAt = performance.now();
let messageCount = 0;
while (performance.now() - idleStartedAt < IDLE_MILLISECONDS) {
  await pause(MESSAGE_INTERVAL_MILLISECONDS);
  if (!chattyCall.closedEarly) {
    // An info message is a Conversation Relay message type the SDK ignores.
    chattyCall.connection.send({ type: "info", name: "keepalive", value: {} });
    messageCount += 1;
  }
  const elapsedSeconds = ((performance.now() - idleStartedAt) / 1000).toFixed(0);
  console.log(`t+${elapsedSeconds}s chatty`, await describeSnapshot(worker, chattyCall));
}
const idleSeconds = (performance.now() - idleStartedAt) / 1000;

const promptAfterIdle = async (call: OpenCall) => {
  if (call.closedEarly) return { replied: false, reason: "socket closed during idle period" };
  const startIndex = call.connection.received.length;
  const sentAt = call.connection.sendPrompt("Prompt after the idle period");
  try {
    const finalToken = await call.connection.waitForMessage(isFinalTextToken, 5_000, startIndex);
    return { replied: true, promptToFinalTokenMilliseconds: Number((finalToken.receivedAt - sentAt).toFixed(1)) };
  } catch (error) {
    return { replied: false, reason: error instanceof Error ? error.message : String(error) };
  }
};

const chattyReply = await promptAfterIdle(chattyCall);
const silentReply = await promptAfterIdle(silentCall);
const chattyAfter = await describeSnapshot(worker, chattyCall);
const silentAfter = await describeSnapshot(worker, silentCall);
console.log(`Idle period ${idleSeconds.toFixed(0)} s, ${messageCount} small messages on the chatty socket`);
console.log("After idle", { chattyAfter, chattyReply, silentAfter, silentReply });
console.log(
  "Same Durable Object instance:",
  chattyAfter.instanceId === chattyBefore.instanceId,
  silentAfter.instanceId === silentBefore.instanceId,
);
console.log(
  "Same conversation:",
  chattyAfter.conversationId === chattyBefore.conversationId,
  silentAfter.conversationId === silentBefore.conversationId,
);
console.log("All outbound calls:", (await readAllOutboundCalls(worker)).map(describeCall));
console.log("Requests that escaped the Worker:", worker.escapedRequests.length);

await chattyCall.connection.close();
await silentCall.connection.close();
await worker.miniflare.dispose();
