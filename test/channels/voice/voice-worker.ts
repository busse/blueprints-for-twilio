// A test Worker for the voice channel in the Workers runtime. The voice
// routes run the real webhook checks (src/channels/voice/webhook.ts) and
// each call runs the real call session (call-session.ts) in a Durable
// Object, with the real Agent Connect SDK and the rule-based model. Firms
// and records are in memory in place of Supabase. POST /webhook runs the
// real SMS handler over the same in-memory firms and records, so a test can
// text first and call afterwards. Every outbound request is caught by the
// interceptor. Test-only routes report what happened. Never deployed.

import "./install-interceptor";
import { createMemoryPort, type MemoryPort } from "../../../src/agent/memory-port";
import { createAgentConnectChannels, type FirmChannelFactory } from "../../../src/channels/sms/agent-connect";
import { handleSmsWebhook, type LogEntry } from "../../../src/channels/sms/handler";
import { createMemoryRecords, type MemoryRecords } from "../../../src/channels/sms/memory-records";
import { selectModels } from "../../../src/channels/sms/model-selection";
import { buildRoutingTable, type FirmRoute } from "../../../src/channels/sms/routing";
import type { CallReceipt } from "../../../src/channels/voice/call-receipt";
import type { LanguageModel, ModelRequest, ModelResponse } from "../../../src/agent/model";
import { CLASSIFIER_INSTRUCTIONS, createModelTopicClassifier } from "../../../src/agent/topic-classifier";
import { createVoiceRuntime } from "../../../src/channels/voice/agent-connect";
import { callReceiptArguments } from "../../../src/channels/voice/call-receipt";
import { createCallSession, DEFAULT_CALL_TIMINGS, type CallSession, type VoiceLogEntry } from "../../../src/channels/voice/call-session";
import { firmProblemFor } from "../../../src/channels/voice/index";
import { isVoiceRoute } from "../../../src/channels/voice/paths";
import { handleVoiceWebhook } from "../../../src/channels/voice/webhook";
import { signingConfigurationFrom } from "../../../src/channels/webhook-signature";
import { NOW, OTHER, OWN, otherFirm, ownFirm } from "../../agent/fixtures";
import { FIRM_A, FIRM_B } from "../../sms/firms";
import { outboundCalls } from "./outbound";

type Bindings = Record<string, unknown> & { CALL_SESSIONS: DurableObjectNamespace };

const worlds: Record<string, MemoryPort> = {};
const records: Record<string, MemoryRecords> = {};
/** One registry for both firms, like the database's unique index on the conversation id. */
const conversationRegistry = new Map<string, string>();
for (const firm of [FIRM_A, FIRM_B]) {
  worlds[firm.slug] = createMemoryPort({ firms: [ownFirm(), otherFirm()], boundFirmId: firm.firmId, clock: () => clock() });
  const policyholderPhones = (firm.slug === FIRM_A.slug ? ownFirm() : otherFirm()).policyholders.map((holder) => holder.phone);
  records[firm.slug] = createMemoryRecords({ firmId: firm.firmId, conversationRegistry, policyholderPhones, clock: () => clock() });
}
const firmNames: Record<string, string> = { [FIRM_A.slug]: OWN.firmName, [FIRM_B.slug]: OTHER.firmName };
const firmIds: Record<string, string> = { [FIRM_A.slug]: FIRM_A.firmId, [FIRM_B.slug]: FIRM_B.firmId };
/** receipt_record's arguments for each call receipt, as production would send them. */
const callReceipts: Record<string, { arguments: Record<string, unknown> }[]> = { [FIRM_A.slug]: [], [FIRM_B.slug]: [] };
const smsLogs: LogEntry[] = [];
const voiceLogs: VoiceLogEntry[] = [];
const openedFirms: string[] = [];
let smsChannels: FirmChannelFactory | null = null;

/**
 * The fixtures' clock, moving forward with real time so token lifetimes
 * mean something. It starts on first use, since the runtime's clock reads 0
 * while the module loads.
 */
