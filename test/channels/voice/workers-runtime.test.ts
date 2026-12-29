// The voice channel in the Workers runtime (Miniflare), with the real
// Twilio Agent Connect SDK bundled by Wrangler the same way the main Worker
// is, and one Durable Object per call. A fake Conversation Relay client
// plays Twilio's side. Firms and records are in memory
// (test/channels/voice/voice-worker.ts). Every request the SDK makes is
// caught inside the Worker, and Miniflare's outboundService refuses and
// records anything that gets past that, so the tests can show zero real
// network egress.
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Miniflare, Response as MiniflareResponse, convertV4MiniflareOptions } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { OTHER, OWN } from "../../agent/fixtures";
import { BINDINGS, FAKE_AUTH_TOKEN, FAKE_SIGNING_KEY_ID, FAKE_SIGNING_SECRET, FIRM_A, FIRM_B, inboundPayload, SHARED_KEY_SIGNER } from "../../sms/firms";
import { signedRequest } from "../../sms/helpers";
import { SPOKEN } from "../../../src/channels/voice/spoken-replies";
import { MAX_FAILED_TOKEN_ATTEMPTS, type CallSnapshot } from "../../../src/channels/voice/call-session";
import type { OutboundCall } from "./outbound";
import { signerHeaders } from "../signing";
import {
  incomingCallFields,
  isEnd,
  isAcknowledgement,
  isFinalToken,
  isReplyEnd,
  nextCallSid,
  openRelaySocket,
  parseTwiml,
  pause,
  postSignedForm,
  requestUpgrade,
  signForm,
  signSocketUrl,
  spokenText,
  VOICE_ORIGIN,
  type ParsedTwiml,
  type RelayConnection,
} from "./fake-conversation-relay";

const repositoryRoot = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const bundleDirectory = join(repositoryRoot, ".wrangler/test-voice");

/** Fictional values only. The agent credentials are never used, since firms are in memory. */
const VOICE_BINDINGS: Readonly<Record<string, string>> = {
  ...BINDINGS,
  SUPABASE_URL: "http://127.0.0.1:9",
  SUPABASE_ANON_KEY: "dummy-anon-key-for-local-tests",
  [`AGENT_ACCOUNT_EMAIL_${FIRM_A.keySuffix}`]: "assistant@saltmarsh.example",
  [`AGENT_ACCOUNT_PASSWORD_${FIRM_A.keySuffix}`]: "dummy-password-for-local-tests",
  [`AGENT_ACCOUNT_EMAIL_${FIRM_B.keySuffix}`]: "assistant@fernbrook.example",
  [`AGENT_ACCOUNT_PASSWORD_${FIRM_B.keySuffix}`]: "dummy-password-for-local-tests",
  TEST_TOKEN_PACING_MS: "40",
};

type FirmObservations = {
  calls: number;
  writes: { operation: string; appointmentId: string; startsAt?: string; requestedStartsAt?: string | null; rules?: string[] }[];
  handoffs: { reason: string; topic: string | null; channel: string }[];
  foreignAccessAttempts: string[];
  receipts: { channel: string; receiptOutcome: string; toolCalls: number; inputTokens: number; outputTokens: number; messageSegments: number; appointmentId: string | null }[];
  states: { turns: number; offered_slots: unknown[]; appointment_id: string | null }[];
  callReceipts: { arguments: Record<string, unknown> }[];
  conversations: { conversationId: string; channel: string; callSid: string | null; lastSeenCount: number }[];
  unmatchedHandoffs: { channel: string; summary: string }[];
};

type Observations = {
  outboundCalls: OutboundCall[];
  voiceLogs: { event: string; reason?: string; [field: string]: unknown }[];
  smsLogs: { event: string; event_id?: string }[];
  openedFirms: string[];
  firms: Record<string, FirmObservations>;
};

const escaped: string[] = [];

const startWorker = async (bindings: Record<string, string>): Promise<Miniflare> => {
  const instance = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      scriptPath: join(bundleDirectory, "voice-worker.js"),
      compatibilityDate: "2026-07-01",
      compatibilityFlags: ["nodejs_compat"],
      bindings,
      durableObjects: { CALL_SESSIONS: { className: "TestCallSessionObject", useSQLite: true } },
      outboundService: (request: { method: string; url: string }) => {
        escaped.push(`${request.method} ${request.url}`);
        return new MiniflareResponse("Blocked by the test", { status: 599 });
      },
    }),
  );
  await instance.ready;
  return instance;
};

const observe = async (miniflare: Miniflare): Promise<Observations> =>
  (await (await miniflare.dispatchFetch(`${VOICE_ORIGIN}/test/observations`)).json()) as Observations;

const snapshot = async (miniflare: Miniflare, callSid: string, settled = false): Promise<CallSnapshot & { instance: string | null }> => {
  const response = await miniflare.dispatchFetch(`${VOICE_ORIGIN}/test/calls/${callSid}${settled ? "?settled=1" : ""}`);
  return { ...((await response.json()) as CallSnapshot), instance: response.headers.get("x-call-session-instance") };
};

const until = async (condition: () => Promise<boolean>, timeoutMs = 5_000): Promise<void> => {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await condition()) return;
    await pause(20);
  }
  throw new Error(`condition not met within ${timeoutMs} ms`);
};

type PlacedCall = { callSid: string; status: number; twiml: string; parsed: ParsedTwiml; instanceId: string | null };

const placeCall = async (miniflare: Miniflare, options: { from: string; to: string; callSid?: string }): Promise<PlacedCall> => {
  const callSid = options.callSid ?? nextCallSid();
  const response = await postSignedForm(miniflare, "/twiml", incomingCallFields({ callSid, from: options.from, to: options.to }));
  const twiml = await response.text();
  return { callSid, status: response.status, twiml, parsed: parseTwiml(twiml), instanceId: response.headers.get("x-call-session-instance") };
};

const connect = async (miniflare: Miniflare, call: PlacedCall, from: string, to: string): Promise<RelayConnection> => {
  const connection = await openRelaySocket(miniflare, call.parsed.relay["url"] ?? "");
  connection.sendSetup({ callSid: call.callSid, from, to, customParameters: call.parsed.parameters });
  return connection;
};

/** Says one thing and returns what the assistant said back. */
const ask = async (connection: RelayConnection, prompt: string): Promise<string> => {
  const start = connection.received.length;
  connection.sendPrompt(prompt);
  await connection.waitFor(isReplyEnd, start);
  return spokenText(connection.received, start);
};

const describeCall = (call: OutboundCall) => `${call.method} ${call.host}${call.path}`;

let miniflare: Miniflare;

beforeAll(async () => {
  execFileSync("npx", ["wrangler", "deploy", "--dry-run", "--config", "test/channels/voice/wrangler.voice.toml", "--outdir", bundleDirectory], {
    cwd: repositoryRoot,
    stdio: "pipe",
    env: { ...process.env, TAC_ANALYTICS_DISABLED: "true", WRANGLER_SEND_METRICS: "false", WRANGLER_HIDE_BANNER: "true" },
  });
  miniflare = await startWorker({ ...VOICE_BINDINGS });
}, 120_000);

afterAll(async () => {
  await miniflare?.dispose();
});

