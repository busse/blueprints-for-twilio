// The first real reminder call, on December 11, 2026, replayed against the
// call session on a fake clock. The person who answered said five things,
// and Twilio's record of the call has each one with the time it ended. The
// call confirmed the visit and ended itself, but on the way it apologized
// and repeated its introduction after "Hello?", asked "Are you still
// there?" over its own words, read a second "yes" as a new turn that cut the
// visit question off, and closed with "Thank you for calling".
//
// The replay plays Twilio's side with a small fake phone: it plays each line
// at the rate the record shows, the opening can't be interrupted (it's the
// welcome greeting), and a caller who starts talking over any other line
// interrupts it, with the words heard so far, as Conversation Relay does.
// No request leaves the test, and no call is placed.
import { describe, expect, it } from "vitest";

import { createMemoryPort } from "../../../src/agent/memory-port";
import type { LanguageModel } from "../../../src/agent/model";
import { createRuleBasedModel } from "../../../src/agent/rule-based-model";
import { createMemoryRecords } from "../../../src/channels/sms/memory-records";
import { buildRoutingTable } from "../../../src/channels/sms/routing";
import type { VoiceRuntime } from "../../../src/channels/voice/agent-connect";
import { createCallSession, DEFAULT_CALL_TIMINGS, type CallSessionDependencies, type VoiceLogEntry } from "../../../src/channels/voice/call-session";
import { createMemoryCallStorage } from "../../../src/channels/voice/call-store";
import { SPEECH_SLOWEST_MS_PER_CHARACTER } from "../../../src/channels/voice/playback";
import { SPOKEN, spokenWhen } from "../../../src/channels/voice/spoken-replies";
import type { Scheduler } from "../../../src/channels/voice/turn-watch";
import { outboundOpening, outboundStillThere, outboundVisitQuestion, outboundVisitQuestionAgain, outboundWhoIsCalling } from "../../../src/reminders/outbound-conversation";
import { OWN, otherFirm, ownFirm } from "../../agent/fixtures";
import { BINDINGS, FAKE_ACCOUNT_SID, FIRM_A } from "../../sms/firms";

const CALL_SID = `CA${"e".repeat(32)}`;
const CONVERSATION_ID = "conv_conversation_firstcall01";
const REMINDER_ID = "33333333-0000-4000-8000-000000000065";
const NAME = "Avery Lindqvist";

/** When the call was answered: 2:06:48pm Eastern on December 11, 2026, three seconds before the first "Hello?" ended. */
const ANSWERED_AT = Date.parse("2026-12-11T19:06:48.000Z");

/** "2:07:14" as milliseconds after the call was answered. */
const at = (clock: string): number => {
  const [hour, minute, second] = clock.split(":").map(Number) as [number, number, number];
  return ((hour + 12 - 14) * 3600 + (minute - 6) * 60 + (second - 48)) * 1000;
};

/** What the person said, from the record, with the time each one ended. */
const FIRST_CALL: readonly { ended: string; says: string }[] = [
  { ended: "2:06:51", says: "Hello?" },
  { ended: "2:07:14", says: "Yes." },
  { ended: "2:07:15", says: "Yes." },
  { ended: "2:07:28", says: "Can you just confirm it for me?" },
  { ended: "2:07:40", says: "No. I'm good." },
];

/**
 * The rate the record shows the voice speaking: the old 163-character
 * opening played in about 10 seconds, and the 178-character repeat in about
 * 9. 60 milliseconds a character is in between.
 */
const PHONE_MS_PER_CHARACTER = 60;

/** How long before a prompt arrives the person started saying it, which is when Conversation Relay interrupts. */
const SPEECH_LEAD_MS = 500;

type Played = { text: string; startMs: number; endMs: number; interruptible: boolean; cutAtMs: number | null };

/**
 * The person's phone. Each line plays after the one before it. A caller
 * who starts talking over an interruptible line stops it and everything
 * queued after it, and hears the words played so far.
 */