let startedAtMs: number | null = null;
/** TEST_START_AT moves the fixtures' clock, for a call on another day. */
let startAt: Date = NOW;
function clock(): Date {
  startedAtMs ??= Date.now();
  return new Date(startAt.getTime() + (Date.now() - startedAtMs));
}
/** TEST_SLOW_FRAGMENT_MS: how long the scripted model takes to answer "next Saturday" on its own. */
let slowFragmentMs = "0";
const configureTest = (bindings: Bindings) => {
  if (typeof bindings["TEST_SLOW_FRAGMENT_MS"] === "string") slowFragmentMs = bindings["TEST_SLOW_FRAGMENT_MS"];
  const configured = typeof bindings["TEST_START_AT"] === "string" ? new Date(bindings["TEST_START_AT"]) : null;
  if (configured && !Number.isNaN(configured.getTime())) startAt = configured;
  classifierGateOn = bindings["TEST_CLASSIFIER_GATE"] === "on";
  if (typeof bindings["TEST_DELTA_MS"] === "string") deltaMs = Number(bindings["TEST_DELTA_MS"]);
  if (typeof bindings["TEST_SLOW_MODEL_MS"] === "string") slowModelMs = Number(bindings["TEST_SLOW_MODEL_MS"]);
  if (typeof bindings["TEST_STALL_MODEL_MS"] === "string") stallModelMs = Number(bindings["TEST_STALL_MODEL_MS"]);
};

/** The policyholder's words in the latest user message of a model request. */
const latestPolicyholderText = (request: ModelRequest): string => {
  for (let index = request.messages.length - 1; index >= 0; index -= 1) {
    const message = request.messages[index];
    if (message?.role === "user") return (/<policyholder_message>\n([\s\S]*?)\n<\/policyholder_message>/.exec(message.text)?.[1] ?? "").toLowerCase();
  }
  return "";
};

/**
 * TEST_MODEL=call-script: a model that answers the way a capable model
 * would on a scripted call, so a whole call runs in the Workers runtime
 * with no provider. It reacts to the request. It never writes a date
 * itself: a proposal passes the caller's own words.
 */
const callScriptModel: LanguageModel = async (request) => {
  const base = { model: "call-script-model", usage: { inputTokens: 50, outputTokens: 10 }, latencyMs: 1 };
  if (request.systemPrompt === CLASSIFIER_INSTRUCTIONS) return { ...base, output: { kind: "text", text: "no" } };
  const last = request.messages.at(-1);
  const tool = (name: string, args: Record<string, unknown>): ModelResponse => ({
    ...base,
    output: { kind: "tool_calls", text: "", toolCalls: [{ id: `script_${name}`, name, arguments: args }] },
  });
  if (last?.role === "tool_results") return { ...base, output: { kind: "text", text: "Which of those works for you?" } };
  const said = latestPolicyholderText(request);
  if (/confirm/.test(said)) return tool("confirm_appointment", {});
  if (/options|open times/.test(said)) return tool("list_open_slots", {});
  if (/next saturday/.test(said) && /after \d/.test(said)) {
    return tool("file_proposal", {
      change: "move",
      requested_day: "next Saturday",
      requested_weekday: "Saturday",
      requested_time: "after 4pm",
      request_summary: "Asked to move the inspection to next Saturday after 4pm.",
    });
  }
  if (/next saturday/.test(said)) {
    // A slow answer, so a test can speak again while this turn runs.
    await new Promise((resolve) => setTimeout(resolve, Number(slowFragmentMs)));
    return { ...base, output: { kind: "text", text: "What time on Saturday?" } };
  }
  if (/saturday/.test(said)) return { ...base, output: { kind: "text", text: "Which Saturday, and what time?" } };
  if (/move/.test(said)) return { ...base, output: { kind: "text", text: "What day and time would you like?" } };
  return { ...base, output: { kind: "text", text: "Would you like to confirm your inspection or move it?" } };
};

/** What the main model was shown on each call, as role and text, for the streaming test's history check. */
const modelRequests: { role: string; text: string }[][] = [];
/** TEST_CLASSIFIER_GATE=on holds the classifier's answers until POST /test/release-classifier. After that it answers at once. */
let classifierGateOn = false;
let releaseClassifier: (() => void) | null = null;
const classifierReleased: Promise<void> = new Promise((resolve) => {
  releaseClassifier = resolve;
});
const classifierEvents: string[] = [];
/** Milliseconds between the streamed model's text deltas, and how long its slow and stalled answers take. */
let deltaMs = 10;
let slowModelMs = 600;
let stallModelMs = 1_500;