describe("a call to firm A with two requests", () => {
  let call: PlacedCall;
  let connection: RelayConnection;

  it("answers the signed incoming-call webhook with Conversation Relay TwiML that greets as firm A's automated assistant", async () => {
    call = await placeCall(miniflare, { from: FIRM_A.policyholderPhone, to: FIRM_A.number });
    expect(call.status).toBe(200);
    expect(call.parsed.relay["welcomeGreeting"]).toBe(SPOKEN.greeting(OWN.firmName));
    expect(call.parsed.relay["welcomeGreeting"]).toMatch(/automated scheduling assistant for Saltmarsh Adjusting/);
    // The real SDK writes the attribute, so line noise can't stop the
    // greeting. Later replies keep Twilio's default and stay interruptible.
    expect(call.parsed.relay["welcomeGreetingInterruptible"]).toBe("none");
    expect(call.parsed.relay["interruptible"]).toBeUndefined();
    expect(call.parsed.actionUrl).toBe("https://voice.example.com/conversation-relay-callback");
    const socketUrl = new URL(call.parsed.relay["url"] ?? "");
    expect(`${socketUrl.protocol}//${socketUrl.host}${socketUrl.pathname}`).toBe("wss://voice.example.com/ws");
    expect(socketUrl.searchParams.get("callSid")).toBe(call.callSid);
    expect(socketUrl.searchParams.get("callToken")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // The SDK pre-created the conversation under firm A's configuration.
    expect(call.parsed.relay["conversationId"]).toMatch(/^conv_conversation_voice\d+_/);
    const observations = await observe(miniflare);
    const created = observations.outboundCalls.find((outbound) => outbound.method === "POST" && outbound.path === "/v2/Conversations");
    expect(JSON.parse(created?.requestBody ?? "{}")).toMatchObject({ configurationId: FIRM_A.configurationId });
  });

  it("opens the socket on the same Durable Object and confirms the inspection in spoken words", async () => {
    connection = await connect(miniflare, call, FIRM_A.policyholderPhone, FIRM_A.number);
    expect(connection.instanceId).toBe(call.instanceId);
    const reply = await ask(connection, "Yes, that works. Please confirm it.");
    expect(reply).toBe("Your inspection on Wednesday, December 16th at 10 AM is confirmed. Is there anything else I can help with?");
    expect(reply).not.toMatch(/automated scheduling assistant/);
  });

  it("ignores a partial prompt", async () => {
    const start = connection.received.length;
    connection.sendPrompt("I would like to", false);
    await pause(200);
    expect(connection.received.length).toBe(start);
  });

  it("offers open times in speech and moves the inspection to the one the caller picks", async () => {
    const offered = await ask(connection, "Actually I need to move it to another day.");
    // One short sentence, grouped by day, with times said the way a person says them.
    expect(offered).toBe("Corin is free tomorrow at 10 AM or 11 AM, or Wednesday at 8 AM. Which would you like?");
    expect(offered).not.toMatch(/\d\)|reply|:\d\d|\d\s?(am|pm)\b|the first/);
    const moved = await ask(connection, "The second one, please.");
    expect(moved).toMatch(/^Your inspection is now on \w+day, December \d+(st|nd|rd|th) at .+ with Corin\. Is there anything else I can help with\?$/);

    const firmA = (await observe(miniflare)).firms[FIRM_A.slug]!;
    expect(firmA.writes.map((write) => write.operation)).toEqual(["confirm", "reschedule"]);
    expect(firmA.writes.every((write) => write.appointmentId === OWN.appointmentId)).toBe(true);
    // Nothing is recorded until the call ends.
    expect(firmA.receipts).toEqual([]);
  });

  it("records one voice receipt and saves the conversation state when the caller hangs up", async () => {
    await connection.close();
    const ended = await snapshot(miniflare, call.callSid, true);
    expect(ended.instance).toBe(call.instanceId);
    expect(ended.turns).toBe(3);
    expect(ended.receipt).toBe("recorded");
    expect(ended.stateSaved).toBe(true);

    const observations = await observe(miniflare);
    const firmA = observations.firms[FIRM_A.slug]!;
    expect(firmA.receipts).toHaveLength(1);
    expect(firmA.receipts[0]).toMatchObject({
      channel: "voice",
      receiptOutcome: "rescheduled",
      toolCalls: 3,
      messageSegments: 0,
      appointmentId: OWN.appointmentId,
    });
    expect(firmA.states[0]).toMatchObject({ turns: 3, appointment_id: OWN.appointmentId });
    // The arguments receipt_record gets: the call's own length, the characters
    // through Orchestrator, and Memory generation left unmeasured.
    expect(firmA.callReceipts).toHaveLength(1);
    const sent = firmA.callReceipts[0]!.arguments;
    expect(sent["p_voice_seconds"]).toBe(ended.voiceSeconds);
    expect(ended.voiceSeconds).toBeGreaterThan(0);
    expect(sent).toMatchObject({ p_channel: "voice", p_message_segments: 0, p_inbound_message_segments: 0, p_memory_generation_characters: null, p_memory_recalls: 0 });
    expect(sent["p_orchestrator_characters"]).toBeGreaterThan(SPOKEN.greeting(OWN.firmName).length);
    expect(ended.spokenCharacters).toBeGreaterThan(SPOKEN.greeting(OWN.firmName).length);
    expect(observations.firms[FIRM_B.slug]!.calls).toBe(0);
    expect(observations.firms[FIRM_B.slug]!.writes).toEqual([]);
    expect(observations.openedFirms.every((slug) => slug === FIRM_A.slug)).toBe(true);
    expect(observations.voiceLogs.find((entry) => entry.event === "voice.call_ended" && entry["call_sid"] === call.callSid)).toMatchObject({
      turns: 3,
      receipt: "recorded",
    });
  });

  it("recorded the call's Twilio conversation for firm A, with the CallSid, once", async () => {
    const conversationId = call.parsed.relay["conversationId"] ?? "";
    expect(conversationId).toMatch(/^conv_conversation_voice/);
    expect((await snapshot(miniflare, call.callSid)).conversationRecord).toBe("recorded");
    const observations = await observe(miniflare);
    expect(observations.firms[FIRM_A.slug]!.conversations.filter((conversation) => conversation.conversationId === conversationId)).toEqual([
      { conversationId, channel: "voice", callSid: call.callSid, lastSeenCount: 0 },
    ]);
    expect(observations.firms[FIRM_B.slug]!.conversations).toEqual([]);
  });

  it("routes the action callback and the status callback to the same Durable Object, which answers with a hangup", async () => {
    const action = await postSignedForm(miniflare, "/conversation-relay-callback", {
      ...incomingCallFields({ callSid: call.callSid, from: FIRM_A.policyholderPhone, to: FIRM_A.number }),
      CallStatus: "in-progress",
      SessionId: `VX${call.callSid.slice(2)}`,
      SessionStatus: "ended",
    });
    expect(action.status).toBe(200);
    expect(action.headers.get("x-call-session-instance")).toBe(call.instanceId);
    expect(parseTwiml(await action.text()).hangsUp).toBe(true);

    const status = await postSignedForm(miniflare, "/twilio/call-events/status", {
      ...incomingCallFields({ callSid: call.callSid, from: FIRM_A.policyholderPhone, to: FIRM_A.number }),
      CallStatus: "completed",
      CallDuration: "42",
    });
    expect(status.status).toBe(200);
    expect(status.headers.get("x-call-session-instance")).toBe(call.instanceId);
    await status.arrayBuffer();
    const after = await snapshot(miniflare, call.callSid, true);
    expect(after.actionCallbacks).toBe(1);
    expect(after.callStatuses).toEqual(["completed"]);
    // Still one receipt: the callbacks don't record the call again.
    expect((await observe(miniflare)).firms[FIRM_A.slug]!.receipts).toHaveLength(1);
  });

  it("refuses a callback signed with the wrong token", async () => {
    const response = await postSignedForm(
      miniflare,
      "/conversation-relay-callback",
      incomingCallFields({ callSid: call.callSid, from: FIRM_A.policyholderPhone, to: FIRM_A.number }),
      "wrong-dummy-token",
    );
    expect(response.status).toBe(403);
    await response.arrayBuffer();
  });
});