const createPhone = () => {
  const played: Played[] = [];
  const queue = (text: string, nowMs: number, interruptible: boolean) => {
    const previous = played.at(-1);
    const startMs = Math.max(nowMs, previous ? (previous.cutAtMs ?? previous.endMs) : nowMs);
    played.push({ text, startMs, endMs: startMs + [...text].length * PHONE_MS_PER_CHARACTER, interruptible, cutAtMs: null });
  };
  const playingAt = (nowMs: number): Played | null =>
    played.find((line) => line.startMs <= nowMs && nowMs < (line.cutAtMs ?? line.endMs)) ?? null;
  /** The caller starts talking. Returns the words heard of the line it cut off, or null when nothing was cut. */
  const talkOver = (nowMs: number): string | null => {
    const playing = playingAt(nowMs);
    if (!playing || !playing.interruptible) return null;
    for (const line of played) if ((line.cutAtMs ?? line.endMs) > nowMs) line.cutAtMs = Math.max(nowMs, line.startMs);
    const characters = Math.floor((nowMs - playing.startMs) / PHONE_MS_PER_CHARACTER);
    const spoken = playing.text.slice(0, characters);
    // Only whole words count as heard.
    return /\s/.test(playing.text[characters] ?? " ") ? spoken.trim() : spoken.replace(/\S*$/, "").trim();
  };
  return { played, queue, playingAt, talkOver };
};

const createFakeScheduler = (start: number) => {
  let nowMs = start;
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
  const advanceTo = (target: number) => {
    for (;;) {
      const due = timers.filter((timer) => !timer.cancelled && timer.at <= target).sort((left, right) => left.at - right.at || left.id - right.id)[0];
      if (!due) break;
      due.cancelled = true;
      nowMs = due.at;
      due.callback();
    }
    nowMs = Math.max(nowMs, target);
  };
  return { scheduler, advanceTo, now: () => nowMs };
};

type MessageReady = (input: { conversationId: string; message: string; session: { pendingHandoffData?: unknown } }) => Promise<unknown>;

const createWorld = (options: { model: LanguageModel }) => {
  const fake = createFakeScheduler(ANSWERED_AT);
  const clock = () => new Date(fake.now());
  const phone = createPhone();
  const said: { atMs: number; text: string }[] = [];
  const handlers: { messageReady?: MessageReady; interrupt?: (input: { utteranceUntilInterrupt?: string }) => void } = {};
  const session = { pendingHandoffData: undefined as unknown };
  const speak = (text: string, interruptible: boolean) => {
    said.push({ atMs: fake.now() - ANSWERED_AT, text });
    phone.queue(text, fake.now(), interruptible);
  };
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
      // The opening is the welcome greeting, which nothing the caller says can stop.
      handleIncomingCall: async (_request: unknown, input: { hostTwimlOptions: { welcomeGreeting: string } }) => {
        speak(input.hostTwimlOptions.welcomeGreeting, false);
        return "<Response><Connect><ConversationRelay/></Connect></Response>";
      },
      handleTwilioProviderCallback: async () => undefined,
      handleCallStatusEvent: async () => ({ content: "", status: 200, contentType: "text/plain" }),
      // As the SDK does, the end message pending on the session goes out after the reply.
      sendResponse: async (_conversationId: string, text: string) => {
        speak(text, true);
        session.pendingHandoffData = undefined;
      },
      sendStreamingResponse: async (_conversationId: string, tokens: AsyncIterable<string>) => {
        let reply = "";
        for await (const token of tokens) reply += token;
        speak(reply, true);
        session.pendingHandoffData = undefined;
      },
    },
  };
  const world = createMemoryPort({ firms: [ownFirm(), otherFirm()], boundFirmId: FIRM_A.firmId, clock });
  const records = createMemoryRecords({ firmId: FIRM_A.firmId, policyholderPhones: [OWN.phone], clock });
  const outcomes: string[] = [];
  const logs: VoiceLogEntry[] = [];
  const dependencies: CallSessionDependencies = {
    accountSid: FAKE_ACCOUNT_SID,
    routingTable: buildRoutingTable(BINDINGS),
    openFirm: async () => ({
      firmId: FIRM_A.firmId,
      firmName: OWN.firmName,
      port: world.port,
      records: records.records,
      recordCallReceipt: async () => "recorded",
      reminders: {
        answered: async () => ({ phone: OWN.phone, fullName: NAME }),
        outcome: async (_reminderId, _callSid, outcome) => {
          outcomes.push(outcome);
          return outcomes.length === 1 ? "recorded" : "already";
        },
        visit: async () => {
          const lookup = await world.port.loadContext({ firmId: FIRM_A.firmId, senderPhone: OWN.phone, now: clock() });
          if (lookup.kind !== "found") return null;
          return { startsAt: lookup.context.appointment.startsAt, adjusterName: lookup.context.appointment.adjusterName, timeZone: lookup.context.firm.timeZone };
        },
      },
    }),
    createRuntime: async () => runtime as unknown as VoiceRuntime,
    models: () => ({ model: options.model }),
    clock,
    log: (entry) => logs.push(entry),
    // The speaking rates are the real defaults. Only the settle window is
    // off, because it waits on a real timer.
    timings: { ...DEFAULT_CALL_TIMINGS, settleMs: 0, tokenPacingMs: 0 },
    storage: createMemoryCallStorage(),
    scheduler: fake.scheduler,
  };
  return { fake, phone, said, handlers, session, world, outcomes, logs, dependencies };
};

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/** Answers the call, then plays each utterance at its time: the interrupt when the person starts talking, the prompt when they finish. */
const replay = async (setup: ReturnType<typeof createWorld>, utterances: readonly { ended: string; says: string }[], hangUpAfterMs = 15_000) => {
  const session = createCallSession(setup.dependencies);
  const response = await session.fetch(
    new Request("https://call-session/incoming-call", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        fields: { AccountSid: FAKE_ACCOUNT_SID, CallSid: CALL_SID, CallStatus: "in-progress", Direction: "outbound-api", From: FIRM_A.number, To: OWN.phone, AnsweredBy: "human" },
        publicHost: "voice.example.com",
        outbound: { reminderId: REMINDER_ID },
      }),
    }),
  );
  expect(await response.text()).toContain("<ConversationRelay");
  for (const utterance of utterances) {
    const endedMs = ANSWERED_AT + at(utterance.ended);
    setup.fake.advanceTo(endedMs - SPEECH_LEAD_MS);
    await settle();
    const heard = setup.phone.talkOver(setup.fake.now());
    if (heard !== null) setup.handlers.interrupt!({ utteranceUntilInterrupt: heard });
    setup.fake.advanceTo(endedMs);
    await setup.handlers.messageReady!({ conversationId: CONVERSATION_ID, message: utterance.says, session: setup.session });
    await settle();
  }
  setup.fake.advanceTo(setup.fake.now() + hangUpAfterMs);
  await settle();
  return session;
};

