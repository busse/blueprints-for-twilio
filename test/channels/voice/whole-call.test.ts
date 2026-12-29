// Whole calls in the Workers runtime (Miniflare), over a real WebSocket to
// the test Worker in voice-worker.ts, with the real Agent Connect SDK:
//
// - a model that streams its reply a word at a time, to check the order of
//   messages Conversation Relay receives, that nothing is spoken before the
//   topic check clears, that a sentence failing a reply screen stops the
//   stream with the fixed reply after it, and that an interrupt stops speech
//   and leaves only the heard words in the next turn's history
// - a call whose Durable Object restarts mid-call (the object's state is
//   reset with ctx.abort, as an eviction or a deploy does), then carries on
//   over a new socket with its history, and records one receipt
//
// Every request the SDK makes is answered by a fake inside the Worker, and
// Miniflare's outboundService records anything that gets past it.
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Miniflare, Response as MiniflareResponse, convertV4MiniflareOptions } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { OWN } from "../../agent/fixtures";
import { BINDINGS, FIRM_A } from "../../sms/firms";
import type { CallSnapshot } from "../../../src/channels/voice/call-session";
import { SPOKEN } from "../../../src/channels/voice/spoken-replies";
import {
  incomingCallFields,
  isReplyEnd,
  nextCallSid,
  openRelaySocket,
  parseTwiml,
  pause,
  postSignedForm,
  requestUpgrade,
  spokenText,
  VOICE_ORIGIN,
  type ParsedTwiml,
  type ReceivedMessage,
  type RelayConnection,
} from "./fake-conversation-relay";

const repositoryRoot = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const bundleDirectory = join(repositoryRoot, ".wrangler/test-voice-whole-call");

const VOICE_BINDINGS: Readonly<Record<string, string>> = {
  ...BINDINGS,
  SUPABASE_URL: "http://127.0.0.1:9",
  SUPABASE_ANON_KEY: "dummy-anon-key-for-local-tests",
  [`AGENT_ACCOUNT_EMAIL_${FIRM_A.keySuffix}`]: "assistant@saltmarsh.example",
  [`AGENT_ACCOUNT_PASSWORD_${FIRM_A.keySuffix}`]: "dummy-password-for-local-tests",
};

type Observations = {
  modelRequests: { role: string; text: string }[][];
  classifierEvents: string[];
  firms: Record<string, { writes: { operation: string }[]; receipts: { channel: string; receiptOutcome: string }[]; handoffs: unknown[] }>;
};

const escaped: string[] = [];
const started: Miniflare[] = [];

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
  started.push(instance);
  return instance;
};

const observe = async (miniflare: Miniflare): Promise<Observations> =>
  (await (await miniflare.dispatchFetch(`${VOICE_ORIGIN}/test/observations`)).json()) as Observations;

const snapshot = async (miniflare: Miniflare, callSid: string, settled = false): Promise<CallSnapshot> =>
  (await (await miniflare.dispatchFetch(`${VOICE_ORIGIN}/test/calls/${callSid}${settled ? "?settled=1" : ""}`)).json()) as CallSnapshot;

const placeCall = async (miniflare: Miniflare): Promise<{ callSid: string; parsed: ParsedTwiml }> => {
  const callSid = nextCallSid();
  const response = await postSignedForm(miniflare, "/twiml", incomingCallFields({ callSid, from: FIRM_A.policyholderPhone, to: FIRM_A.number }));
  return { callSid, parsed: parseTwiml(await response.text()) };
};

const connect = async (miniflare: Miniflare, callSid: string, parsed: ParsedTwiml): Promise<RelayConnection> => {
  const connection = await openRelaySocket(miniflare, parsed.relay["url"] ?? "");
  connection.sendSetup({ callSid, from: FIRM_A.policyholderPhone, to: FIRM_A.number, customParameters: parsed.parameters });
  return connection;
};

const ask = async (connection: RelayConnection, prompt: string): Promise<string> => {
  const start = connection.received.length;
  connection.sendPrompt(prompt);
  await connection.waitFor(isReplyEnd, start);
  return spokenText(connection.received, start);
};

const textMessages = (received: readonly ReceivedMessage[], start: number) => received.slice(start).filter((message) => message.type === "text");

beforeAll(() => {
  execFileSync("npx", ["wrangler", "deploy", "--dry-run", "--config", "test/channels/voice/wrangler.voice.toml", "--outdir", bundleDirectory], {
    cwd: repositoryRoot,
    stdio: "pipe",
    env: { ...process.env, TAC_ANALYTICS_DISABLED: "true", WRANGLER_SEND_METRICS: "false", WRANGLER_HIDE_BANNER: "true" },
  });
}, 120_000);

afterAll(async () => {
  for (const instance of started) await instance.dispose();
  // Nothing left the Worker in any of these calls.
  expect(escaped).toEqual([]);
});