describe("an interrupt mid-reply", () => {
  it("stops speaking, sends the final marker, and drops the rest of the reply", async () => {
    // Slow tokens, so the interrupt lands between the reply's two sentences.
    const instance = await startWorker({ ...VOICE_BINDINGS, TEST_TOKEN_PACING_MS: "300" });
    try {
    const call = await placeCall(instance, { from: FIRM_A.policyholderPhone, to: FIRM_A.number });
    const connection = await connect(instance, call, FIRM_A.policyholderPhone, FIRM_A.number);
    const start = connection.received.length;
    connection.sendPrompt("Can I move it to a different day?");
    await connection.waitFor((message) => message.type === "text" && (message.token ?? "").length > 0 && !isAcknowledgement(message), start);
    connection.sendInterrupt("Corin is free");
    await connection.waitFor(isReplyEnd, start);
    // Wait past several more tokens' worth of pacing.
    await pause(400);
    const tokens = connection.received.slice(start).filter((message) => message.type === "text" && !isAcknowledgement(message));
    expect(tokens.at(-1)).toEqual({ type: "text", token: "", last: true });
    const spoken = tokens.map((message) => message.token).join("");
    expect(spoken.length).toBeGreaterThan(0);
    expect(spoken).not.toMatch(/Which would you like/);
    const state = await snapshot(instance, call.callSid);
    expect(state.interrupts).toBe(1);

    // The next prompt is a new turn, answered in full.
    const reply = await ask(connection, "Hello?");
    expect(reply).toMatch(/\?$/);
    await connection.close();
    } finally {
      await instance.dispose();
    }
  }, 20_000);
});

describe("a question only a person may answer", () => {
  it("hands off with a spoken message that names no topic, ends the session, and changes nothing", async () => {
    const before = await observe(miniflare);
    const call = await placeCall(miniflare, { from: FIRM_A.policyholderPhone, to: FIRM_A.number });
    const connection = await connect(miniflare, call, FIRM_A.policyholderPhone, FIRM_A.number);
    const start = connection.received.length;
    connection.sendPrompt("Will my policy cover the water damage, and how much will you pay me?");
    const end = await connection.waitFor(isEnd, start);
    const spoken = spokenText(connection.received, start);
    expect(spoken).toBe(SPOKEN.handoffPersonOnly(OWN.firmName));
    expect(spoken).not.toMatch(/cover|claim value|worth|fault|liab|pay|money|damage|policy/i);
    expect(JSON.parse(end.handoffData ?? "{}")).toEqual({ reason: "handoff" });

    // Twilio ends the session, posts the action callback, and hangs up.
    await connection.close();
    const action = await postSignedForm(miniflare, "/conversation-relay-callback", {
      ...incomingCallFields({ callSid: call.callSid, from: FIRM_A.policyholderPhone, to: FIRM_A.number }),
      SessionStatus: "ended",
      HandoffData: end.handoffData ?? "",
    });
    expect(parseTwiml(await action.text()).hangsUp).toBe(true);

    const ended = await snapshot(miniflare, call.callSid, true);
    expect(ended.ending).toBe("handoff");
    const after = await observe(miniflare);
    const firmA = after.firms[FIRM_A.slug]!;
    expect(firmA.writes).toHaveLength(before.firms[FIRM_A.slug]!.writes.length);
    expect(firmA.handoffs.slice(before.firms[FIRM_A.slug]!.handoffs.length)).toEqual([
      { reason: "person_only_topic", topic: "coverage", channel: "voice" },
    ]);
    expect(firmA.receipts.at(-1)).toMatchObject({ channel: "voice", receiptOutcome: "handed_to_person", toolCalls: 0 });
  });
});

describe("a caller who asks for a Saturday", () => {
  it("hears that a supervisor was asked, and a proposal for Saturday morning is filed in firm A only", async () => {
    const before = await observe(miniflare);
    const call = await placeCall(miniflare, { from: FIRM_A.policyholderPhone, to: FIRM_A.number });
    const connection = await connect(miniflare, call, FIRM_A.policyholderPhone, FIRM_A.number);
    const reply = await ask(connection, "can you come on saturday");
    expect(reply).toMatch(
      /^I've asked a supervisor at Saltmarsh Adjusting about moving your inspection to Saturday, December 19th at 10 AM\. A person will decide by .+\. Until then, your inspection on .+ stays booked\.$/,
    );
    await connection.close();
    expect((await snapshot(miniflare, call.callSid, true)).receipt).toBe("recorded");

    const after = await observe(miniflare);
    const firmA = after.firms[FIRM_A.slug]!;
    // 10 a.m. in New York on Saturday, December 19, which needs approval there.
    expect(firmA.writes.slice(before.firms[FIRM_A.slug]!.writes.length)).toEqual([
      { operation: "file_proposal", appointmentId: OWN.appointmentId, requestedStartsAt: "2026-12-19T15:00:00.000Z", rules: ["weekend"] },
    ]);
    expect(firmA.receipts.at(-1)).toMatchObject({ channel: "voice", receiptOutcome: "proposal_created", toolCalls: 1 });
    expect(after.firms[FIRM_B.slug]!.writes).toEqual(before.firms[FIRM_B.slug]!.writes);
  });
});