const pauseFor = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds));

/**
 * TEST_MODEL=stream-script: a model that streams its text a word at a time,
 * the way a provider's stream does, with a topic classifier that can be held.
 * It answers by keyword:
 * - "question" streams a clarifying question, then a sentence that claims an
 *   action, which a reply screen stops
 * - "monday or tuesday" streams three sentences slowly, so the caller can
 *   interrupt after the first
 * - "slowly" answers after slowModelMs, and "stall" after stallModelMs
 */
const streamScriptModel: LanguageModel = async (request) => {
  const base = { model: "stream-script-model", usage: { inputTokens: 40, outputTokens: 12 }, latencyMs: 1 };
  if (request.systemPrompt === CLASSIFIER_INSTRUCTIONS) {
    classifierEvents.push("asked");
    if (classifierGateOn) await classifierReleased;
    classifierEvents.push("answered");
    return { ...base, output: { kind: "text", text: "no" } };
  }
  modelRequests.push(request.messages.map((message) => ({ role: message.role, text: "text" in message ? message.text : "" })));
  const said = latestPolicyholderText(request);
  const stream = async (reply: string) => {
    for (const piece of reply.match(/\S+\s*/g) ?? []) {
      await pauseFor(deltaMs);
      request.stream?.onTextDelta?.(piece);
    }
    return { ...base, output: { kind: "text" as const, text: reply } };
  };
  if (/question/.test(said)) return stream("Which day works best for you? Your supervisor approved the Saturday visit. Anything else?");
  if (/monday or tuesday/.test(said)) return stream("Corin can come on Monday or Tuesday. Mornings are open on both days. Which day works best for you?");
  if (/slowly/.test(said)) {
    await pauseFor(slowModelMs);
    return stream("Which day works best for you?");
  }
  if (/stall/.test(said)) {
    await pauseFor(stallModelMs);
    return stream("Which day works best for you?");
  }
  return stream("Would you like to confirm your inspection or move it?");
};

const modelsFor = (bindings: Bindings) => {
  const chosen = text(bindings, "TEST_MODEL");
  if (chosen === "call-script") return { model: callScriptModel };
  // The same model answers the classifier, as a provider model does.
  if (chosen === "stream-script") return { model: streamScriptModel, topicClassifier: createModelTopicClassifier({ model: streamScriptModel }) };
  return selectModels(bindings);
};

const text = (bindings: Bindings, key: string): string => (typeof bindings[key] === "string" ? (bindings[key] as string) : "");
const number = (bindings: Bindings, key: string, fallback: number): number => {
  const value = Number(text(bindings, key));
  return Number.isFinite(value) && value > 0 ? value : fallback;
};

const openFirm = async (route: FirmRoute) => {
  openedFirms.push(route.slug);
  const world = worlds[route.slug];
  const firmRecords = records[route.slug];
  const firmId = firmIds[route.slug];
  const firmName = firmNames[route.slug];
  if (!world || !firmRecords || !firmId || !firmName) throw new Error("no such test firm");
  return {
    firmId,
    firmName,
    port: world.port,
    records: firmRecords.records,
    recordCallReceipt: async (receipt: CallReceipt, voiceSeconds: number) => {
      // The SMS records only take a turn's outcomes. The call's own outcome is in its arguments below.
      const recorded = await firmRecords.records.recordReceipt({ ...receipt, receiptOutcome: receipt.receiptOutcome === "abandoned" ? "no_action" : receipt.receiptOutcome });
      if (recorded === "recorded") callReceipts[route.slug]!.push({ arguments: callReceiptArguments(receipt, voiceSeconds) });
      return recorded;
    },
  };
};

/** One call. The runtime needs a class for a Durable Object. */
export class TestCallSessionObject {
  private readonly session: CallSession;
  private readonly state: DurableObjectState;