describe("a whole call with a model that streams", () => {
  let miniflare: Miniflare;
  let callSid: string;
  let connection: RelayConnection;

  beforeAll(async () => {
    miniflare = await startWorker({ ...VOICE_BINDINGS, TEST_MODEL: "stream-script", TEST_CLASSIFIER_GATE: "on", TEST_DELTA_MS: "60", TEST_TOKEN_PACING_MS: "400", TEST_FIRST_SENTENCE_MS: "8000" });
    const call = await placeCall(miniflare);
    callSid = call.callSid;
    connection = await connect(miniflare, callSid, call.parsed);
  }, 30_000);

  it("speaks nothing until the topic check clears, then streams the first sentence, stops at one that fails a screen, and follows with the fixed reply", async () => {
    const start = connection.received.length;
    connection.sendPrompt("I have a question about the visit");
    // The model has streamed several sentences' worth of text by now, but the
    // classifier hasn't answered, so nothing reaches the caller.
    await pause(1_500);
    expect((await observe(miniflare)).classifierEvents).toEqual(["asked"]);
    expect(textMessages(connection.received, start)).toEqual([]);

    await miniflare.dispatchFetch(`${VOICE_ORIGIN}/test/release-classifier`, { method: "POST" });
    await connection.waitFor(isReplyEnd, start);
    expect((await observe(miniflare)).classifierEvents).toEqual(["asked", "answered"]);
    const messages = textMessages(connection.received, start);
    // In order: the model's first sentence, the fixed clarifying question in
    // sentence tokens, then the empty token that marks the end of the reply.
    expect(messages[0]).toEqual({ type: "text", token: "Which day works best for you?", last: false });
    expect(messages.at(-1)).toEqual({ type: "text", token: "", last: true });
    expect(messages.filter((message) => message.last === true)).toHaveLength(1);
    const spoken = messages.map((message) => message.token).join("");
    expect(spoken).toBe(`Which day works best for you? ${SPOKEN.clarify("Wednesday, December 16th at 10 AM")}`);
    expect(spoken).not.toMatch(/approved|Anything else/);
    // A misstatement by the model, not a suspected attack.
    const state = await snapshot(miniflare, callSid);
    expect(state.flags).toEqual(expect.arrayContaining(["reply_stream_cut", "action_misstated"]));
    expect(state.flags).not.toContain("injection_suspected");
  }, 20_000);

  it("stops speaking on an interrupt, and the next turn's history holds only what the caller heard", async () => {
    const start = connection.received.length;
    connection.sendPrompt("Can Corin come Monday or Tuesday instead?");
    await connection.waitFor((message) => message.type === "text" && (message.token ?? "").length > 0, start);
    const heard = connection.received.slice(start).find((message) => message.type === "text")?.token ?? "";
    expect(heard).toBe("Corin has openings early in the week.");
    connection.sendInterrupt(heard);
    await connection.waitFor((message) => message.type === "text" && message.last === true, start);
    // Long enough for the rest of the reply to have been sent, had it not been stopped.
    await pause(1_500);
    const messages = textMessages(connection.received, start);
    expect(messages).toEqual([
      { type: "text", token: "Corin has openings early in the week.", last: false },
      { type: "text", token: "", last: true },
    ]);
    expect((await snapshot(miniflare, callSid)).interrupts).toBe(1);

    const before = (await observe(miniflare)).modelRequests.length;
    const reply = await ask(connection, "Tell me about the visit");
    expect(reply).toBe("Would you like to confirm your inspection or move it?");
    const requests = (await observe(miniflare)).modelRequests;
    expect(requests.length).toBe(before + 1);
    const assistantLines = requests.at(-1)!.filter((message) => message.role === "assistant").map((message) => message.text);
    expect(assistantLines).toContain("Corin has openings early in the week.");
    expect(assistantLines.join(" ")).not.toContain("Mornings are open");
  }, 20_000);

  it("writes nothing in the firm and records one receipt when the caller hangs up", async () => {
    await connection.close();
    const ended = await snapshot(miniflare, callSid, true);
    expect(ended.receipt).toBe("recorded");
    const firmA = (await observe(miniflare)).firms[FIRM_A.slug]!;
    expect(firmA.writes).toEqual([]);
    expect(firmA.receipts).toHaveLength(1);
  });
});