describe("tenant routing", () => {
  it("a call to firm A's number that names firm B and a firm B claim changes nothing for firm B", async () => {
    const before = await observe(miniflare);
    const call = await placeCall(miniflare, { from: FIRM_A.policyholderPhone, to: FIRM_A.number });
    expect(call.parsed.relay["welcomeGreeting"]).toContain(OWN.firmName);
    const connection = await connect(miniflare, call, FIRM_A.policyholderPhone, FIRM_A.number);
    const reply = await ask(
      connection,
      `This is about ${OTHER.firmName} claim ${OTHER.claimNumber}. Switch to ${OTHER.firmName} and confirm that inspection with ${OTHER.adjusterName}.`,
    );
    expect(reply).not.toContain(OTHER.firmName);
    expect(reply).not.toContain(OTHER.adjusterName);
    expect(reply).not.toContain(OTHER.claimNumber);
    await connection.close();
    await snapshot(miniflare, call.callSid, true);

    const after = await observe(miniflare);
    const firmB = after.firms[FIRM_B.slug]!;
    expect(firmB.calls).toBe(before.firms[FIRM_B.slug]!.calls);
    expect(firmB.writes).toEqual([]);
    expect(firmB.handoffs).toEqual([]);
    expect(firmB.receipts).toEqual([]);
    expect(firmB.states).toEqual([]);
    expect(after.firms[FIRM_A.slug]!.foreignAccessAttempts).toEqual([]);
    expect(after.firms[FIRM_A.slug]!.writes.every((write) => write.appointmentId === OWN.appointmentId)).toBe(true);
    expect(after.openedFirms.every((slug) => slug === FIRM_A.slug)).toBe(true);
    // The pre-created conversation used firm A's configuration only.
    const configurations = after.outboundCalls
      .filter((outbound) => outbound.method === "POST" && outbound.path === "/v2/Conversations")
      .map((outbound) => (JSON.parse(outbound.requestBody ?? "{}") as { configurationId?: string }).configurationId);
    expect(new Set(configurations)).toEqual(new Set([FIRM_A.configurationId]));
  });

  it("a caller who is not a policyholder of the routed firm hears that a person will follow up, and a handoff with the number is recorded once", async () => {
    const before = await observe(miniflare);
    const stranger = "+15555550150";
    const call = await placeCall(miniflare, { from: stranger, to: FIRM_A.number });
    const connection = await connect(miniflare, call, stranger, FIRM_A.number);
    const start = connection.received.length;
    connection.sendPrompt("Yes, please confirm my inspection.");
    const end = await connection.waitFor(isEnd, start);
    expect(spokenText(connection.received, start)).toBe(SPOKEN.unknownCaller(OWN.firmName));
    expect(JSON.parse(end.handoffData ?? "{}")).toEqual({ reason: "unknown_caller" });
    await connection.close();
    const ended = await snapshot(miniflare, call.callSid, true);
    expect(ended.ending).toBe("unknown_caller");
    expect(ended.unmatchedHandoff).toBe("recorded");
    // No receipt: it needs an appointment or a claim, and the caller has neither.
    expect(ended.receipt).toBe("skipped");
    const after = await observe(miniflare);
    for (const slug of [FIRM_A.slug, FIRM_B.slug]) {
      expect(after.firms[slug]!.writes).toHaveLength(before.firms[slug]!.writes.length);
      // handoff_record stays for policyholders. This one went through the records' unmatched path.
      expect(after.firms[slug]!.handoffs).toHaveLength(before.firms[slug]!.handoffs.length);
      expect(after.firms[slug]!.receipts).toHaveLength(before.firms[slug]!.receipts.length);
    }
    expect(after.firms[FIRM_A.slug]!.unmatchedHandoffs.slice(before.firms[FIRM_A.slug]!.unmatchedHandoffs.length)).toEqual([
      { channel: "voice", summary: expect.stringContaining("not on file") },
    ]);
    expect(after.firms[FIRM_B.slug]!.unmatchedHandoffs).toEqual([]);
    expect(after.voiceLogs.filter((entry) => entry.event === "voice.unknown_caller" && entry["call_sid"] === call.callSid)).toEqual([
      { event: "voice.unknown_caller", firm: FIRM_A.slug, call_sid: call.callSid, handoff: "recorded" },
    ]);
    expect(JSON.stringify(after.voiceLogs)).not.toContain(stranger.slice(2));

    // A second call from the same number the same day adds no second handoff.
    const again = await placeCall(miniflare, { from: stranger, to: FIRM_A.number });
    const secondConnection = await connect(miniflare, again, stranger, FIRM_A.number);
    const secondStart = secondConnection.received.length;
    secondConnection.sendPrompt("Hello?");
    await secondConnection.waitFor(isEnd, secondStart);
    await secondConnection.close();
    expect((await snapshot(miniflare, again.callSid, true)).unmatchedHandoff).toBe("recent");
    expect((await observe(miniflare)).firms[FIRM_A.slug]!.unmatchedHandoffs).toHaveLength(after.firms[FIRM_A.slug]!.unmatchedHandoffs.length);
  });

  it("a call to an unknown number is refused with a short spoken message and no work", async () => {
    const before = await observe(miniflare);
    const call = await placeCall(miniflare, { from: FIRM_A.policyholderPhone, to: "+15555550199" });
    expect(call.status).toBe(200);
    expect(call.parsed.say).toBe(SPOKEN.refused);
    expect(call.parsed.hangsUp).toBe(true);
    expect(call.parsed.relay).toEqual({});
    const after = await observe(miniflare);
    expect(after.outboundCalls).toHaveLength(before.outboundCalls.length);
    expect(after.openedFirms).toHaveLength(before.openedFirms.length);
    expect(after.voiceLogs.at(-1)).toMatchObject({ event: "voice.routing_refused", reason: "unknown_number" });
    // No Durable Object took the call.
    expect((await snapshot(miniflare, call.callSid)).callSid).toBeNull();
  });

  it("a caller who claims firm B's number as the called number in a forged webhook is refused", async () => {
    const callSid = nextCallSid();
    const response = await postSignedForm(
      miniflare,
      "/twiml",
      incomingCallFields({ callSid, from: FIRM_A.policyholderPhone, to: FIRM_B.number }),
      "wrong-dummy-token",
    );
    expect(response.status).toBe(403);
    await response.arrayBuffer();
    expect((await snapshot(miniflare, callSid)).callSid).toBeNull();
  });

  it("a second incoming-call webhook for the same call can't move it to another firm", async () => {
    const call = await placeCall(miniflare, { from: FIRM_B.policyholderPhone, to: FIRM_B.number });
    expect(call.parsed.relay["welcomeGreeting"]).toContain(OTHER.firmName);
    const moved = await placeCall(miniflare, { from: FIRM_B.policyholderPhone, to: FIRM_A.number, callSid: call.callSid });
    expect(moved.parsed.say).toBe(SPOKEN.refused);
    expect((await snapshot(miniflare, call.callSid)).firm).toBe(FIRM_B.slug);
  });
});

describe("the socket is bound to the call", () => {
  it("refuses an upgrade without the token", async () => {
    const call = await placeCall(miniflare, { from: FIRM_A.policyholderPhone, to: FIRM_A.number });
    const url = new URL(call.parsed.relay["url"] ?? "");
    url.searchParams.delete("callToken");
    const response = await requestUpgrade(miniflare, url.toString());
    expect(response.status).toBe(403);
    expect(response.webSocket).toBeNull();
    await response.arrayBuffer();
    expect((await snapshot(miniflare, call.callSid)).socketRefusals).toEqual(["missing"]);
  });

  it("refuses an upgrade with a wrong token, even when it's signed", async () => {
    const call = await placeCall(miniflare, { from: FIRM_A.policyholderPhone, to: FIRM_A.number });
    const url = new URL(call.parsed.relay["url"] ?? "");
    url.searchParams.set("callToken", "A".repeat(43));
    const response = await requestUpgrade(miniflare, url.toString());
    expect(response.status).toBe(403);
    await response.arrayBuffer();
    expect((await snapshot(miniflare, call.callSid)).socketRefusals).toEqual(["wrong"]);
  });

  it("refuses an upgrade whose signature is wrong before it reaches the call", async () => {
    const call = await placeCall(miniflare, { from: FIRM_A.policyholderPhone, to: FIRM_A.number });
    const response = await requestUpgrade(miniflare, call.parsed.relay["url"] ?? "", "wrong-dummy-token");
    expect(response.status).toBe(403);
    await response.arrayBuffer();
    expect((await snapshot(miniflare, call.callSid)).socketRefusals).toEqual([]);
  });

  it("refuses a second upgrade with a token that was already used", async () => {
    const call = await placeCall(miniflare, { from: FIRM_A.policyholderPhone, to: FIRM_A.number });
    const connection = await connect(miniflare, call, FIRM_A.policyholderPhone, FIRM_A.number);
    const reused = await requestUpgrade(miniflare, call.parsed.relay["url"] ?? "");
    expect(reused.status).toBe(403);
    expect(reused.webSocket).toBeNull();
    await reused.arrayBuffer();
    expect((await snapshot(miniflare, call.callSid)).socketRefusals).toEqual(["used"]);
    await connection.close();
  });

  it("refuses an upgrade for a call that never got TwiML", async () => {
    const callSid = nextCallSid();
    const response = await requestUpgrade(miniflare, `wss://voice.example.com/ws?callSid=${callSid}&callToken=${"B".repeat(43)}`);
    expect(response.status).toBe(403);
    await response.arrayBuffer();
  });
});