const when = spokenWhen(OWN.startsAt, "America/New_York");
const visitQuestion = outboundVisitQuestion(when, "Corin");
const visitQuestionAgain = outboundVisitQuestionAgain(when, "Corin");

describe("the first real reminder call, replayed", () => {
  it("says one short introduction, never apologizes, asks the cut-off visit question again, confirms, and closes as a call the firm placed", async () => {
    const setup = createWorld({ model: createRuleBasedModel() });
    const session = await replay(setup, FIRST_CALL);
    const lines = setup.said.map((line) => line.text);

    expect(lines).toEqual([
      // One breath, and the only introduction on the call.
      outboundOpening(OWN.firmName, NAME),
      // "Hello?" over the opening was dropped. "Yes." confirmed who answered.
      visitQuestion,
      // The second "Yes." cut the visit question off after "Thank you. I".
      // It isn't a turn: the question is asked again, in code.
      visitQuestionAgain,
      // "Can you just confirm it for me?"
      SPOKEN.acknowledgement,
      SPOKEN.confirmed(when),
      // "No. I'm good."
      SPOKEN.outboundClosing(OWN.firmName),
    ]);
    expect(lines.filter((line) => line.includes("automated assistant"))).toHaveLength(1);
    for (const line of lines) expect(line).not.toMatch(/sorry|still there|thank you for calling/i);

    // The second "Yes." interrupted the visit question, and nothing the model saw came from it.
    expect(setup.logs.filter((entry) => entry.event === "voice.prompt_dropped")).toMatchObject([{ reason: "pickup_greeting" }]);
    expect(setup.logs.filter((entry) => entry.event === "voice.asked_again")).toMatchObject([{ question: "visit", repeats: 1 }]);
    const turns = setup.logs.filter((entry) => entry.event === "voice.turn_done");
    expect(turns.map((entry) => entry.outcome)).toEqual(["confirmed", "no_action"]);
    expect(turns.flatMap((entry) => String((entry as Record<string, unknown>)["flags"]).split(","))).not.toContain("reply_replaced");

    // The visit question was heard: the one asked again played to its end before the person spoke.
    const again = setup.phone.played.find((line) => line.text === visitQuestionAgain)!;
    expect(again.cutAtMs).toBeNull();
    expect(again.endMs).toBeLessThan(ANSWERED_AT + at("2:07:28") - SPEECH_LEAD_MS);

    expect(setup.world.writes).toEqual([{ operation: "confirm", appointmentId: OWN.appointmentId }]);
    expect(setup.outcomes).toEqual(["answered"]);
    expect(session.snapshot()).toMatchObject({ ending: "nothing_else", outbound: { stage: "conversation", outcome: "answered" } });
  });

  it("never names the visit to a second \"Yes?\" that cuts off the who-is-calling line", async () => {
    const setup = createWorld({ model: createRuleBasedModel() });
    await replay(setup, [{ ended: "2:07:00", says: "Yes?" }, { ended: "2:07:01", says: "Yes?" }], 0);
    const lines = setup.said.map((line) => line.text);
    expect(lines).toEqual([outboundOpening(OWN.firmName, NAME), outboundWhoIsCalling(OWN.firmName, NAME), outboundWhoIsCalling(OWN.firmName, NAME)]);
    expect(setup.outcomes).toEqual([]);
  });

  it("confirms a plain yes to the visit question in code, with no model call", async () => {
    const unreachable: LanguageModel = async () => {
      throw new Error("a model was called");
    };
    const setup = createWorld({ model: unreachable });
    const plainYes = FIRST_CALL.map((utterance, index) => (index === 3 ? { ...utterance, says: "Yes." } : utterance));
    await replay(setup, plainYes);
    expect(setup.said.map((line) => line.text)).toEqual([
      outboundOpening(OWN.firmName, NAME),
      visitQuestion,
      visitQuestionAgain,
      SPOKEN.confirmed(when),
      SPOKEN.outboundClosing(OWN.firmName),
    ]);
    expect(setup.world.writes).toEqual([{ operation: "confirm", appointmentId: OWN.appointmentId }]);
  });

  it("never says anything while its own words are still playing, at the rate the record shows", async () => {
    const setup = createWorld({ model: createRuleBasedModel() });
    await replay(setup, FIRST_CALL);
    for (const line of setup.phone.played) {
      const earlier = setup.phone.played.filter((other) => other !== line && other.startMs < line.startMs);
      // A line queued behind another one is a reply following its own acknowledgement. No line starts over another.
      for (const other of earlier) expect(line.startMs, line.text).toBeGreaterThanOrEqual(other.cutAtMs ?? other.endMs);
    }
  });
});