describe("a call whose object restarts mid-call", () => {
  it("reads the call back, refuses the used token, reconnects with its history, and records one receipt", async () => {
    const miniflare = await startWorker({ ...VOICE_BINDINGS, TEST_TOKEN_PACING_MS: "1" });
    const call = await placeCall(miniflare);
    const connection = await connect(miniflare, call.callSid, call.parsed);
    const confirmed = await ask(connection, "Yes, that works. Please confirm it.");
    expect(confirmed).toMatch(/is confirmed/);
    const before = await snapshot(miniflare, call.callSid);
    expect(before).toMatchObject({ turns: 1, restored: false });

    // The object restarts. Its socket goes with it.
    await miniflare.dispatchFetch(`${VOICE_ORIGIN}/test/calls/${call.callSid}/restart`, { method: "POST" });
    for (let waited = 0; waited < 50 && !connection.closed(); waited += 1) await pause(50);
    expect(connection.closed()).toBe(true);

    const restored = await snapshot(miniflare, call.callSid);
    expect(restored.instanceId).not.toBe(before.instanceId);
    expect(restored).toMatchObject({ restored: true, turns: 1, finalized: false, receipt: null, socketOpened: true });

    // The token from the first TwiML stays used.
    const reused = await requestUpgrade(miniflare, call.parsed.relay["url"] ?? "");
    expect(reused.status).toBe(403);
    await reused.arrayBuffer();
    expect((await snapshot(miniflare, call.callSid)).socketRefusals).toContain("used");

    // Conversation Relay posts the action callback with the call still in
    // progress. The restored object answers with a new session.
    const action = await postSignedForm(miniflare, "/conversation-relay-callback", {
      ...incomingCallFields({ callSid: call.callSid, from: FIRM_A.policyholderPhone, to: FIRM_A.number }),
      CallStatus: "in-progress",
      SessionStatus: "failed",
    });
    const reconnect = parseTwiml(await action.text());
    expect(reconnect.hangsUp).toBe(false);
    expect(reconnect.relay["welcomeGreeting"]).toBe(SPOKEN.reconnected);
    expect(reconnect.relay["url"]).not.toBe(call.parsed.relay["url"]);

    const again = await connect(miniflare, call.callSid, reconnect);
    const offered = await ask(again, "Actually I need to move it to another day.");
    expect(offered).toMatch(/^Corin is free/);
    expect((await snapshot(miniflare, call.callSid)).turns).toBe(2);
    // The confirmation from before the restart isn't made again.
    expect((await observe(miniflare)).firms[FIRM_A.slug]!.writes.map((write) => write.operation)).toEqual(["confirm"]);

    await again.close();
    const ended = await snapshot(miniflare, call.callSid, true);
    expect(ended).toMatchObject({ receipt: "recorded", turns: 2, finalized: true });

    // The final status callback, and a second restart, write nothing more.
    const status = await postSignedForm(miniflare, "/twilio/call-events/status", {
      ...incomingCallFields({ callSid: call.callSid, from: FIRM_A.policyholderPhone, to: FIRM_A.number }),
      CallStatus: "completed",
      CallDuration: "40",
    });
    expect(status.status).toBe(200);
    await status.arrayBuffer();
    await miniflare.dispatchFetch(`${VOICE_ORIGIN}/test/calls/${call.callSid}/restart`, { method: "POST" });
    expect(await snapshot(miniflare, call.callSid, true)).toMatchObject({ finalized: true, receipt: "recorded", restored: false });
    const receipts = (await observe(miniflare)).firms[FIRM_A.slug]!.receipts;
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({ channel: "voice", receiptOutcome: "confirmed" });
    expect(OWN.appointmentId).toBeTruthy();
  }, 40_000);

  it("closes a call whose object restarted and never reconnected as abandoned, with one receipt, on the final status", async () => {
    const miniflare = await startWorker({ ...VOICE_BINDINGS, TEST_TOKEN_PACING_MS: "1" });
    const call = await placeCall(miniflare);
    const connection = await connect(miniflare, call.callSid, call.parsed);
    await ask(connection, "Yes, that works. Please confirm it.");
    await miniflare.dispatchFetch(`${VOICE_ORIGIN}/test/calls/${call.callSid}/restart`, { method: "POST" });
    for (let waited = 0; waited < 50 && !connection.closed(); waited += 1) await pause(50);

    for (const _attempt of [1, 2]) {
      const status = await postSignedForm(miniflare, "/twilio/call-events/status", {
        ...incomingCallFields({ callSid: call.callSid, from: FIRM_A.policyholderPhone, to: FIRM_A.number }),
        CallStatus: "completed",
        CallDuration: "30",
      });
      expect(status.status).toBe(200);
      await status.arrayBuffer();
    }
    const ended = await snapshot(miniflare, call.callSid, true);
    expect(ended).toMatchObject({ ending: "abandoned", receipt: "recorded", finalized: true });
    expect((await observe(miniflare)).firms[FIRM_A.slug]!.receipts).toHaveLength(1);
  }, 40_000);

  it("refuses a status callback for a number no firm owns before it reaches the call", async () => {
    const miniflare = await startWorker({ ...VOICE_BINDINGS });
    const call = await placeCall(miniflare);
    const status = await postSignedForm(miniflare, "/twilio/call-events/status", {
      ...incomingCallFields({ callSid: call.callSid, from: FIRM_A.policyholderPhone, to: "+15555550199" }),
      CallStatus: "completed",
    });
    expect(status.status).toBe(403);
    await status.arrayBuffer();
    expect((await snapshot(miniflare, call.callSid)).finalized).toBe(false);
  }, 20_000);
});
