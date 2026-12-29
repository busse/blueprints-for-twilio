// The call session on a fake clock, with a fake Agent Connect runtime that
// records what would be sent on the socket. These tests drive the turns
// directly through the SDK's onMessageReady callback, the way the SDK does
// after a prompt, so they need no Workers runtime and no socket. The
// whole-call tests in the Workers runtime are in workers-runtime.test.ts.
import { describe, expect, it, vi } from "vitest";

import { createMemoryPort } from "../../../src/agent/memory-port";
import type { LanguageModel, ModelResponse } from "../../../src/agent/model";
import { createScriptedModel, type ScriptStep } from "../../../src/agent/scripted-model";
import type { CallReceipt } from "../../../src/channels/voice/call-receipt";
import { createMemoryRecords } from "../../../src/channels/sms/memory-records";
import { buildRoutingTable } from "../../../src/channels/sms/routing";
import type { VoiceRuntime } from "../../../src/channels/voice/agent-connect";
import { createCallSession, DEFAULT_CALL_TIMINGS, historyAfterInterrupt, storedCallLimitMs, type CallSessionDependencies, type VoiceLogEntry } from "../../../src/channels/voice/call-session";
import { createMemoryCallStorage, readStoredCall, STORED_CALL_KEY, type CallStorage } from "../../../src/channels/voice/call-store";
import { GREETING_FASTEST_MS_PER_CHARACTER, greetingShortestMs } from "../../../src/channels/voice/greeting";
import { END_OF_SPEECH_MS, SPEECH_SLOWEST_MS_PER_CHARACTER } from "../../../src/channels/voice/playback";
import { SPOKEN, spokenWhen } from "../../../src/channels/voice/spoken-replies";
import { introduction } from "../../../src/agent/messages";
import { watchTurn, type Scheduler } from "../../../src/channels/voice/turn-watch";
import { initialConversationState } from "../../../src/agent/turn";
import { NOW, OWN, otherFirm, ownFirm } from "../../agent/fixtures";
import { BINDINGS, FAKE_ACCOUNT_SID, FIRM_A } from "../../sms/firms";