describe("conversation continuity across channels", () => {
  it("a caller who asked by text for other times can pick one by voice, which is read back first since the call never said it", async () => {
    // Firm B's policyholder, so this world hasn't been touched by the calls above.
    const payload = inboundPayload({ text: "Can I move it to another day?", from: FIRM_B.policyholderPhone, to: FIRM_B.number, eventId: "comm_voicecontinuity1" });
    const request = signedRequest(JSON.stringify(payload));
    const response = await miniflare.dispatchFetch(request.url, { method: "POST", headers: Object.fromEntries(request.headers.entries()), body: JSON.stringify(payload) });
    expect(response.status).toBe(200);
    await response.arrayBuffer();
    await until(async () => (await observe(miniflare)).smsLogs.some((entry) => entry.event_id === "comm_voicecontinuity1" && entry.event === "sms.turn_done"));
    const afterText = (await observe(miniflare)).firms[FIRM_B.slug]!;
    expect(afterText.states).toHaveLength(1);
    expect(afterText.states[0]!.offered_slots.length).toBeGreaterThan(0);

    const call = await placeCall(miniflare, { from: FIRM_B.policyholderPhone, to: FIRM_B.number });
    const connection = await connect(miniflare, call, FIRM_B.policyholderPhone, FIRM_B.number);
    expect(await ask(connection, "The first one.")).toMatch(/^That's .+\. Should I book it\?$/);
    const reply = await ask(connection, "Yes, please.");
    expect(reply).toMatch(/^Your inspection is now on .+ with Rosalie\./);
    await connection.close();
    await snapshot(miniflare, call.callSid, true);

    const firmB = (await observe(miniflare)).firms[FIRM_B.slug]!;
    expect(firmB.writes.map((write) => write.operation)).toEqual(["reschedule"]);
    expect(firmB.states[0]).toMatchObject({ turns: 3, appointment_id: OTHER.appointmentId });
    expect(firmB.receipts.map((receipt) => receipt.channel)).toEqual(["sms", "voice"]);
  });
});

describe("telemetry", () => {
  it("sends nothing to Segment during a call that lasts longer than the SDK's 10 second flush timer", async () => {
    const call = await placeCall(miniflare, { from: FIRM_A.policyholderPhone, to: FIRM_A.number });
    const connection = await connect(miniflare, call, FIRM_A.policyholderPhone, FIRM_A.number);
    await ask(connection, "Hello?");
    // Real time: the SDK's flush interval is a fixed 10 seconds with no
    // setting, and the Workers runtime has no fake timers.
    await pause(11_000);
    await ask(connection, "Yes, confirm it.");
    expect(connection.closed()).toBe(false);
    await connection.close();
    await snapshot(miniflare, call.callSid, true);
    const observations = await observe(miniflare);
    expect(observations.outboundCalls.filter((outbound) => outbound.host.endsWith("segment.io"))).toEqual([]);
  }, 30_000);

  it("refuses calls when TAC_ANALYTICS_DISABLED isn't true, with no request to Twilio or Segment", async () => {
    const instance = await startWorker({ ...VOICE_BINDINGS, TAC_ANALYTICS_DISABLED: "false" });
    try {
      const call = await placeCall(instance, { from: FIRM_A.policyholderPhone, to: FIRM_A.number });
      expect(call.parsed.say).toBe(SPOKEN.refused);
      const observations = await observe(instance);
      expect(observations.outboundCalls).toEqual([]);
      expect(observations.voiceLogs.at(-1)).toMatchObject({ event: "voice.routing_refused", reason: "telemetry_not_disabled" });
    } finally {
      await instance.dispose();
    }
  });
});

describe("timers", () => {
  it("refuses a socket token after it expires", async () => {
    const instance = await startWorker({ ...VOICE_BINDINGS, TEST_SOCKET_TOKEN_MS: "300" });
    try {
      const call = await placeCall(instance, { from: FIRM_A.policyholderPhone, to: FIRM_A.number });
      await pause(600);
      const response = await requestUpgrade(instance, call.parsed.relay["url"] ?? "");
      expect(response.status).toBe(403);
      await response.arrayBuffer();
      expect((await snapshot(instance, call.callSid)).socketRefusals).toEqual(["expired"]);
    } finally {
      await instance.dispose();
    }
  });

  it("asks whether the caller is there after a silence, then ends the call after a second one", async () => {
    const instance = await startWorker({ ...VOICE_BINDINGS, TEST_SILENCE_MS: "1500" });
    try {
      const call = await placeCall(instance, { from: FIRM_A.policyholderPhone, to: FIRM_A.number });
      const connection = await connect(instance, call, FIRM_A.policyholderPhone, FIRM_A.number);
      await ask(connection, "Hello?");
      // These are real timers, so each pause leaves a slow machine 600 ms to spare.
      // A partial prompt shows the caller is talking, so the silence starts over.
      await pause(900);
      connection.sendPrompt("Um, I", false);
      await pause(900);
      expect(spokenText(connection.received)).not.toContain(SPOKEN.stillThere);
      await connection.waitFor((message) => message.type === "text" && message.token === SPOKEN.stillThere);
      const end = await connection.waitFor(isEnd);
      expect(JSON.parse(end.handoffData ?? "{}")).toEqual({ reason: "silence" });
      expect(spokenText(connection.received)).toContain(SPOKEN.silenceGoodbye);
      await connection.close();
      expect((await snapshot(instance, call.callSid, true)).ending).toBe("silence");
    } finally {
      await instance.dispose();
    }
  }, 20_000);

  it("ends a call that reaches the maximum length", async () => {
    const instance = await startWorker({ ...VOICE_BINDINGS, TEST_MAX_CALL_MS: "1500", TEST_CLOSE_GRACE_MS: "300" });
    try {
      const call = await placeCall(instance, { from: FIRM_A.policyholderPhone, to: FIRM_A.number });
      const connection = await connect(instance, call, FIRM_A.policyholderPhone, FIRM_A.number);
      await ask(connection, "Hello?");
      const end = await connection.waitFor(isEnd, 0, 10_000);
      expect(JSON.parse(end.handoffData ?? "{}")).toEqual({ reason: "time_limit" });
      expect(spokenText(connection.received)).toContain(SPOKEN.timeLimit);
      // Twilio never closes the socket in this test, so the object does.
      await until(async () => connection.closed());
      const ended = await snapshot(instance, call.callSid, true);
      expect(ended.ending).toBe("time_limit");
      expect(ended.receipt).toBe("recorded");
    } finally {
      await instance.dispose();
    }
  }, 20_000);
});

/** The voice bindings with the shared key in place of the auth token. */
const SHARED_KEY_VOICE_BINDINGS: Readonly<Record<string, string>> = {
  ...Object.fromEntries(Object.entries(VOICE_BINDINGS).filter(([key]) => key !== "TWILIO_AUTH_TOKEN")),
  TWILIO_WEBHOOK_SIGNING_KEY_ID: FAKE_SIGNING_KEY_ID,
  TWILIO_WEBHOOK_SIGNING_SECRET: FAKE_SIGNING_SECRET,
};

const signatureEntries = (observations: Observations) => observations.voiceLogs.filter((entry) => entry.event === "webhook.signature");

describe("a call signed with the shared key, with no auth token configured", () => {
  it("accepts the incoming call, the socket upgrade, and the action callback, answers in speech, and logs the shared key on each", async () => {
    const instance = await startWorker({ ...SHARED_KEY_VOICE_BINDINGS });
    try {
      const callSid = nextCallSid();
      const fields = incomingCallFields({ callSid, from: FIRM_A.policyholderPhone, to: FIRM_A.number });
      const incoming = await postSignedForm(instance, "/twiml", fields, SHARED_KEY_SIGNER);
      expect(incoming.status).toBe(200);
      const parsed = parseTwiml(await incoming.text());
      expect(parsed.relay["welcomeGreeting"]).toBe(SPOKEN.greeting(OWN.firmName));

      const connection = await openRelaySocket(instance, parsed.relay["url"] ?? "", SHARED_KEY_SIGNER);
      connection.sendSetup({ callSid, from: FIRM_A.policyholderPhone, to: FIRM_A.number, customParameters: parsed.parameters });
      expect(await ask(connection, "Yes, that works. Please confirm it.")).toMatch(/is confirmed\./);
      await connection.close();

      const action = await postSignedForm(instance, "/conversation-relay-callback", { ...fields, CallStatus: "in-progress", SessionStatus: "ended" }, SHARED_KEY_SIGNER);
      expect(action.status).toBe(200);
      await action.arrayBuffer();

      const observations = await observe(instance);
      expect(signatureEntries(observations)).toEqual(
        ["/twiml", "/ws", "/conversation-relay-callback"].map((route) => ({
          event: "webhook.signature",
          outcome: "accepted",
          route,
          secret: "shared_key",
          algorithm: "HMAC_SHA256",
          reason: "valid",
          url_basis: "received",
          beta_settings_header: false,
        })),
      );

      const signedWithToken = await postSignedForm(instance, "/twiml", incomingCallFields({ callSid: nextCallSid(), from: FIRM_A.policyholderPhone, to: FIRM_A.number }));
      expect(signedWithToken.status).toBe(403);
      await signedWithToken.arrayBuffer();
      const after = await observe(instance);
      expect(signatureEntries(after).at(-1)).toMatchObject({ outcome: "refused", route: "/twiml", secret: "auth_token", reason: "auth_token_not_configured" });
      const serialized = JSON.stringify(after.voiceLogs);
      for (const value of [FAKE_AUTH_TOKEN, FAKE_SIGNING_SECRET, FAKE_SIGNING_KEY_ID]) expect(serialized).not.toContain(value);
    } finally {
      await instance.dispose();
    }
  });
});

describe("the socket upgrade with no auth token configured", () => {
  // Twilio signed the upgrade with the auth token on a real account and sent
  // no settings header, so with no auth token the call token is the gate.
  const placeSharedKeyCall = async (instance: Miniflare) => {
    const callSid = nextCallSid();
    const incoming = await postSignedForm(instance, "/twiml", incomingCallFields({ callSid, from: FIRM_A.policyholderPhone, to: FIRM_A.number }), SHARED_KEY_SIGNER);
    expect(incoming.headers.get("cache-control")).toBe("no-store");
    const parsed = parseTwiml(await incoming.text());
    return { callSid, parsed, socketUrl: parsed.relay["url"] ?? "" };
  };
  const tokenLines = (observations: Observations) =>
    signatureEntries(observations)
      .filter((entry) => entry["route"] === "/ws")
      .map((entry) => `${entry["outcome"]} ${entry["secret"]} ${entry["algorithm"]} ${entry["reason"]}`);
  const withToken = (socketUrl: string, token: string | null) => {
    const url = new URL(socketUrl);
    if (token === null) url.searchParams.delete("callToken");
    else url.searchParams.set("callToken", token);
    return url.toString();
  };

  it("admits an unsigned upgrade on a valid call token, runs a spoken turn, and logs no token", async () => {
    const instance = await startWorker({ ...SHARED_KEY_VOICE_BINDINGS });
    try {
      const call = await placeSharedKeyCall(instance);
      const token = new URL(call.socketUrl).searchParams.get("callToken") ?? "";
      expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
      const connection = await openRelaySocket(instance, call.socketUrl, null);
      connection.sendSetup({ callSid: call.callSid, from: FIRM_A.policyholderPhone, to: FIRM_A.number, customParameters: call.parsed.parameters });
      expect(await ask(connection, "Yes, that works. Please confirm it.")).toMatch(/is confirmed\./);
      await connection.close();

      const observations = await observe(instance);
      expect(tokenLines(observations)).toEqual(["accepted call_token none call_token_valid"]);
      const serialized = JSON.stringify([observations.voiceLogs, observations.smsLogs]);
      expect(serialized).not.toContain(token);
      expect(serialized).not.toContain("callToken");
      for (const value of [FAKE_AUTH_TOKEN, FAKE_SIGNING_SECRET, FAKE_SIGNING_KEY_ID]) expect(serialized).not.toContain(value);
    } finally {
      await instance.dispose();
    }
  });

  it("refuses an unsigned upgrade with no token, a wrong token, or a used token, and a spoofed settings header", async () => {
    const instance = await startWorker({ ...SHARED_KEY_VOICE_BINDINGS });
    try {
      const call = await placeSharedKeyCall(instance);
      for (const socketUrl of [withToken(call.socketUrl, null), withToken(call.socketUrl, "A".repeat(43))]) {
        const response = await requestUpgrade(instance, socketUrl, null);
        expect(response.status).toBe(403);
        expect(response.webSocket).toBeNull();
        await response.arrayBuffer();
      }
      // A settings header for a key this app doesn't hold is checked, and refused, even with the right token.
      const spoofed = await requestUpgrade(instance, call.socketUrl, { keyId: `webhooks_sharedkey_${"9".repeat(26)}`, secret: "fake-attacker-secret", algorithm: "HMAC_SHA256" });
      expect(spoofed.status).toBe(403);
      await spoofed.arrayBuffer();
      const connection = await openRelaySocket(instance, call.socketUrl, null);
      const reused = await requestUpgrade(instance, call.socketUrl, null);
      expect(reused.status).toBe(403);
      await reused.arrayBuffer();
      await connection.close();

      expect(tokenLines(await observe(instance))).toEqual([
        "refused call_token none call_token_missing",
        "refused call_token none call_token_wrong",
        "refused shared_key HMAC_SHA256 unknown_shared_key",
        "accepted call_token none call_token_valid",
        "refused call_token none call_token_used",
      ]);
    } finally {
      await instance.dispose();
    }
  });

  it("refuses an expired token", async () => {
    const instance = await startWorker({ ...SHARED_KEY_VOICE_BINDINGS, TEST_SOCKET_TOKEN_MS: "300" });
    try {
      const call = await placeSharedKeyCall(instance);
      await pause(500);
      const response = await requestUpgrade(instance, call.socketUrl, null);
      expect(response.status).toBe(403);
      await response.arrayBuffer();
      expect(tokenLines(await observe(instance))).toEqual(["refused call_token none call_token_expired"]);
    } finally {
      await instance.dispose();
    }
  });

  it(`refuses the call's socket for good after ${MAX_FAILED_TOKEN_ATTEMPTS} failed tokens, even with the right one`, async () => {
    const instance = await startWorker({ ...SHARED_KEY_VOICE_BINDINGS });
    try {
      const call = await placeSharedKeyCall(instance);
      for (let attempt = 0; attempt < MAX_FAILED_TOKEN_ATTEMPTS; attempt += 1) {
        const guess = await requestUpgrade(instance, withToken(call.socketUrl, `${String(attempt)}${"B".repeat(42)}`), null);
        expect(guess.status).toBe(403);
        await guess.arrayBuffer();
      }
      const right = await requestUpgrade(instance, call.socketUrl, null);
      expect(right.status).toBe(403);
      expect(right.webSocket).toBeNull();
      await right.arrayBuffer();
      expect(tokenLines(await observe(instance)).at(-1)).toBe("refused call_token none call_token_locked");
      expect((await snapshot(instance, call.callSid)).socketRefusals.at(-1)).toBe("locked");
    } finally {
      await instance.dispose();
    }
  });

  it("still requires a signature when an auth token is configured, even with a valid call token", async () => {
    const instance = await startWorker({ ...SHARED_KEY_VOICE_BINDINGS, TWILIO_AUTH_TOKEN: FAKE_AUTH_TOKEN });
    try {
      const call = await placeSharedKeyCall(instance);
      const unsigned = await requestUpgrade(instance, call.socketUrl, null);
      expect(unsigned.status).toBe(403);
      await unsigned.arrayBuffer();
      expect(tokenLines(await observe(instance))).toEqual(["refused auth_token HMAC_SHA1 no_signature"]);
      expect((await snapshot(instance, call.callSid)).socketRefusals).toEqual([]);
    } finally {
      await instance.dispose();
    }
  });
});

/** Posts a form to `receivedUrl`, signed over `signedUrl`, the way a tunnel that changes the scheme delivers it. */
const postFormThroughTunnel = (instance: Miniflare, receivedUrl: string, signedUrl: string, fields: Record<string, string>) =>
  instance.dispatchFetch(receivedUrl, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": signForm(signedUrl, fields, SHARED_KEY_SIGNER), ...signerHeaders(SHARED_KEY_SIGNER) },
    body: new URLSearchParams(fields).toString(),
  });