  constructor(state: DurableObjectState, bindings: Bindings) {
    configureTest(bindings);
    this.state = state;
    this.session = createCallSession({
      // The object's real storage, so a test can restart the object and read the call back.
      storage: {
        get: (key) => state.storage.get(key),
        put: (key, value) => state.storage.put(key, value),
        setAlarm: (delayMs) => state.storage.setAlarm(Date.now() + delayMs),
        deleteAlarm: () => state.storage.deleteAlarm(),
      },
      accountSid: text(bindings, "TWILIO_ACCOUNT_SID"),
      routingTable: buildRoutingTable(bindings),
      openFirm,
      createRuntime: (route, publicHost) =>
        createVoiceRuntime(route, publicHost, {
          accountSid: text(bindings, "TWILIO_ACCOUNT_SID"),
          authToken: text(bindings, "TWILIO_AUTH_TOKEN"),
          apiKey: text(bindings, "TWILIO_API_KEY"),
          apiSecret: text(bindings, "TWILIO_API_SECRET"),
          analyticsDisabled: text(bindings, "TAC_ANALYTICS_DISABLED"),
        }),
      models: () => modelsFor(bindings),
      clock,
      log: (entry) => voiceLogs.push(entry),
      debugTurns: text(bindings, "VOICE_DEBUG_TURNS") === "true",
      timings: {
        maxCallMs: number(bindings, "TEST_MAX_CALL_MS", DEFAULT_CALL_TIMINGS.maxCallMs),
        silenceMs: number(bindings, "TEST_SILENCE_MS", DEFAULT_CALL_TIMINGS.silenceMs),
        socketTokenLifetimeMs: number(bindings, "TEST_SOCKET_TOKEN_MS", DEFAULT_CALL_TIMINGS.socketTokenLifetimeMs),
        tokenPacingMs: number(bindings, "TEST_TOKEN_PACING_MS", 1),
        closeGraceMs: number(bindings, "TEST_CLOSE_GRACE_MS", DEFAULT_CALL_TIMINGS.closeGraceMs),
        // Short by default so the other tests stay quick. The scripted call sets it.
        settleMs: number(bindings, "TEST_SETTLE_MS", 20),
        firstSentenceBudgetMs: number(bindings, "TEST_FIRST_SENTENCE_MS", DEFAULT_CALL_TIMINGS.firstSentenceBudgetMs),
        turnHardLimitMs: number(bindings, "TEST_TURN_HARD_LIMIT_MS", DEFAULT_CALL_TIMINGS.turnHardLimitMs),
        // These tests speak as soon as the socket opens, standing in for a
        // caller who heard the whole greeting, so the greeting counts as
        // finished. call-session.test.ts and the stack test check the rule.
        greetingMsPerCharacter: number(bindings, "TEST_GREETING_MS_PER_CHARACTER", 0),
        // The silence check counts from when the words were sent, so a
        // short TEST_SILENCE_MS stays short. call-session.test.ts checks
        // that it waits for the words to finish playing.
        playbackMsPerCharacter: number(bindings, "TEST_PLAYBACK_MS_PER_CHARACTER", 0),
      },
    });
  }

  async fetch(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    const instance = this.session.snapshot().instanceId;
    if (path === "/test/restart") {
      // Resets the object the way an eviction or a deploy does: its memory
      // and its socket are gone, and its storage stays.
      this.state.abort("test restart");
    }
    if (path === "/test/snapshot") {
      // Reads a stored call back before answering, as any request would.
      await this.session.fetch(new Request("https://call-session/test/load"));
      if (new URL(request.url).searchParams.has("settled")) await this.session.settled();
      return new Response(JSON.stringify(this.session.snapshot()), { headers: { "content-type": "application/json", "x-call-session-instance": instance } });
    }
    const response = await this.session.fetch(request);
    if (response.webSocket) return new Response(null, { status: 101, webSocket: response.webSocket, headers: { "x-call-session-instance": instance } });
    const headers = new Headers(response.headers);
    headers.set("x-call-session-instance", instance);
    return new Response(response.body, { status: response.status, headers });
  }

  alarm(): Promise<void> {
    return this.session.alarm();
  }
}

const json = (body: unknown): Response => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });

export default {
  fetch: async (request: Request, bindings: Bindings, executionContext: ExecutionContext): Promise<Response> => {
    configureTest(bindings);
    const url = new URL(request.url);
    const path = url.pathname;
    if (isVoiceRoute(path)) {
      return handleVoiceWebhook(request, {
        signing: signingConfigurationFrom(bindings),
        accountSid: text(bindings, "TWILIO_ACCOUNT_SID"),
        routingTable: buildRoutingTable(bindings),
        firmProblem: firmProblemFor(bindings),
        callObject: (callSid) => {
          const stub = bindings.CALL_SESSIONS.get(bindings.CALL_SESSIONS.idFromName(callSid));
          return { fetch: (forwarded) => stub.fetch(forwarded) };
        },
        log: (entry) => voiceLogs.push(entry),
      });
    }
    if (path === "/webhook") {
      smsChannels ??= createAgentConnectChannels({
        accountSid: text(bindings, "TWILIO_ACCOUNT_SID"),
        authToken: text(bindings, "TWILIO_AUTH_TOKEN"),
        apiKey: text(bindings, "TWILIO_API_KEY"),
        apiSecret: text(bindings, "TWILIO_API_SECRET"),
        analyticsDisabled: text(bindings, "TAC_ANALYTICS_DISABLED"),
      });
      return handleSmsWebhook(
        request,
        {
          signing: signingConfigurationFrom(bindings),
          routingTable: buildRoutingTable(bindings),
          openFirm: async (route) => {
            const { firmId, port, records: firmRecords } = await openFirm(route);
            return { firmId, port, records: firmRecords };
          },
          channelFor: smsChannels,
          models: () => selectModels(bindings),
          clock,
          log: (entry) => smsLogs.push(entry),
        },
        (work) => executionContext.waitUntil(work),
      );
    }
    const callMatch = /^\/test\/calls\/(CA[0-9a-f]{32})$/.exec(path);
    if (callMatch?.[1]) {
      const stub = bindings.CALL_SESSIONS.get(bindings.CALL_SESSIONS.idFromName(callMatch[1]));
      return stub.fetch(`https://call-session/test/snapshot${url.search}`);
    }
    const restartMatch = /^\/test\/calls\/(CA[0-9a-f]{32})\/restart$/.exec(path);
    if (restartMatch?.[1]) {
      const stub = bindings.CALL_SESSIONS.get(bindings.CALL_SESSIONS.idFromName(restartMatch[1]));
      try {
        await stub.fetch("https://call-session/test/restart");
      } catch {
        // The reset throws back to the caller, as an eviction would.
      }
      return json({ restarted: true });
    }
    if (path === "/test/release-classifier") {
      releaseClassifier?.();
      return json({ released: true });
    }
    if (path === "/test/observations") {
      return json({
        modelRequests,
        classifierEvents,
        outboundCalls: outboundCalls(),
        smsLogs,
        voiceLogs,
        openedFirms,
        firms: Object.fromEntries(
          Object.entries(worlds).map(([slug, world]) => [
            slug,
            {
              calls: world.calls.length,
              writes: world.writes.map((write) => ({
                operation: write.operation,
                appointmentId: write.appointmentId,
                ...("startsAt" in write ? { startsAt: write.startsAt } : {}),
                ...("proposal" in write ? { requestedStartsAt: write.proposal.requestedStartsAt, rules: write.proposal.rules } : {}),
              })),
              handoffs: world.handoffs.map((handoff) => ({ reason: handoff.reason, topic: handoff.topic, channel: handoff.channel })),
              foreignAccessAttempts: world.foreignAccessAttempts,
              receipts: records[slug]!.receipts,
              callReceipts: callReceipts[slug] ?? [],
              states: [...records[slug]!.states.entries()].map(([, state]) => state),
              conversations: records[slug]!.conversations.map(({ conversationId, channel, callSid, lastSeenCount }) => ({ conversationId, channel, callSid, lastSeenCount })),
              unmatchedHandoffs: records[slug]!.unmatchedHandoffs.map(({ channel, summary }) => ({ channel, summary })),
            },
          ]),
        ),
      });
    }
    return new Response("not found", { status: 404 });
  },
};