/** A clock that moves only when the test says so, and the timers that run on it. */
const createFakeScheduler = () => {
  let nowMs = 0;
  let nextId = 0;
  const timers: { id: number; at: number; callback: () => void; cancelled: boolean }[] = [];
  const scheduler: Scheduler = {
    after: (milliseconds, callback) => {
      nextId += 1;
      const timer = { id: nextId, at: nowMs + milliseconds, callback, cancelled: false };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
  };
  const advance = (milliseconds: number) => {
    const target = nowMs + milliseconds;
    for (;;) {
      const due = timers.filter((timer) => !timer.cancelled && timer.at <= target).sort((left, right) => left.at - right.at || left.id - right.id)[0];
      if (!due) break;
      due.cancelled = true;
      nowMs = due.at;
      due.callback();
    }
    nowMs = target;
  };
  return { scheduler, advance, now: () => nowMs, waiting: () => timers.filter((timer) => !timer.cancelled).length };
};

type Sent = { token: string; last: boolean };
type MessageReady = (input: { conversationId: string; message: string; session: { pendingHandoffData?: unknown }; abortSignal?: AbortSignal }) => Promise<unknown>;

/** The parts of the SDK the call session uses, recording what would go out on the socket. */
const createFakeRuntime = () => {
  const sent: Sent[] = [];
  const handlers: { messageReady?: MessageReady; interrupt?: (input: { utteranceUntilInterrupt?: string }) => void } = {};
  const session = { pendingHandoffData: undefined as unknown };
  const runtime = {
    tac: {
      onMessageReady: (callback: MessageReady) => {
        handlers.messageReady = callback;
      },
      onInterrupt: (callback: (input: { utteranceUntilInterrupt?: string }) => void) => {
        handlers.interrupt = callback;
      },
    },
    voiceChannel: {
      on: () => undefined,
      onCallStatus: () => undefined,
      getConversationSession: () => session,
      handleIncomingCall: async () => "<Response><Connect><ConversationRelay/></Connect></Response>",
      handleTwilioProviderCallback: async () => undefined,
      handleCallStatusEvent: async () => ({ content: "", status: 200, contentType: "text/plain" }),
      sendResponse: async (_conversationId: string, text: string) => {
        sent.push({ token: text, last: true });
      },
      sendStreamingResponse: async (_conversationId: string, tokens: AsyncIterable<string>) => {
        for await (const token of tokens) sent.push({ token, last: false });
        sent.push({ token: "", last: true });
      },
    },
  };
  return { runtime: runtime as unknown as VoiceRuntime, sent, handlers, session };
};

const CALL_SID = `CA${"1".repeat(32)}`;
const CONVERSATION_ID = "conv_conversation_fake0001";

const incomingFields = (): Record<string, string> => ({
  AccountSid: FAKE_ACCOUNT_SID,
  CallSid: CALL_SID,
  CallStatus: "ringing",
  Direction: "inbound",
  From: FIRM_A.policyholderPhone,
  To: FIRM_A.number,
});

/** A model the test answers by hand, so a call can take as long as the test wants. */
const createHeldModel = () => {
  const waiting: ((response: ModelResponse) => void)[] = [];
  const failures: ((error: Error) => void)[] = [];
  const model: LanguageModel = () =>
    new Promise<ModelResponse>((resolve, reject) => {
      waiting.push(resolve);
      failures.push(reject);
    });
  const respond = (output: ModelResponse["output"]) => waiting.shift()?.({ model: "held-model", usage: { inputTokens: 30, outputTokens: 8 }, latencyMs: 1, output });
  const answer = (text: string) => respond({ kind: "text", text });
  const confirm = () => respond({ kind: "tool_calls", text: "", toolCalls: [{ id: "late-1", name: "confirm_appointment", arguments: {} }] });
  const fail = () => failures.shift()?.(new Error("the provider answered 500"));
  return { model, answer, confirm, fail, calls: () => waiting.length };
};

const createWorld = (options: { model: LanguageModel; storage?: CallStorage; greetingMsPerCharacter?: number }) => {
  const fake = createFakeScheduler();
  const clock = () => new Date(NOW.getTime() + fake.now());
  const world = createMemoryPort({ firms: [ownFirm(), otherFirm()], boundFirmId: FIRM_A.firmId, clock });
  const records = createMemoryRecords({ firmId: FIRM_A.firmId, policyholderPhones: [OWN.phone], clock });
  const callReceipts: { receipt: CallReceipt; voiceSeconds: number }[] = [];
  const logs: VoiceLogEntry[] = [];
  const runtimes: ReturnType<typeof createFakeRuntime>[] = [];
  const storage = options.storage ?? createMemoryCallStorage();
  const dependencies: CallSessionDependencies = {
    accountSid: FAKE_ACCOUNT_SID,
    routingTable: buildRoutingTable(BINDINGS),
    openFirm: async () => ({
      firmId: FIRM_A.firmId,
      firmName: OWN.firmName,
      port: world.port,
      records: records.records,
      recordCallReceipt: async (receipt, voiceSeconds) => {
        callReceipts.push({ receipt, voiceSeconds });
        return "recorded";
      },
    }),
    createRuntime: async () => {
      const runtime = createFakeRuntime();
      runtimes.push(runtime);
      return runtime.runtime;
    },
    models: () => ({ model: options.model }),
    clock,
    log: (entry) => logs.push(entry),
    // No settle window or pacing, so nothing here waits on a real timer.
    // The greeting counts as finished unless a test says how fast it's spoken.
    timings: { ...DEFAULT_CALL_TIMINGS, settleMs: 0, tokenPacingMs: 0, greetingMsPerCharacter: options.greetingMsPerCharacter ?? 0 },
    storage,
    scheduler: fake.scheduler,
  };
  const post = (session: ReturnType<typeof createCallSession>, path: string, body: unknown) =>
    session.fetch(new Request(`https://call-session${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
  return { fake, world, records, callReceipts, logs, runtimes, storage, dependencies, post };
};

const startCall = async (setup: ReturnType<typeof createWorld>) => {
  const session = createCallSession(setup.dependencies);
  const answer = await setup.post(session, "/incoming-call", { fields: incomingFields(), publicHost: "voice.example.com" });
  expect(await answer.text()).toContain("<ConversationRelay");
  return session;
};

/** Says something on the call, the way the SDK hands over a complete prompt. */
const say = (runtime: ReturnType<typeof createFakeRuntime>, message: string, abortSignal?: AbortSignal) =>
  runtime.handlers.messageReady!({ conversationId: CONVERSATION_ID, message, session: runtime.session, ...(abortSignal ? { abortSignal } : {}) });

const finalStatus = (setup: ReturnType<typeof createWorld>, session: ReturnType<typeof createCallSession>, status = "completed") =>
  setup.post(session, "/status-callback", { fields: { ...incomingFields(), CallStatus: status }, firm: FIRM_A.slug });

describe("the turn clocks on a fake clock", () => {
  it("says the holding line once when no sentence comes within the budget, and keeps the turn going", () => {
    const fake = createFakeScheduler();
    const held: string[] = [];
    const watch = watchTurn({ firstSentenceBudgetMs: 2_500, hardLimitMs: 12_000, scheduler: fake.scheduler, onHold: () => held.push("hold") });
    fake.advance(2_499);
    expect(held).toEqual([]);
    fake.advance(1);
    expect(held).toEqual(["hold"]);
    fake.advance(5_000);
    expect(held).toEqual(["hold"]);
    expect(watch.expired()).toBe(false);
    watch.finish();
    fake.advance(10_000);
    expect(watch.expired()).toBe(false);
    expect(fake.waiting()).toBe(0);
  });

  it("says nothing when a sentence came first, and marks the turn expired at the hard limit", async () => {
    const fake = createFakeScheduler();
    const held: string[] = [];
    const watch = watchTurn({ firstSentenceBudgetMs: 2_500, hardLimitMs: 12_000, scheduler: fake.scheduler, onHold: () => held.push("hold") });
    fake.advance(1_000);
    watch.spoke();
    fake.advance(11_000);
    expect(held).toEqual([]);
    expect(watch.expired()).toBe(true);
    await expect(watch.hardLimit).resolves.toBeUndefined();
  });
});

describe("a slow model on a call", () => {
  it("hears the holding line once after 2.5 seconds, then the model's answer, in the same turn", async () => {
    const held = createHeldModel();
    const setup = createWorld({ model: held.model });
    const session = await startCall(setup);
    const runtime = setup.runtimes[0]!;
    const turn = say(runtime, "I have a question about the visit");
    await vi.waitFor(() => expect(held.calls()).toBe(1));
    setup.fake.advance(DEFAULT_CALL_TIMINGS.firstSentenceBudgetMs - 1);
    expect(runtime.sent).toEqual([]);
    setup.fake.advance(1);
    expect(runtime.sent).toEqual([{ token: SPOKEN.holding, last: true }]);
    setup.fake.advance(3_000);
    held.answer("Which day works best for you?");
    await turn;
    expect(runtime.sent.filter((sent) => sent.token === SPOKEN.holding)).toHaveLength(1);
    expect(runtime.sent.map((sent) => sent.token).join("")).toContain("Which day works best for you?");
    expect(runtime.sent.at(-1)).toEqual({ token: "", last: true });
    expect(setup.world.handoffs).toEqual([]);
    expect(setup.logs.filter((entry) => entry.event === "voice.turn_holding")).toHaveLength(1);
    expect(session.snapshot().ending).toBeNull();
  });

  it("past the hard limit, gives the fixed handoff reply, records a handoff, writes nothing, and keeps the call open", async () => {
    const held = createHeldModel();
    const setup = createWorld({ model: held.model });
    const session = await startCall(setup);
    const runtime = setup.runtimes[0]!;
    const turn = say(runtime, "Please confirm my inspection, I have a question about the visit");
    await vi.waitFor(() => expect(held.calls()).toBe(1));
    setup.fake.advance(DEFAULT_CALL_TIMINGS.turnHardLimitMs);
    await turn;
    const spoken = runtime.sent.map((sent) => sent.token).join("");
    expect(runtime.sent[0]).toEqual({ token: SPOKEN.holding, last: true });
    expect(spoken).toContain(SPOKEN.failureStaying(OWN.firmName));
    expect(runtime.sent.at(-1)).toEqual({ token: "", last: true });
    expect(setup.world.handoffs).toMatchObject([{ reason: "technical", channel: "voice", appointmentId: OWN.appointmentId }]);
    expect(session.snapshot().ending).toBeNull();
    expect(setup.logs.find((entry) => entry.event === "voice.turn_too_slow")).toMatchObject({ stage: "hard_limit" });

    // The model answers late, asking to confirm. The core stops before the write.
    held.confirm();
    await vi.waitFor(() => expect(session.snapshot().turns).toBe(1));
    expect(setup.world.writes).toEqual([]);

    await (await finalStatus(setup, session)).text();
    await session.settled();
    expect(setup.callReceipts).toHaveLength(1);
    expect(setup.callReceipts[0]!.receipt.receiptOutcome).toBe("handed_to_person");
    expect(session.snapshot().flags).toContain("turn_too_slow");
  });

  it("when the model call fails, gives the fixed handoff reply and records a handoff", async () => {
    const held = createHeldModel();
    const setup = createWorld({ model: held.model });
    await startCall(setup);
    const runtime = setup.runtimes[0]!;
    const turn = say(runtime, "I have a question about the visit");
    await vi.waitFor(() => expect(held.calls()).toBe(1));
    held.fail();
    await turn;
    expect(runtime.sent.map((sent) => sent.token).join("")).toContain(SPOKEN.failureStaying(OWN.firmName));
    expect(setup.world.handoffs).toMatchObject([{ reason: "technical", channel: "voice" }]);
    expect(setup.world.writes).toEqual([]);
  });
});

describe("call state that survives a restart", () => {
  const confirmThenAsk: ScriptStep[] = [{ toolCalls: [{ name: "confirm_appointment", arguments: {} }] }, { text: "Which day works best for you?" }];

  it("reads the call back from storage, continues with its history, and writes one receipt for both halves", async () => {
    const scripted = createScriptedModel(confirmThenAsk);
    const setup = createWorld({ model: scripted.model });
    const first = await startCall(setup);
    await say(setup.runtimes[0]!, "Yes, please confirm it.");
    expect(setup.world.writes).toEqual([{ operation: "confirm", appointmentId: OWN.appointmentId }]);
    await vi.waitFor(async () => {
      const stored = readStoredCall(await setup.storage.get(STORED_CALL_KEY));
      expect(stored?.kind === "live" ? stored.totals.turns : 0).toBe(1);
    });
    const stored = readStoredCall(await setup.storage.get(STORED_CALL_KEY));
    // The stored token is a digest, never the token itself.
    expect(stored?.kind === "live" && stored.token?.digest).toHaveLength(32);
    expect(first.snapshot().restored).toBe(false);

    // The object is discarded with no chance to write anything else. A new
    // one is built from the same storage.
    const second = createCallSession(setup.dependencies);
    expect((await second.fetch(new Request("https://call-session/load"))).status).toBe(404);
    expect(second.snapshot()).toMatchObject({ restored: true, turns: 1, callSid: CALL_SID, firm: FIRM_A.slug, finalized: false });
    expect(second.snapshot().instanceId).not.toBe(first.snapshot().instanceId);

    // It goes on where the first one stopped: the model sees the earlier turn.
    await say(setup.runtimes[1]!, "Can I move it to another day?");
    const latest = scripted.requests.at(-1)!;
    const shown = latest.messages.map((message) => ("text" in message ? message.text : "")).join("\n");
    expect(shown).toContain("Yes, please confirm it.");
    expect(second.snapshot().turns).toBe(2);
    // The confirmation isn't made again.
    expect(setup.world.writes).toHaveLength(1);

    await (await finalStatus(setup, second)).text();
    await second.settled();
    expect(setup.callReceipts).toHaveLength(1);
    expect(setup.callReceipts[0]!.receipt).toMatchObject({ receiptOutcome: "confirmed", toolCalls: 1, appointmentId: OWN.appointmentId });
    expect(setup.callReceipts[0]!.receipt.inputTokens).toBe(200);

    // A third object reads a closed call: no number or history is left, and
    // a late status callback writes nothing more.
    const closed = await setup.storage.get(STORED_CALL_KEY);
    expect(JSON.stringify(closed)).not.toContain(OWN.phone);
    expect(readStoredCall(closed)).toMatchObject({ kind: "closed", receipt: "recorded" });
    const third = createCallSession(setup.dependencies);
    await (await finalStatus(setup, third)).text();
    await third.settled();
    expect(third.snapshot()).toMatchObject({ finalized: true, receipt: "recorded" });
    expect(setup.callReceipts).toHaveLength(1);
    const again = await setup.post(third, "/incoming-call", { fields: incomingFields(), publicHost: "voice.example.com" });
    expect(await again.text()).toContain("<Hangup/>");
  });

  it("never sends a receipt a second time when a restart came while it was being written", async () => {
    const scripted = createScriptedModel(confirmThenAsk);
    const storage = createMemoryCallStorage();
    const setup = createWorld({ model: scripted.model, storage });
    await startCall(setup);
    await say(setup.runtimes[0]!, "Yes, please confirm it.");
    await vi.waitFor(async () => {
      const stored = readStoredCall(await storage.get(STORED_CALL_KEY));
      expect(stored?.kind === "live" ? stored.totals.turns : 0).toBe(1);
    });
    // The record as it was when a write started and the object went away.
    const stored = readStoredCall(await storage.get(STORED_CALL_KEY));
    if (stored?.kind !== "live") throw new Error("expected a live call");
    await storage.put(STORED_CALL_KEY, { ...stored, receipt: "writing" });
    const restarted = createCallSession(setup.dependencies);
    await (await finalStatus(setup, restarted)).text();
    await restarted.settled();
    expect(restarted.snapshot().receipt).toBe("unknown");
    expect(setup.callReceipts).toEqual([]);
    expect(setup.logs.some((entry) => entry.event === "voice.records_failed" && entry["record"] === "receipt")).toBe(true);
  });
});

// The Conversation Configuration closes a voice conversation when the call
// ends (scripts/twilio/resource-bodies.ts, VOICE_STATUS_TIMEOUTS). So a call
// back gets a new Twilio conversation, and a call that reconnects after its
// object restarted can get a second one. What the app carries between calls
// is keyed on the firm and the caller's number, never on the conversation id.
describe("one Twilio conversation per call", () => {
  const confirmThenAsk: ScriptStep[] = [{ toolCalls: [{ name: "confirm_appointment", arguments: {} }] }, { text: "Which day works best for you?" }];

  it("records a second conversation id after a restart for the same firm and CallSid, and goes on with the call's history", async () => {
    const scripted = createScriptedModel(confirmThenAsk);
    const setup = createWorld({ model: scripted.model });
    await startCall(setup);
    await say(setup.runtimes[0]!, "Yes, please confirm it.");

    const restarted = createCallSession(setup.dependencies);
    expect((await restarted.fetch(new Request("https://call-session/load"))).status).toBe(404);
    const runtime = setup.runtimes[1]!;
    await runtime.handlers.messageReady!({ conversationId: "conv_conversation_fake0002", message: "Can I move it to another day?", session: runtime.session });

    expect(setup.records.conversations.map(({ conversationId, channel, callSid }) => ({ conversationId, channel, callSid }))).toEqual([
      { conversationId: CONVERSATION_ID, channel: "voice", callSid: CALL_SID },
      { conversationId: "conv_conversation_fake0002", channel: "voice", callSid: CALL_SID },
    ]);
    const shown = scripted.requests.at(-1)!.messages.map((message) => ("text" in message ? message.text : "")).join("\n");
    expect(shown).toContain("Yes, please confirm it.");
    expect(restarted.snapshot().turns).toBe(2);
    expect(setup.world.writes).toHaveLength(1);

    await (await finalStatus(setup, restarted)).text();
    await restarted.settled();
    expect(setup.callReceipts).toHaveLength(1);
  });

  it("records a call back from the same caller under its own conversation and CallSid, with the state the first call saved", async () => {
    const scripted = createScriptedModel([...confirmThenAsk, { text: "Which day works best for you?" }]);
    const setup = createWorld({ model: scripted.model });
    const first = await startCall(setup);
    await say(setup.runtimes[0]!, "Yes, please confirm it.");
    await (await finalStatus(setup, first)).text();
    await first.settled();
    expect(setup.records.states.get(OWN.phone)).toBeDefined();

    const secondCallSid = `CA${"2".repeat(32)}`;
    const second = createCallSession({ ...setup.dependencies, storage: createMemoryCallStorage() });
    const answer = await setup.post(second, "/incoming-call", { fields: { ...incomingFields(), CallSid: secondCallSid }, publicHost: "voice.example.com" });
    expect(await answer.text()).toContain("<ConversationRelay");
    const runtime = setup.runtimes[1]!;
    await runtime.handlers.messageReady!({ conversationId: "conv_conversation_fake0003", message: "Can I move it to another day?", session: runtime.session });

    expect(setup.records.conversations.map(({ conversationId, callSid }) => ({ conversationId, callSid }))).toEqual([
      { conversationId: CONVERSATION_ID, callSid: CALL_SID },
      { conversationId: "conv_conversation_fake0003", callSid: secondCallSid },
    ]);
    // The second call carried on from the state the first call saved for the
    // caller's number, whatever Twilio's conversation id.
    expect(setup.records.states.get(OWN.phone)?.turns).toBe(1);
    await (await setup.post(second, "/status-callback", { fields: { ...incomingFields(), CallSid: secondCallSid, CallStatus: "completed" }, firm: FIRM_A.slug })).text();
    await second.settled();
    expect(setup.records.states.get(OWN.phone)?.turns).toBe(2);
    expect(setup.callReceipts).toHaveLength(2);
  });
});

describe("the alarm for a call that gets no further callback", () => {
  const askOnly: ScriptStep[] = [{ text: "Which day works best for you?" }];
  const limit = storedCallLimitMs(DEFAULT_CALL_TIMINGS);

  /** A world whose call storage records the alarm on the world's fake clock. */
  const worldWithAlarmClock = () => {
    let fakeNow = (): number => 0;
    const storage = createMemoryCallStorage(() => NOW.getTime() + fakeNow());
    const setup = createWorld({ model: createScriptedModel(askOnly).model, storage });
    fakeNow = setup.fake.now;
    return { setup, storage };
  };

  /** A call with one turn that changed nothing, stored, and its storage. */
  const callWithOneTurn = async () => {
    const { setup, storage } = worldWithAlarmClock();
    const first = await startCall(setup);
    await say(setup.runtimes[0]!, "I have a question about the visit");
    await vi.waitFor(async () => {
      const stored = readStoredCall(await storage.get(STORED_CALL_KEY));
      expect(stored?.kind === "live" ? stored.totals.turns : 0).toBe(1);
    });
    return { setup, storage, first };
  };

  it("is set when the call is first stored and moves on with activity", async () => {
    const { setup, storage } = worldWithAlarmClock();
    expect(storage.alarmAtMs()).toBeNull();
    await startCall(setup);
    expect(storage.alarmAtMs()).toBe(NOW.getTime() + limit);
    setup.fake.advance(5_000);
    await say(setup.runtimes[0]!, "I have a question about the visit");
    await vi.waitFor(() => expect(storage.alarmAtMs()).toBe(NOW.getTime() + 5_000 + limit));
  });

  it("closes a restarted call once, as abandoned, with one receipt, and leaves no number in storage", async () => {
    const { setup, storage } = await callWithOneTurn();
    // The object restarts and Twilio never calls back. The new object wakes only for its alarm.
    const restarted = createCallSession(setup.dependencies);
    await restarted.alarm();
    expect(setup.callReceipts).toHaveLength(1);
    expect(setup.callReceipts[0]!.receipt).toMatchObject({ receiptOutcome: "abandoned", appointmentId: OWN.appointmentId });
    expect(restarted.snapshot()).toMatchObject({ ending: "abandoned", finalized: true, receipt: "recorded", restored: true });
    const closed = await storage.get(STORED_CALL_KEY);
    expect(readStoredCall(closed)).toEqual({ version: 1, kind: "closed", firm: FIRM_A.slug, callSid: CALL_SID, ending: "abandoned", receipt: "recorded" });
    expect(JSON.stringify(closed)).not.toContain(OWN.phone);
    expect(JSON.stringify(closed)).not.toContain(FIRM_A.policyholderPhone);
    expect(storage.alarmAtMs()).toBeNull();
    expect(setup.logs.find((entry) => entry.event === "voice.call_ending" && entry["reason"] === "abandoned")).toMatchObject({ call_status: "no_callback" });

    // Another alarm, a late status callback, and a third object write nothing more.
    await restarted.alarm();
    await (await finalStatus(setup, restarted)).text();
    const third = createCallSession(setup.dependencies);
    await third.alarm();
    await (await finalStatus(setup, third)).text();
    await third.settled();
    expect(setup.callReceipts).toHaveLength(1);
    expect(setup.logs.filter((entry) => entry.event === "voice.call_ended")).toHaveLength(1);
  });

  it("never double-writes a receipt when the alarm and the status callback arrive together", async () => {
    const { setup, first } = await callWithOneTurn();
    const status = finalStatus(setup, first);
    await Promise.all([first.alarm(), first.alarm(), status.then((response) => response.text())]);
    await first.settled();
    expect(setup.callReceipts).toHaveLength(1);
    expect(setup.logs.filter((entry) => entry.event === "voice.call_ended")).toHaveLength(1);
  });

  it("writes nothing for a call whose records were already written", async () => {
    const { setup, storage, first } = await callWithOneTurn();
    await (await finalStatus(setup, first)).text();
    await first.settled();
    expect(setup.callReceipts).toHaveLength(1);
    expect(storage.alarmAtMs()).toBeNull();
    await first.alarm();
    await createCallSession(setup.dependencies).alarm();
    expect(setup.callReceipts).toHaveLength(1);
  });

  it("keeps an ending the call already had", async () => {
    const { setup, storage } = await callWithOneTurn();
    const stored = readStoredCall(await storage.get(STORED_CALL_KEY));
    if (stored?.kind !== "live") throw new Error("expected a live call");
    await storage.put(STORED_CALL_KEY, { ...stored, ending: "silence" });
    await createCallSession(setup.dependencies).alarm();
    expect(readStoredCall(await storage.get(STORED_CALL_KEY))).toMatchObject({ kind: "closed", ending: "silence", receipt: "recorded" });
    expect(setup.callReceipts.map((entry) => entry.receipt.receiptOutcome)).toEqual(["no_action"]);
  });

  it("replaces a record it can't read back with the closed one, and logs the missing receipt", async () => {
    const { setup, storage } = await callWithOneTurn();
    // The firm no longer routes, so the call can't be restored.
    const unrouted = createCallSession({ ...setup.dependencies, routingTable: buildRoutingTable({}) });
    await unrouted.alarm();
    const closed = await storage.get(STORED_CALL_KEY);
    expect(readStoredCall(closed)).toEqual({ version: 1, kind: "closed", firm: FIRM_A.slug, callSid: CALL_SID, ending: "abandoned", receipt: "not_written" });
    expect(JSON.stringify(closed)).not.toContain(FIRM_A.policyholderPhone);
    expect(storage.alarmAtMs()).toBeNull();
    expect(setup.callReceipts).toEqual([]);
    expect(setup.logs.some((entry) => entry.event === "voice.records_failed" && entry["record"] === "receipt")).toBe(true);
    await unrouted.alarm();
    await createCallSession(setup.dependencies).alarm();
    expect(setup.callReceipts).toEqual([]);
  });
});

describe("the call status callback", () => {
  it("closes a call that never connected as abandoned, once, and ignores a status routed to another firm", async () => {
    const scripted = createScriptedModel([]);
    const setup = createWorld({ model: scripted.model });
    const session = await startCall(setup);
    const wrongFirm = await setup.post(session, "/status-callback", { fields: { ...incomingFields(), CallStatus: "no-answer" }, firm: "fernbrook" });
    expect(wrongFirm.status).toBe(200);
    expect(session.snapshot().finalized).toBe(false);
    expect(setup.logs.find((entry) => entry.event === "voice.routing_refused")).toMatchObject({ reason: "status_for_another_firm" });

    await (await finalStatus(setup, session, "no-answer")).text();
    await (await finalStatus(setup, session, "completed")).text();
    await session.settled();
    expect(session.snapshot()).toMatchObject({ ending: "abandoned", finalized: true, receipt: null });
    expect(setup.logs.filter((entry) => entry.event === "voice.call_ended")).toHaveLength(1);
  });

  it("records an abandoned receipt for a caller who hangs up while a turn that changes nothing is running", async () => {
    const held = createHeldModel();
    const setup = createWorld({ model: held.model });
    const session = await startCall(setup);
    const runtime = setup.runtimes[0]!;
    const turn = say(runtime, "I have a question about the visit");
    await vi.waitFor(() => expect(held.calls()).toBe(1));
    const status = finalStatus(setup, session, "completed");
    held.answer("Which day works best for you?");
    await (await status).text();
    await turn;
    await session.settled();
    expect(session.snapshot()).toMatchObject({ ending: "abandoned", receipt: "recorded" });
    expect(setup.callReceipts).toHaveLength(1);
    expect(setup.callReceipts[0]!.receipt.receiptOutcome).toBe("abandoned");
    expect(setup.world.writes).toEqual([]);
  });

  it("keeps the outcome of a call that confirmed before it was abandoned", async () => {
    const held = createHeldModel();
    const setup = createWorld({ model: held.model });
    const session = await startCall(setup);
    const runtime = setup.runtimes[0]!;
    const turn = say(runtime, "Please confirm my inspection, that time works for my family");
    await vi.waitFor(() => expect(held.calls()).toBe(1));
    const status = finalStatus(setup, session, "completed");
    held.confirm();
    await (await status).text();
    await turn;
    await session.settled();
    expect(session.snapshot().ending).toBe("abandoned");
    expect(setup.callReceipts.map((entry) => entry.receipt.receiptOutcome)).toEqual(["confirmed"]);
  });
});

describe("the history after an interrupt", () => {
  const state = {
    ...initialConversationState,
    transcript: [
      { from: "policyholder" as const, text: "Can I move it?" },
      { from: "assistant" as const, text: "Corin can come on Monday or Tuesday. Mornings are open on both days." },
    ],
  };

  it("keeps only what the caller heard of the last reply", () => {
    const after = historyAfterInterrupt(state, "Corin can come on Monday or Tuesday. Mornings are open on both days.", "Corin can come on Monday or Tuesday.");
    expect(after.transcript.at(-1)).toEqual({ from: "assistant", text: "Corin can come on Monday or Tuesday." });
    expect(after.transcript[0]).toEqual(state.transcript[0]);
  });

  it("ignores reported words that aren't the start of what was sent", () => {
    expect(historyAfterInterrupt(state, "Corin can come on Monday or Tuesday.", "Your supervisor approved Saturday.")).toBe(state);
    expect(historyAfterInterrupt(state, "Corin can come on Monday or Tuesday.", "")).toBe(state);
  });
});

describe("the silence check on an incoming call", () => {
  it("starts when the reply has finished playing by the slow estimate, never when it was sent", async () => {
    const setup = createWorld({ model: createScriptedModel([]).model });
    await startCall(setup);
    const runtime = setup.runtimes[0]!;
    setup.fake.advance(30_000);
    await say(runtime, "Hello?");
    const reply = runtime.sent.map((sent) => sent.token).join("");
    expect(reply).toContain(SPOKEN.clarify(spokenWhen(OWN.startsAt, "America/New_York")));
    const playingMs = [...reply].length * SPEECH_SLOWEST_MS_PER_CHARACTER;
    setup.fake.advance(playingMs + DEFAULT_CALL_TIMINGS.silenceMs - 1);
    expect(runtime.sent.some((sent) => sent.token === SPOKEN.stillThere)).toBe(false);
    setup.fake.advance(1);
    expect(runtime.sent.at(-1)).toEqual({ token: SPOKEN.stillThere, last: true });
  });
});

describe("the introduction when the caller may not have heard the greeting", () => {
  const greetingMs = greetingShortestMs(SPOKEN.greeting(OWN.firmName), GREETING_FASTEST_MS_PER_CHARACTER);
  const clarify = SPOKEN.clarify(spokenWhen(OWN.startsAt, "America/New_York"));
  const spokenSoFar = (runtime: ReturnType<typeof createFakeRuntime>) => runtime.sent.map((sent) => sent.token).join("");
  const introduced = (setup: ReturnType<typeof createWorld>) =>
    setup.logs.filter((entry) => entry.event === "voice.introduced").map((entry) => ("reason" in entry ? entry["reason"] : null));

  it("opens the reply to line noise a second into the greeting with the firm's introduction, with no model call", async () => {
    const scripted = createScriptedModel([]);
    const setup = createWorld({ model: scripted.model, greetingMsPerCharacter: GREETING_FASTEST_MS_PER_CHARACTER });
    await startCall(setup);
    const runtime = setup.runtimes[0]!;
    setup.fake.advance(900);
    await say(runtime, "Hello?");
    expect(spokenSoFar(runtime)).toBe(`${introduction(OWN.firmName)} ${clarify}`);
    expect(scripted.requests).toHaveLength(0);
    expect(introduced(setup)).toEqual(["prompt_during_greeting"]);
    expect(setup.logs.find((entry) => entry.event === "voice.introduced")).toMatchObject({ prompt_ms: 900 });

    // The next reply doesn't repeat it. The caller says it again once the
    // reply has played, so it isn't the same answer heard twice.
    setup.fake.advance(15_000);
    const before = runtime.sent.length;
    await say(runtime, "Hello?");
    expect(runtime.sent.slice(before).map((sent) => sent.token).join("")).toBe(clarify);
    expect(introduced(setup)).toEqual(["prompt_during_greeting"]);
  });

  it("opens any first reply with it when the prompt came before the greeting could have finished", async () => {
    const setup = createWorld({ model: createScriptedModel([{ toolCalls: [{ name: "confirm_appointment", arguments: {} }] }]).model, greetingMsPerCharacter: GREETING_FASTEST_MS_PER_CHARACTER });
    await startCall(setup);
    const runtime = setup.runtimes[0]!;
    setup.fake.advance(greetingMs - 1);
    await say(runtime, "Yes, please confirm it.");
    expect(setup.world.writes).toEqual([{ operation: "confirm", appointmentId: OWN.appointmentId }]);
    expect(spokenSoFar(runtime)).toMatch(new RegExp(`^${introduction(OWN.firmName)} One moment\\.\\s?Your inspection on .+ is confirmed\\.`));
    expect(spokenSoFar(runtime).split(introduction(OWN.firmName))).toHaveLength(2);
  });

  it("leaves a first reply that acts on the request alone once the greeting could have finished", async () => {
    const setup = createWorld({ model: createScriptedModel([{ toolCalls: [{ name: "confirm_appointment", arguments: {} }] }]).model, greetingMsPerCharacter: GREETING_FASTEST_MS_PER_CHARACTER });
    await startCall(setup);
    const runtime = setup.runtimes[0]!;
    setup.fake.advance(greetingMs);
    await say(runtime, "Yes, please confirm it.");
    expect(spokenSoFar(runtime)).not.toContain(introduction(OWN.firmName));
    expect(spokenSoFar(runtime)).toMatch(/Your inspection on .+ is confirmed\./);
    expect(introduced(setup)).toEqual([]);
  });

  it("doesn't introduce itself again in a clarifying first reply once the caller has heard the whole greeting", async () => {
    const setup = createWorld({ model: createScriptedModel([]).model, greetingMsPerCharacter: GREETING_FASTEST_MS_PER_CHARACTER });
    await startCall(setup);
    const runtime = setup.runtimes[0]!;
    setup.fake.advance(greetingMs + 5_000);
    await say(runtime, "Hello?");
    expect(spokenSoFar(runtime)).toBe(clarify);
    expect(introduced(setup)).toEqual([]);
  });

  it("puts it before the model's first streamed sentence when the prompt came during the greeting", async () => {
    const setup = createWorld({ model: createScriptedModel([{ text: "Which day works best for you?" }]).model, greetingMsPerCharacter: GREETING_FASTEST_MS_PER_CHARACTER });
    const session = await startCall(setup);
    const runtime = setup.runtimes[0]!;
    setup.fake.advance(500);
    await say(runtime, "I have a question about the visit");
    expect(spokenSoFar(runtime)).toBe(`${introduction(OWN.firmName)} Which day works best for you?`);
    expect(session.snapshot().spokenReplies).toEqual([`${introduction(OWN.firmName)} Which day works best for you?`]);
  });

  it("puts it on the holding line when that's the first thing said, and not again on the answer", async () => {
    const held = createHeldModel();
    const setup = createWorld({ model: held.model, greetingMsPerCharacter: GREETING_FASTEST_MS_PER_CHARACTER });
    await startCall(setup);
    const runtime = setup.runtimes[0]!;
    setup.fake.advance(500);
    const turn = say(runtime, "I have a question about the visit");
    await vi.waitFor(() => expect(held.calls()).toBe(1));
    setup.fake.advance(DEFAULT_CALL_TIMINGS.firstSentenceBudgetMs);
    expect(runtime.sent).toEqual([{ token: `${introduction(OWN.firmName)} ${SPOKEN.holding}`, last: true }]);
    held.answer("Which day works best for you?");
    await turn;
    expect(spokenSoFar(runtime).split(introduction(OWN.firmName))).toHaveLength(2);
    expect(spokenSoFar(runtime)).toContain("Which day works best for you?");
  });
});

describe("a call on the public demo line", () => {
  const confirmOnly: ScriptStep[] = [{ toolCalls: [{ name: "confirm_appointment", arguments: {} }] }];

  /** The world with the records' state calls counted. */
  const countedWorld = (sharedCaller: boolean, maxCallMs = DEFAULT_CALL_TIMINGS.maxCallMs) => {
    const setup = createWorld({ model: createScriptedModel(confirmOnly).model });
    const counts = { loads: 0, saves: 0 };
    const openFirm = setup.dependencies.openFirm;
    setup.dependencies.openFirm = async (route) => {
      const workspace = await openFirm(route);
      return {
        ...workspace,
        records: {
          ...workspace.records,
          loadState: async (phone) => {
            counts.loads += 1;
            return workspace.records.loadState(phone);
          },
          saveState: async (phone, state) => {
            counts.saves += 1;
            return workspace.records.saveState(phone, state);
          },
        },
      };
    };
    setup.dependencies.sharedCaller = sharedCaller;
    setup.dependencies.timings = { ...setup.dependencies.timings, maxCallMs };
    return { setup, counts };
  };

  it("starts fresh and stores no state, so one caller's conversation never reaches the next", async () => {
    const { setup, counts } = countedWorld(true);
    const session = await startCall(setup);
    await say(setup.runtimes[0]!, "Yes, please confirm it.");
    await (await finalStatus(setup, session)).text();
    await session.settled();
    expect(counts).toEqual({ loads: 0, saves: 0 });
    expect(session.snapshot()).toMatchObject({ turns: 1, stateSaved: false, receipt: "recorded" });
  });

  it("loads and stores state as before off the demo line", async () => {
    const { setup, counts } = countedWorld(false);
    const session = await startCall(setup);
    await say(setup.runtimes[0]!, "Yes, please confirm it.");
    await (await finalStatus(setup, session)).text();
    await session.settled();
    expect(counts).toEqual({ loads: 1, saves: 1 });
  });

  it("ends at the configured longest call with the time limit line", async () => {
    const { setup } = countedWorld(true, 120_000);
    const session = await startCall(setup);
    setup.fake.advance(119_000);
    expect(session.snapshot().ending).toBeNull();
    setup.fake.advance(1_000);
    expect(session.snapshot().ending).toBe("time_limit");
  });
});

it("asks on an incoming call before it confirms the visit, when the answer isn't a plain yes", async () => {
  const setup = createWorld({ model: createScriptedModel([{ toolCalls: [{ name: "confirm_appointment", arguments: {} }] }]).model });
  await startCall(setup);
  const runtime = setup.runtimes[0]!;
  const spoken = () => runtime.sent.map((sent) => sent.token).join("");
  await say(runtime, "When is my inspection?");
  setup.fake.advance(20_000);
  runtime.sent.length = 0;
  await say(runtime, "That's still work time for me.");
  expect(setup.world.writes).toEqual([]);
  expect(spoken()).toBe("Your inspection is on Wednesday, December 16th at 10 AM with Corin. Would you like me to confirm it?");
  setup.fake.advance(20_000);
  await say(runtime, "Yes, that still works.");
  expect(setup.world.writes).toMatchObject([{ operation: "confirm" }]);
});

describe("times that came by text", () => {
  const texted = ["2026-12-17T14:00:00.000Z", "2026-12-18T14:00:00.000Z", "2026-12-21T16:00:00.000Z"].map((startsAt, index) => ({ slotId: `slot-${index + 1}`, startsAt, endsAt: new Date(Date.parse(startsAt) + 7_200_000).toISOString() }));
  const spokenOf = (runtime: ReturnType<typeof createFakeRuntime>) => runtime.sent.map((sent) => sent.token).join("");

  it.each([["a list", undefined, "The second one."], ["a question", texted[1]!.startsAt, "Yes."]] as const)("are read back on a new call before anything is booked: %s", async (_what, asked, words) => {
    const setup = createWorld({ model: createScriptedModel([]).model });
    await setup.records.records.saveState(OWN.phone, {
      ...initialConversationState,
      turns: 1,
      appointmentId: OWN.appointmentId,
      offeredSlots: texted,
      ...(asked ? { asked, completedActions: [{ kind: "slots_listed", at: NOW.toISOString(), startsAts: [asked] }] } : {}),
    });
    await startCall(setup);
    const runtime = setup.runtimes[0]!;
    await say(runtime, words);
    expect(setup.world.writes).toEqual([]);
    expect(spokenOf(runtime)).toContain("That's Friday, December 18th at 9 AM. Should I book it?");
    setup.fake.advance(20_000);
    await say(runtime, "Yes.");
    expect(setup.world.writes).toMatchObject([{ operation: "reschedule", startsAt: texted[1]!.startsAt }]);
  });

  it("are said again after the visit, when the caller asks when it is", async () => {
    const setup = createWorld({ model: createScriptedModel([]).model });
    await setup.records.records.saveState(OWN.phone, { ...initialConversationState, turns: 1, appointmentId: OWN.appointmentId, offeredSlots: texted });
    await startCall(setup);
    const runtime = setup.runtimes[0]!;
    await say(runtime, "When is my inspection?");
    expect(spokenOf(runtime)).toMatch(/Your inspection is on Wednesday, December 16th at 10 AM with Corin\. Corin is free .* Which would you like\?$/);
    setup.fake.advance(60_000);
    await say(runtime, "The second one.");
    expect(setup.world.writes).toMatchObject([{ operation: "reschedule", startsAt: texted[1]!.startsAt }]);
  });
});

describe("a time that was taken since it was offered", () => {
  it("tells the caller, offers new times on the same call, and books the one they pick next", async () => {
    // Given the chance, this model would say the visit moved.
    const scripted = createScriptedModel([{ text: "You're good to go for Thursday at 8:00am." }]);
    const setup = createWorld({ model: scripted.model });
    const session = await startCall(setup);
    const runtime = setup.runtimes[0]!;
    const { reschedule } = setup.world.port;
    const spoken = () => runtime.sent.map((sent) => sent.token).join("");
    await say(runtime, "Can I move it to Thursday?");
    setup.fake.advance(30_000);
    setup.world.port.reschedule = async () => ({ kind: "slot_taken" });
    runtime.sent.length = 0;
    await say(runtime, "The first one, please.");
    expect(setup.world.writes).toEqual([]);
    expect(spoken()).toMatch(/^That time is no longer open\. Corin is free .+\. Which would you like\?$/);
    expect(session.snapshot().ending).toBeNull();

    setup.world.port.reschedule = reschedule;
    setup.fake.advance(20_000);
    runtime.sent.length = 0;
    await say(runtime, "The first one, please.");
    expect(setup.world.writes).toMatchObject([{ operation: "reschedule" }]);
    expect(spoken()).toContain("Your inspection is now on ");
    expect(scripted.requests).toHaveLength(0);
  });

  /** The caller picks a taken time, and the reply with the new list is ready to be cut short. */
  const newListOn = async (options: Parameters<typeof createWorld>[0]) => {
    const setup = createWorld(options);
    await startCall(setup);
    const runtime = setup.runtimes[0]!;
    const { reschedule } = setup.world.port;
    const spoken = () => runtime.sent.map((sent) => sent.token).join("").trim();
    await say(runtime, "Can I move it to Thursday?");
    setup.fake.advance(60_000);
    setup.world.port.reschedule = async () => ({ kind: "slot_taken" });
    runtime.sent.length = 0;
    await say(runtime, "The first one, please.");
    setup.world.port.reschedule = reschedule;
    const list = spoken();
    expect(list).toMatch(/^That time is no longer open\. Corin is free .* AM/);
    runtime.sent.length = 0;
    return { setup, runtime, spoken, list, offer: list.slice(list.indexOf("Corin")) };
  };
  /** A model that would book whatever number it can. */
  const eager = () => createScriptedModel([{ toolCalls: [{ name: "reschedule_appointment", arguments: { slot_id: "slot-2" } }] }, { text: "Which time works for you?" }]).model;
  /** The list's words up to the end of its first time. */
  const throughFirstTime = (list: string) => list.slice(0, list.search(/(AM|PM|noon)/) + 2);

  const READ_BACK = /^(?:One moment\.\s*)?That's Thursday, December 17th at (?:9 AM|10 AM|11 AM|noon)\. Should I book it\?$/;

  it.each(["Okay, the second one then.", "Yeah, the first one.", "Number two please", "The second one suits my sister"])("reads back a choice from a list cut off before its times, and books it after a yes: %s", async (answer) => {
    const { setup, runtime, spoken } = await newListOn({ model: eager() });
    runtime.handlers.interrupt!({ utteranceUntilInterrupt: "That time is no longer open. Corin" });
    await say(runtime, answer);
    expect(setup.world.writes).toEqual([]);
    expect(spoken()).toMatch(READ_BACK);
    setup.fake.advance(20_000);
    runtime.sent.length = 0;
    await say(runtime, "Yes, please.");
    expect(setup.world.writes).toMatchObject([{ operation: "reschedule" }]);
    // One question, and none after the yes but "anything else".
    expect(spoken()).toMatch(/^Your inspection is now on .+ with Corin\. Is there anything else I can help with\?$/);
  });

  it("books the time they heard at once, and reads back one they didn't", async () => {
    const heardOne = await newListOn({ model: eager() });
    heardOne.runtime.handlers.interrupt!({ utteranceUntilInterrupt: throughFirstTime(heardOne.list) });
    await say(heardOne.runtime, "The second one.");
    expect(heardOne.setup.world.writes).toEqual([]);
    expect(heardOne.spoken()).toMatch(READ_BACK);

    const again = await newListOn({ model: eager() });
    again.runtime.handlers.interrupt!({ utteranceUntilInterrupt: throughFirstTime(again.list) });
    await say(again.runtime, "The first one.");
    expect(again.setup.world.writes).toMatchObject([{ operation: "reschedule" }]);
  });

  it("treats an interrupt with no words, or with words that weren't sent, as nothing heard", async () => {
    for (const report of [{}, { utteranceUntilInterrupt: "" }, { utteranceUntilInterrupt: "Something else entirely" }]) {
      const { setup, runtime, spoken } = await newListOn({ model: eager() });
      runtime.handlers.interrupt!(report);
      await say(runtime, "The second one.");
      expect(setup.world.writes).toEqual([]);
      expect(spoken()).toMatch(READ_BACK);
    }
  });

  it("still reads an unheard time back after a turn about something else", async () => {
    const { setup, runtime, spoken } = await newListOn({ model: createScriptedModel([{ text: "What would you like to know?" }]).model });
    runtime.handlers.interrupt!({ utteranceUntilInterrupt: "That time is no longer open." });
    await say(runtime, "I have a question about the visit");
    setup.fake.advance(60_000);
    runtime.sent.length = 0;
    await say(runtime, "The second one.");
    expect(setup.world.writes).toEqual([]);
    expect(spoken()).toMatch(READ_BACK);
  });

  it("counts the whole list as heard when the unheard rest is said after the same answer is heard twice", async () => {
    const { setup, runtime, spoken } = await newListOn({ model: eager() });
    runtime.handlers.interrupt!({ utteranceUntilInterrupt: "That time is no" });
    await say(runtime, "The first one, please.");
    expect(setup.world.writes).toEqual([]);
    expect(spoken()).toContain("Corin is free");
    setup.fake.advance(60_000);
    await say(runtime, "The second one.");
    expect(setup.world.writes).toMatchObject([{ operation: "reschedule" }]);
  });
});

describe("what the caller surely heard, with no report of an interrupt", () => {
  const LIST = "Corin is free Thursday at 8 AM or 9 AM, or Friday at 8 AM. Which would you like?";
  const MS = SPEECH_SLOWEST_MS_PER_CHARACTER;

  /** The list was said, and the caller has talked over nothing yet. */
  const listOn = async (model: LanguageModel = createScriptedModel([{ text: "Which day works?" }]).model) => {
    const setup = createWorld({ model });
    const session = await startCall(setup);
    const runtime = setup.runtimes[0]!;
    const spoken = () => runtime.sent.map((sent) => sent.token).join("").trim();
    setup.fake.advance(20_000);
    await say(runtime, "Can I move it to Thursday?");
    expect(spoken()).toBe(LIST);
    runtime.sent.length = 0;
    return { setup, session, runtime, spoken };
  };
  /** When an answer arrives if the caller began it once the words up to `end` were said at the slowest rate. */
  const arrivesAfter = (end: string, answer: string) => (LIST.indexOf(end) + end.length + answer.length) * MS + END_OF_SPEECH_MS;

  it("books at once from a list heard to its last time", async () => {
    const { setup, runtime } = await listOn();
    setup.fake.advance(arrivesAfter("Friday at 8 AM", "The second one."));
    await say(runtime, "The second one.");
    expect(setup.world.writes).toMatchObject([{ operation: "reschedule", startsAt: "2026-12-17T14:00:00.000Z" }]);
  });

  it("never books a time they can't have heard when they began to talk, whenever the words arrive", async () => {
    const ends = [0, LIST.indexOf("8 AM") + 4, LIST.indexOf("9 AM") + 4, LIST.indexOf("Friday at 8 AM") + 14];
    for (const [index, answer] of ["The first one.", "The second one.", "The third one."].entries()) {
      for (let began = 0; began < ends[index + 1]!; began += 4) {
        const { setup, runtime, spoken } = await listOn();
        setup.fake.advance((began + answer.length) * MS + END_OF_SPEECH_MS);
        await say(runtime, answer);
        expect(setup.world.writes, `${answer} after ${began} characters`).toEqual([]);
        expect(spoken()).toMatch(/^That's .+\. Should I book it\?$/);
      }
    }
  });

  it("isn't fooled by an interrupt reported after the answer", async () => {
    const { setup, runtime, spoken } = await listOn();
    setup.fake.advance(2_000);
    await say(runtime, "The third one.");
    runtime.handlers.interrupt!({ utteranceUntilInterrupt: "Corin is free" });
    expect(setup.world.writes).toEqual([]);
    expect(spoken()).toMatch(/Should I book it\?$/);
    // The late report says nothing of the read-back was heard, so a yes gets it once more.
    runtime.sent.length = 0;
    setup.fake.advance(20_000);
    await say(runtime, "Yes.");
    expect(setup.world.writes).toEqual([]);
    expect(spoken()).toMatch(/Should I book it\?$/);
    setup.fake.advance(20_000);
    await say(runtime, "Yes.");
    expect(setup.world.writes).toMatchObject([{ operation: "reschedule", startsAt: "2026-12-18T13:00:00.000Z" }]);
  });

  it("books from a list heard in full when they talk over \"Are you still there?\"", async () => {
    const { setup, runtime, spoken } = await listOn();
    setup.fake.advance(LIST.length * MS + DEFAULT_CALL_TIMINGS.silenceMs);
    expect(spoken()).toMatch(/Are you still there\?/);
    runtime.handlers.interrupt!({ utteranceUntilInterrupt: "Are you still" });
    await say(runtime, "The second one.");
    expect(setup.world.writes).toMatchObject([{ operation: "reschedule", startsAt: "2026-12-17T14:00:00.000Z" }]);
    expect(spoken()).toContain("Your inspection is now on Thursday");
  });

  const QUESTION = "That's Friday, December 18th at 8 AM. Should I book it?";

  it.each(["Yes.", "Yes, please.", "Yeah, go ahead and book it."])("asks once, and books on a quick yes at any usual voice speed: %s", async (yes) => {
    // Voices on a real call read 16 to 20 characters a second. The caller answers 0.2 seconds after the question.
    for (const voice of [50, 55, 62]) {
      const { setup, runtime, spoken } = await listOn();
      setup.fake.advance(10_000);
      await say(runtime, "What about Friday?");
      expect(spoken()).toBe(QUESTION);
      setup.fake.advance(QUESTION.length * voice + 200 + yes.length * 60 + 600);
      await say(runtime, yes);
      expect(setup.world.writes, `at ${voice} ms a character`).toMatchObject([{ operation: "reschedule", startsAt: "2026-12-18T13:00:00.000Z" }]);
    }
  });

  it("asks again when the yes arrives before the time was said", async () => {
    const { setup, runtime, spoken } = await listOn();
    setup.fake.advance(10_000);
    await say(runtime, "What about Friday?");
    setup.fake.advance(2_000);
    runtime.sent.length = 0;
    await say(runtime, "Yes.");
    expect(setup.world.writes).toEqual([]);
    expect(spoken()).toBe(QUESTION);
  });

  it("doesn't take a yes to \"Are you still there?\" as a yes to the time read back", async () => {
    const { setup, runtime, spoken } = await listOn();
    setup.fake.advance(10_000);
    await say(runtime, "What about Friday?");
    expect(spoken()).toBe("That's Friday, December 18th at 8 AM. Should I book it?");
    setup.fake.advance(60 * MS + DEFAULT_CALL_TIMINGS.silenceMs);
    expect(spoken()).toMatch(/Are you still there\?/);
    setup.fake.advance(8_000);
    runtime.sent.length = 0;
    await say(runtime, "Yes.");
    expect(setup.world.writes).toEqual([]);
    expect(spoken()).toBe("That's Friday, December 18th at 8 AM. Should I book it?");
  });

  it("reads back a time picked after a restart, since nothing says what was heard before it", async () => {
    const { setup } = await listOn();
    await vi.waitFor(async () => {
      const stored = readStoredCall(await setup.storage.get(STORED_CALL_KEY));
      expect(stored?.kind === "live" ? stored.totals.turns : 0).toBe(1);
    });
    setup.fake.advance(20_000);
    const second = createCallSession(setup.dependencies);
    await second.fetch(new Request("https://call-session/load"));
    const runtime = setup.runtimes[1]!;
    await say(runtime, "The second one.");
    expect(setup.world.writes).toEqual([]);
    expect(runtime.sent.map((sent) => sent.token).join("")).toBe("That's Thursday, December 17th at 9 AM. Should I book it?");
    setup.fake.advance(20_000);
    await say(runtime, "Yes.");
    expect(setup.world.writes).toMatchObject([{ operation: "reschedule", startsAt: "2026-12-17T14:00:00.000Z" }]);
  });

  it("asks again when a turn past the time limit came between the question and the yes", async () => {
    const held = createHeldModel();
    const { setup, runtime, spoken } = await listOn(held.model);
    setup.fake.advance(10_000);
    await say(runtime, "What about Friday?");
    setup.fake.advance(10_000);
    const slow = say(runtime, "I have a question about the visit");
    await vi.waitFor(() => expect(held.calls()).toBe(1));
    setup.fake.advance(DEFAULT_CALL_TIMINGS.turnHardLimitMs);
    await slow;
    setup.fake.advance(18_000);
    runtime.sent.length = 0;
    await say(runtime, "Okay.");
    expect(setup.world.writes).toEqual([]);
    expect(spoken()).toBe("That's Friday, December 18th at 8 AM. Should I book it?");
  });

  it("keeps for a later text only the times the caller surely heard, and no open question", async () => {
    const { setup, session, runtime } = await listOn();
    runtime.handlers.interrupt!({ utteranceUntilInterrupt: "Corin is free Thursday at 8 AM" });
    await say(runtime, "What about Friday?");
    await (await finalStatus(setup, session)).text();
    await session.settled();
    const [saved] = [...setup.records.states.values()];
    expect(saved?.offered_slots.map((slot) => slot.starts_at)).toEqual(["2026-12-17T13:00:00.000Z"]);
    expect(saved?.completed_actions.filter((action) => action.kind === "slots_listed" && action.starts_ats.length === 1)).toEqual([]);
  });

  it.each(["One second.", "One second, please.", "Hold on.", "Just a second please"])("waits when asked to, and books nothing: %s", async (words) => {
    const { setup, runtime, spoken } = await listOn();
    setup.fake.advance(10_000);
    await say(runtime, words);
    expect(setup.world.writes).toEqual([]);
    expect(spoken()).toBe("Of course. Take your time.");
    setup.fake.advance(5_000);
    await say(runtime, "The second one.");
    expect(setup.world.writes).toMatchObject([{ operation: "reschedule", startsAt: "2026-12-17T14:00:00.000Z" }]);
  });
});