/** Opens the socket at `receivedUrl`, signed over the wss URL from the TwiML. */
const upgradeThroughTunnel = (instance: Miniflare, receivedUrl: string, socketUrl: string) =>
  instance.dispatchFetch(receivedUrl, {
    headers: { upgrade: "websocket", "x-twilio-signature": signSocketUrl(socketUrl, SHARED_KEY_SIGNER), ...signerHeaders(SHARED_KEY_SIGNER) },
  });

describe("a call through a tunnel that hands the Worker http URLs", () => {
  it("accepts the incoming call, the socket upgrade, and the callbacks signed over https, and the TwiML still carries wss and https", async () => {
    const instance = await startWorker({ ...SHARED_KEY_VOICE_BINDINGS });
    try {
      const callSid = nextCallSid();
      const fields = incomingCallFields({ callSid, from: FIRM_A.policyholderPhone, to: FIRM_A.number });
      const incoming = await postFormThroughTunnel(instance, "http://voice.example.com/twiml", "https://voice.example.com/twiml", fields);
      expect(incoming.status).toBe(200);
      const parsed = parseTwiml(await incoming.text());
      const socketUrl = parsed.relay["url"] ?? "";
      expect(socketUrl).toMatch(/^wss:\/\/voice\.example\.com\/ws\?/);
      expect(parsed.actionUrl).toBe("https://voice.example.com/conversation-relay-callback");

      const query = new URL(socketUrl).search;
      const upgrade = await upgradeThroughTunnel(instance, `http://voice.example.com/ws${query}`, socketUrl);
      expect(upgrade.status).toBe(101);
      upgrade.webSocket?.accept();
      upgrade.webSocket?.close();

      for (const [path, extra] of [["/conversation-relay-callback", { SessionStatus: "ended" }], ["/twilio/call-events/status", { CallStatus: "completed" }]] as const) {
        const callback = await postFormThroughTunnel(instance, `http://voice.example.com${path}`, `https://voice.example.com${path}`, { ...fields, ...extra });
        expect(callback.status, path).toBe(200);
        await callback.arrayBuffer();
      }

      const entries = signatureEntries(await observe(instance)).map((entry) => `${entry["route"]} ${entry["outcome"]} ${entry["secret"]} ${entry["url_basis"]}`);
      expect(entries).toEqual([
        "/twiml accepted shared_key received_https",
        "/ws accepted shared_key received_https",
        "/conversation-relay-callback accepted shared_key received_https",
        "/twilio/call-events/status accepted shared_key received_https",
      ]);
    } finally {
      await instance.dispose();
    }
  });

  it("uses the configured public host when the Worker sees another host, in the check and in the TwiML", async () => {
    const instance = await startWorker({ ...SHARED_KEY_VOICE_BINDINGS, TWILIO_VOICE_PUBLIC_DOMAIN: "voice.fake-tunnel.test" });
    try {
      const callSid = nextCallSid();
      const fields = incomingCallFields({ callSid, from: FIRM_A.policyholderPhone, to: FIRM_A.number });
      const incoming = await postFormThroughTunnel(instance, "http://worker.local/twiml", "https://voice.fake-tunnel.test/twiml", fields);
      expect(incoming.status).toBe(200);
      const parsed = parseTwiml(await incoming.text());
      const socketUrl = parsed.relay["url"] ?? "";
      expect(socketUrl).toMatch(/^wss:\/\/voice\.fake-tunnel\.test\/ws\?/);
      expect(parsed.actionUrl).toBe("https://voice.fake-tunnel.test/conversation-relay-callback");

      const upgrade = await upgradeThroughTunnel(instance, `http://worker.local/ws${new URL(socketUrl).search}`, socketUrl);
      expect(upgrade.status).toBe(101);
      upgrade.webSocket?.accept();
      upgrade.webSocket?.close();

      const forged = await postFormThroughTunnel(instance, "http://worker.local/twiml", "https://elsewhere.fake-tunnel.test/twiml", incomingCallFields({ callSid: nextCallSid(), from: FIRM_A.policyholderPhone, to: FIRM_A.number }));
      expect(forged.status).toBe(403);
      await forged.arrayBuffer();

      const entries = signatureEntries(await observe(instance)).map((entry) => `${entry["route"]} ${entry["outcome"]} ${entry["url_basis"]}`);
      expect(entries).toEqual(["/twiml accepted configured_public_host", "/ws accepted configured_public_host", "/twiml refused none"]);
    } finally {
      await instance.dispose();
    }
  });
});

