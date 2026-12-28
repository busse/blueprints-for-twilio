// Local timing for the voice spike. Run `npm run measure` after `npm test`
// has built the bundle. Every number is from one developer machine, with
// fake Twilio responses that return at once and a stub agent with no model
// call. They measure the glue between the socket and the SDK, not the time
// a caller waits for the first spoken word, and they do not predict timings
// on Cloudflare.

import { buildFakeCallSid } from "../src/fixtures.js";
import { readCallState } from "./call-state.js";
import {
  buildVoiceWebhookFields,
  isTextToken,
  isFinalTextToken,
  openRelaySocket,
  parseConversationRelayTwiml,
  postSignedForm,
  waitUntil,
} from "./fake-conversation-relay.js";
import { startSpikeWorker, type VoiceMode } from "./spike-worker.js";

const CALLS_PER_MODE = 10;
const PROMPTS_PER_CALL = 5;

const median = (values: number[]): number => {
  const sorted = [...values].sort((first, second) => first - second);
  return sorted[Math.floor(sorted.length / 2)] ?? Number.NaN;
};

const summarize = (label: string, values: number[]): void => {
  const sorted = [...values].sort((first, second) => first - second);
  console.log(
    `${label}: n=${values.length}, min ${sorted[0]?.toFixed(1)}, median ${median(values).toFixed(1)}, max ${sorted.at(-1)?.toFixed(1)} ms`,
  );
};

const measureMode = async (voiceMode: VoiceMode, callSidOffset: number): Promise<void> => {
  const worker = await startSpikeWorker({ voiceMode });
  const incomingCallTimes: number[] = [];
  const upgradeTimes: number[] = [];
  const setupHandledTimes: number[] = [];
  const setupHandledInObjectClock: number[] = [];
  const firstPromptToFirstToken: number[] = [];
  const laterPromptToFirstToken: number[] = [];
  const promptToFinalToken: number[] = [];
  const promptToFirstTokenInObjectClock: number[] = [];

  for (let callIndex = 0; callIndex < CALLS_PER_MODE; callIndex += 1) {
    const callSid = buildFakeCallSid(callSidOffset + callIndex);

    let startedAt = performance.now();
    const webhookResponse = await postSignedForm(worker, "/twiml", buildVoiceWebhookFields(callSid, "ringing"));
    const parsedTwiml = parseConversationRelayTwiml(await webhookResponse.text());
    incomingCallTimes.push(performance.now() - startedAt);

    startedAt = performance.now();
    const connection = await openRelaySocket(worker, parsedTwiml.relayAttributes["url"] ?? "");
    upgradeTimes.push(performance.now() - startedAt);

    // Setup counts as handled when the SDK has registered the session
    // (orchestrated mode, after its participants lookup) or has run its setup
    // callback (relay-only mode, where the session starts on the first prompt).
    const setupSentAt = connection.sendSetup(callSid, parsedTwiml.parameters);
    await waitUntil(async () => {
      const state = await readCallState(worker, callSid);
      return voiceMode === "orchestrated" ? state.sessionActive : state.diagnostics.setupEvents.length > 0;
    }, 5_000, 1);
    setupHandledTimes.push(performance.now() - setupSentAt);
    const setupState = await readCallState(worker, callSid);
    const opened = setupState.diagnostics.socketOpenedAt?.epochMilliseconds;
    const registered = setupState.diagnostics.sessionRegisteredAt?.epochMilliseconds;
    if (voiceMode === "orchestrated" && opened !== undefined && registered !== undefined) {
      setupHandledInObjectClock.push(registered - opened);
    }

    for (let promptIndex = 0; promptIndex < PROMPTS_PER_CALL; promptIndex += 1) {
      const startIndex = connection.received.length;
      const promptSentAt = connection.sendPrompt(`Timing prompt ${promptIndex}`);
      const firstToken = await connection.waitForMessage(isTextToken, 5_000, startIndex);
      const finalToken = await connection.waitForMessage(isFinalTextToken, 5_000, startIndex);
      (promptIndex === 0 ? firstPromptToFirstToken : laterPromptToFirstToken).push(firstToken.receivedAt - promptSentAt);
      promptToFinalToken.push(finalToken.receivedAt - promptSentAt);
      const promptState = await readCallState(worker, callSid);
      const received = promptState.diagnostics.lastPromptReceivedAt?.epochMilliseconds;
      const sent = promptState.diagnostics.firstTokenSentAfterLastPromptAt?.epochMilliseconds;
      if (received !== undefined && sent !== undefined) promptToFirstTokenInObjectClock.push(sent - received);
    }
    await connection.close();
  }

  console.log(`\nMode ${voiceMode}, ${CALLS_PER_MODE} calls, ${PROMPTS_PER_CALL} prompts each, one Miniflare instance`);
  summarize("Incoming-call webhook round trip, new Durable Object each call", incomingCallTimes);
  summarize("WebSocket upgrade request to open socket", upgradeTimes);
  summarize("Setup sent to setup handled, client clock incl. state polling", setupHandledTimes);
  if (setupHandledInObjectClock.length > 0) {
    summarize("Socket open to session registered, Durable Object clock", setupHandledInObjectClock);
  }
  summarize("First prompt sent to first text token received, client clock", firstPromptToFirstToken);
  summarize("Later prompts sent to first text token received, client clock", laterPromptToFirstToken);
  summarize("Prompt sent to final text token received, client clock", promptToFinalToken);
  summarize("Prompt received to first token sent, Durable Object clock", promptToFirstTokenInObjectClock);
  console.log(`Requests that escaped the Worker: ${worker.escapedRequests.length}`);
  await worker.miniflare.dispose();
};

await measureMode("orchestrated", 100);
await measureMode("relay-only", 200);