describe("the silence check", () => {
  it("on a reminder call, waits for the opening to finish playing before it starts counting", async () => {
    const setup = createWorld({ model: createRuleBasedModel() });
    // "Hello?" a second in arms the check, and is dropped.
    await replay(setup, [{ ended: "2:06:49", says: "Hello?" }], 0);
    const opening = outboundOpening(OWN.firmName, NAME);
    const stillThereAt = ANSWERED_AT + [...opening].length * SPEECH_SLOWEST_MS_PER_CHARACTER + DEFAULT_CALL_TIMINGS.silenceMs;
    setup.fake.advanceTo(stillThereAt - 1);
    expect(setup.said.map((line) => line.text)).toEqual([opening]);
    setup.fake.advanceTo(stillThereAt);
    expect(setup.said.map((line) => line.text)).toEqual([opening, outboundStillThere(NAME)]);
    // The opening had finished playing long before.
    expect(setup.phone.playingAt(stillThereAt - 1)).toBeNull();
  });

  it("after a reply, waits for the reply to finish playing, and starts again when more is said", async () => {
    const setup = createWorld({ model: createRuleBasedModel() });
    await replay(setup, [{ ended: "2:07:00", says: "Yes, this is Avery." }], 0);
    const question = setup.said.at(-1)!;
    expect(question.text).toBe(visitQuestion);
    const sentAt = ANSWERED_AT + question.atMs;
    const stillThereAt = sentAt + [...visitQuestion].length * SPEECH_SLOWEST_MS_PER_CHARACTER + DEFAULT_CALL_TIMINGS.silenceMs;
    setup.fake.advanceTo(stillThereAt - 1);
    expect(setup.said).toHaveLength(2);
    setup.fake.advanceTo(stillThereAt);
    expect(setup.said.at(-1)!.text).toBe(SPOKEN.stillThere);
  });
});