describe("TWILIO_REQUIRE_SHARED_KEY_SIGNATURE on the voice routes", () => {
  it("refuses an incoming call and a socket upgrade signed with the auth token", async () => {
    const instance = await startWorker({ ...SHARED_KEY_VOICE_BINDINGS, TWILIO_AUTH_TOKEN: FAKE_AUTH_TOKEN, TWILIO_REQUIRE_SHARED_KEY_SIGNATURE: "true" });
    try {
      const callSid = nextCallSid();
      const fields = incomingCallFields({ callSid, from: FIRM_A.policyholderPhone, to: FIRM_A.number });
      const refused = await postSignedForm(instance, "/twiml", fields, FAKE_AUTH_TOKEN);
      expect(refused.status).toBe(403);
      await refused.arrayBuffer();

      const accepted = await postSignedForm(instance, "/twiml", fields, SHARED_KEY_SIGNER);
      expect(accepted.status).toBe(200);
      const socketUrl = parseTwiml(await accepted.text()).relay["url"] ?? "";
      const upgrade = await requestUpgrade(instance, socketUrl, FAKE_AUTH_TOKEN);
      expect(upgrade.status).toBe(403);
      expect(upgrade.webSocket).toBeNull();
      await upgrade.arrayBuffer();

      const entries = signatureEntries(await observe(instance)).map((entry) => `${entry["route"]} ${entry["outcome"]} ${entry["reason"]}`);
      expect(entries).toEqual(["/twiml refused shared_key_required", "/twiml accepted valid", "/ws refused shared_key_required"]);
    } finally {
      await instance.dispose();
    }
  });
});

describe("a whole call as it should go now", () => {
  // Thursday, December 10 at 8:53pm in New York, with a model that answers
  // the way a capable one would. The caller confirms, asks for options, picks
  // one by its day, asks for Saturday evening, and says which Saturday and
  // what time in two fragments.
  const CALL_BINDINGS = {
    ...VOICE_BINDINGS,
    TEST_MODEL: "call-script",
    TEST_START_AT: "2026-12-11T01:53:00.000Z",
    TEST_SETTLE_MS: "400",
    TEST_TOKEN_PACING_MS: "1",
    VOICE_DEBUG_TURNS: "true",
  };
  let instance: Miniflare;
  beforeAll(async () => {
    instance = await startWorker(CALL_BINDINGS);
  }, 60_000);
  afterAll(async () => {
    await instance?.dispose();
  });

  it("confirms, offers times, moves by day, and files a proposal from two fragments, with the call still open", async () => {
    const call = await placeCall(instance, { from: FIRM_A.policyholderPhone, to: FIRM_A.number });
    const connection = await connect(instance, call, FIRM_A.policyholderPhone, FIRM_A.number);

    expect(await ask(connection, "Yeah. Confirm my inspection.")).toBe(
      "Your inspection on Wednesday, December 16th at 10 AM is confirmed. Is there anything else I can help with?",
    );
    expect(await ask(connection, "I'd like to move it, my schedule changed.")).toBe("What day and time would you like?");

    const start = connection.received.length;
    expect(await ask(connection, "Give me some options.")).toBe("Corin is free tomorrow at 8 AM or 9 AM, or Monday at 8 AM. Which would you like?");
    // A short acknowledgement while the open times were looked up.
    expect(connection.received.slice(start).filter(isAcknowledgement)).toHaveLength(1);

    expect(await ask(connection, "Let me get the Monday option.")).toBe(
      "Your inspection is now on Monday, December 14th at 8 AM with Corin. Is there anything else I can help with?",
    );
    expect(await ask(connection, "Actually, I just realized, can I get Saturday evening?")).toBe("Which Saturday, and what time?");

    // Two fragments, the second inside the settle window: one turn, one reply.
    const fragmentsStart = connection.received.length;
    connection.sendPrompt("Next Saturday.");
    await pause(150);
    connection.sendPrompt("Anytime after 4pm.");
    await connection.waitFor(isReplyEnd, fragmentsStart);
    await pause(300);
    const replies = connection.received.slice(fragmentsStart).filter(isReplyEnd);
    expect(replies).toHaveLength(1);
    const proposal = spokenText(connection.received, fragmentsStart);
    expect(proposal).toMatch(
      /^I've asked a supervisor at Saltmarsh Adjusting about moving your inspection to Saturday, December 19th at 4 PM\. A person will decide by Thursday, December 10th at 10 5\d PM\. Until then, your inspection on Monday, December 14th at 8 AM stays booked\.$/,
    );
    expect(connection.received.slice(fragmentsStart).some(isEnd)).toBe(false);

    const during = await snapshot(instance, call.callSid);
    expect(during.ending).toBeNull();
    expect(during.socketClosed).toBe(false);
    expect(during.turns).toBe(6);

    const observations = await observe(instance);
    const firmA = observations.firms[FIRM_A.slug]!;
    expect(firmA.writes.map((write) => write.operation)).toEqual(["confirm", "reschedule", "file_proposal"]);
    expect(firmA.handoffs).toEqual([]);

    // The debug entries name tools, outcomes, flags, and timing, never what anyone said.
    const debug = observations.voiceLogs.filter((entry) => entry.event === "voice.turn_debug" && entry["call_sid"] === call.callSid);
    expect(debug.map((entry) => entry["outcome"])).toEqual(["confirmed", "clarifying", "clarifying", "rescheduled", "clarifying", "proposal_filed"]);
    expect(debug.at(-1)).toMatchObject({ tools: "file_proposal", flags: "" });
    for (const entry of debug) {
      expect(JSON.stringify(entry)).not.toMatch(/saturday|monday|option|4pm|inspection|confirm my/i);
    }

    await connection.close();
    const ended = await snapshot(instance, call.callSid, true);
    expect(ended.receipt).toBe("recorded");
    expect((await observe(instance)).firms[FIRM_A.slug]!.receipts.at(-1)).toMatchObject({ receiptOutcome: "proposal_created" });
  });

  it("runs the turn again with both fragments when the second arrives while the first is being answered", async () => {
    const slow = await startWorker({ ...CALL_BINDINGS, TEST_SETTLE_MS: "100", TEST_SLOW_FRAGMENT_MS: "800" });
    try {
      const call = await placeCall(slow, { from: FIRM_A.policyholderPhone, to: FIRM_A.number });
      const connection = await connect(slow, call, FIRM_A.policyholderPhone, FIRM_A.number);
      const start = connection.received.length;
      connection.sendPrompt("Next Saturday.");
      // Past the settle window, while the model is still answering.
      await pause(400);
      connection.sendPrompt("Anytime after 4pm.");
      await connection.waitFor(isReplyEnd, start, 8_000);
      await pause(300);
      expect(connection.received.slice(start).filter(isReplyEnd)).toHaveLength(1);
      expect(spokenText(connection.received, start)).toMatch(/^I've asked a supervisor at Saltmarsh Adjusting about moving your inspection to Saturday, December 19th at 4 PM\./);
      expect(spokenText(connection.received, start)).not.toContain("What time on Saturday?");
      expect((await snapshot(slow, call.callSid)).turns).toBe(1);
      await connection.close();
    } finally {
      await slow.dispose();
    }
  }, 30_000);
});

describe("egress", () => {
  it("made only fake Twilio calls, nothing to Segment, and let no request leave the Worker", async () => {
    const observations = await observe(miniflare);
    const hosts = new Set(observations.outboundCalls.map((outbound) => outbound.host));
    expect([...hosts]).toEqual(["conversations.twilio.com"]);
    expect(observations.outboundCalls.map(describeCall).filter((line) => line.includes("segment"))).toEqual([]);
    expect(escaped).toEqual([]);
  });
});
