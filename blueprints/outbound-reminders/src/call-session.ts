// One reminder call, held in one Durable Object named by its CallSid. The
// class in worker.ts is a shell around createCallSession. Carried from the
// Agent Connect on Workers blueprint's call object, with the working demo's
// reminder gate in front of the conversation.
//
// The order is the design:
//
// 1. Answered: the database must agree that this reminder is being placed
//    on this call, to this number (reminder_call_answered), before the call
//    says anything. It returns the customer's name and nothing about the
//    visit. The greeting asks for the customer by name.
// 2. Identity: each answer goes to identity-check.ts, which is code. No
//    model runs and the call holds no visit detail yet.
// 3. Confirmed: the call records the outcome "answered", and only then
//    reads the visit (reminder_visit), which the database refuses before
//    that outcome is on record. The visit question is the first line that
//    names it. It must be heard before anything else happens: an answer
//    that cut it off (a second "yes", say) is dropped, and the question is
//    asked again, at most twice. After that, a yes still counts only when it
//    came after the time it answers was read out.
// 4. Conversation: each answer is a turn of rescheduling.ts, with its tools
//    bound to that visit, and with how much of the last line was heard
//    (heard.ts). An answer that may have cut the line off waits a moment for
//    Conversation Relay's report, which can come after it.
//
// "Stop calling me" at any point opts the number out of calls in code, and
// the call ends. The socket is accepted with accept(), so the object stays
// awake for the whole call, as in the platform blueprint.

import { twiMLRequestFromForm, type ConversationId, type ConversationSession, type PendingHandoffData } from "twilio-agent-connect";

import { createVoiceRuntime, VOICE_ACTION_PATH, VOICE_SOCKET_PATH, type VoiceRuntime } from "./agent-connect";
import { spokenNumber } from "./call-back";
import { checkCallToken, createCallToken, digestOf, TOKEN_LIFETIME_MILLISECONDS, type IssuedToken } from "./call-token";
import { isRefusal, type Database } from "./database";
import { hasHeard, isReportAbout, lettersOf, mayHaveCutOff, whatWasHeard, type SaidLine } from "./heard";
import { FASTEST_MS_PER_CHARACTER, identityStep, initialIdentityGate, openingMoment, outboundOpening, type GateOutcome, type IdentityGate } from "./identity-check";
import { createNodeStyleSocket } from "./node-style-socket";
import { isSpokenOptOut, spokenOptOutReply } from "./opt-out";
import { callBackNumberOf } from "./ports";
import { giveUp, isPlainYes, MAX_CUT_SHORT, NO_VISIT, plainlyConfirms, rescheduleTurn, visitQuestion, visitQuestionAgain, type ConversationState, type IntentModel, type Visit, type VisitTools } from "./rescheduling";

/** The longest a call may run. The object is billed while it's awake, so a forgotten call ends. */
export const MAX_CALL_MILLISECONDS = 10 * 60_000;
const CLOSE_GRACE_MILLISECONDS = 10_000;
const MAX_FAILED_TOKEN_CHECKS = 5;
/** How long to wait for an interrupt's report when the answer it's about came first. */
const LATE_REPORT_MILLISECONDS = 250;

export const REFUSAL = "Sorry, this call cannot continue right now. Goodbye.";
/** Said when a turn fails. Nothing tells a person to call the customer, so it doesn't say that one will. The turn may have failed after a change was saved, so it doesn't say where the visit stands. */
const failureLine = (callBackNumber: string): string => `Sorry, I cannot finish that right now. Please call us at ${spokenNumber(callBackNumber)} to check your visit. Goodbye.`;
const TIME_LIMIT_LINE = "This call has reached its time limit. Goodbye.";

/** What the Worker sends when Twilio asks for the answered call's TwiML. */
export type AnsweredEnvelope = { fields: Record<string, string>; publicHost: string; reminderId: string };

type LiveCall = {
  callSid: string;
  reminderId: string;
  customerPhone: string;
  customerName: string;
  businessName: string;
  callBackNumber: string;
  runtime: VoiceRuntime;
  token: IssuedToken | null;
  socket: WebSocket | null;
  conversationId: ConversationId | null;
  gate: IdentityGate;
  /** Null until the customer confirms who they are. */
  conversation: ConversationState | null;
  /** When the opening's TwiML was returned. The opening plays from then. */
  openingAtMilliseconds: number | null;
  /** The last line that asked who is speaking, when it was said, and the words heard of it when an interrupt cut it off. */
  identityQuestion: { text: string; heard: string | null; saidAtMilliseconds: number } | null;
  /** The last line of the conversation about the visit, with the words heard of it when an interrupt cut it off. */
  lastLine: (SaidLine & { isVisitQuestion: boolean }) | null;
  /** Called when a report about the last line arrives. */
  onReport: (() => void) | null;
  ending: boolean;
  timers: ReturnType<typeof setTimeout>[];
};

const twiml = (body: string): Response =>
  new Response(`<?xml version="1.0" encoding="UTF-8"?><Response>${body}</Response>`, { headers: { "content-type": "application/xml", "cache-control": "no-store" } });

const plain = (status: number, body: string): Response => new Response(body, { status, headers: { "content-type": "text/plain" } });

const log = (entry: Record<string, string | number | boolean>): void => console.log(JSON.stringify(entry));

const errorCode = (error: unknown): string => (isRefusal(error) ? error.code : "error");

/** Lowercase words, to compare what was heard with what was said. */
const wordsOf = (text: string): string[] => text.toLowerCase().split(/[^\p{L}\p{N}']+/u).filter(Boolean);

/** Whether the words heard before an interrupt are the whole line. The last word may be lost to the cut. */
const heardInFull = (said: string, heard: string): boolean => {
  const saidWords = wordsOf(said);
  const heardWords = wordsOf(heard);
  return heardWords.length >= saidWords.length - 1 && heardWords.every((word, index) => (saidWords[index] ?? "").startsWith(word));
};

/** A line up to the end of the last time it names, or null when it names none. */
const upToTheTime = (line: string): string | null => /^.*\d:\d\d[ap]m/s.exec(line)?.[0] ?? null;

/** Each word is its own text token, so an interrupt can stop a reply partway. */
const wordTokens = (text: string): string[] => text.split(/(?<=\s)/).filter((token) => token !== "");

const toolsFor = (database: Database, visit: Visit): VisitTools => ({
  confirm: () => database.call("appointment_confirm", { p_appointment_id: visit.appointmentId }),
  openTimes: async () =>
    (await database.call<{ starts_at: string }[]>("open_times", { p_appointment_id: visit.appointmentId, p_limit: 3 })).map((row) => row.starts_at),
  rebook: async (startsAt) => {
    try {
      await database.call("appointment_reschedule", { p_appointment_id: visit.appointmentId, p_starts_at: startsAt });
      return "rebooked";
    } catch (error) {
      if (isRefusal(error, "VL010")) return "taken";
      throw error;
    }
  },
});

export const createCallSession = (bindings: Readonly<Record<string, unknown>>, options: { database: Database | null; model: IntentModel }) => {
  const { database, model } = options;
  let call: LiveCall | null = null;
  let failedTokenChecks = 0;

  const closeSocket = (live: LiveCall): void => {
    try {
      live.socket?.close(1000, "call ended");
    } catch {
      // Already closed.
    }
  };

  const say = async (live: LiveCall, conversationId: ConversationId, text: string, signal: AbortSignal | undefined) => {
    async function* tokens(): AsyncGenerator<string> {
      for (const token of wordTokens(text)) {
        if (signal?.aborted) return;
        yield token;
      }
    }
    await live.runtime.voiceChannel.sendStreamingResponse(conversationId, tokens(), signal ? { signal } : undefined);
  };

  /** Says a last line, then ends the Conversation Relay session with the `end` message. */
  const endCall = async (live: LiveCall, session: ConversationSession, line: string, reason: string, signal?: AbortSignal) => {
    live.ending = true;
    session.pendingHandoffData = { type: "end", handoffData: JSON.stringify({ reason }) } satisfies PendingHandoffData;
    log({ event: "voice.call_ending", call_sid: live.callSid, reason });
    if (live.conversationId) await say(live, live.conversationId, line, signal);
    if (session.pendingHandoffData && live.conversationId) await live.runtime.voiceChannel.sendResponse(live.conversationId, "Goodbye.");
    live.timers.push(setTimeout(() => closeSocket(live), CLOSE_GRACE_MILLISECONDS));
  };

  const recordOutcome = async (live: LiveCall, outcome: GateOutcome | "answered"): Promise<void> => {
    const answer = await database!.call<string>("reminder_call_outcome", { p_reminder_id: live.reminderId, p_call_sid: live.callSid, p_outcome: outcome });
    log({ event: "voice.reminder_outcome", call_sid: live.callSid, outcome, answer });
  };

  /** Remembers a line about the visit as it's said, and returns it. */
  const noteLine = (live: LiveCall, text: string, isVisitQuestion: boolean): string => {
    live.lastLine = { text, reported: null, saidAtMilliseconds: Date.now(), isVisitQuestion };
    return text;
  };

  /** Resolves when a report about the last line arrives, or when it's too late to wait for one. */
  const lateReport = (live: LiveCall): Promise<void> =>
    new Promise((resolve) => {
      const timer = setTimeout(() => finish(), LATE_REPORT_MILLISECONDS);
      const finish = (): void => {
        clearTimeout(timer);
        live.onReport = null;
        resolve();
      };
      live.onReport = finish;
    });

  /** One answer from the customer. Returns the line to say and, when the call ends, why. */
  const answer = async (live: LiveCall, message: string): Promise<{ line: string; ends: string | null }> => {
    if (isSpokenOptOut(message)) {
      // The number is opted out of calls before the goodbye. No model decides it.
      const opted = await database!.call<number>("contact_opt_out_by_phone", { p_phone: live.customerPhone, p_channel: "voice" });
      log({ event: "voice.opted_out", call_sid: live.callSid, customers: opted });
      if (!live.conversation) await recordOutcome(live, "opted_out");
      return { line: spokenOptOutReply(live.businessName), ends: "opted_out" };
    }
    if (!live.conversation) {
      // A "Hello?" over the opening is someone picking up, not an answer.
      const opening = live.openingAtMilliseconds === null ? "finished" : openingMoment(live.businessName, live.customerName, Date.now() - live.openingAtMilliseconds);
      const asked = live.identityQuestion;
      const questionCut =
        asked !== null &&
        (asked.heard !== null ? !heardInFull(asked.text, asked.heard) : Date.now() - asked.saidAtMilliseconds < [...asked.text].length * FASTEST_MS_PER_CHARACTER);
      const step = identityStep(live.gate, message, live, opening, questionCut);
      if (step.kind === "wait") {
        log({ event: "voice.prompt_dropped", call_sid: live.callSid, reason: "pickup_greeting" });
        return { line: "", ends: null };
      }
      if (step.kind === "reply") {
        live.gate = step.gate;
        live.identityQuestion = { text: step.reply, heard: null, saidAtMilliseconds: Date.now() };
        if (step.outcome) await recordOutcome(live, step.outcome);
        return { line: step.reply, ends: step.outcome };
      }
      await recordOutcome(live, "answered");
      const row = await database!.call<{ appointment_id: string; service: string; engineer_name: string; starts_at: string; time_zone: string } | null>(
        "reminder_visit",
        { p_reminder_id: live.reminderId, p_call_sid: live.callSid },
      );
      if (!row) return { line: NO_VISIT, ends: "no_visit" };
      const visit: Visit = { appointmentId: row.appointment_id, service: row.service, engineerName: row.engineer_name, startsAt: row.starts_at, timeZone: row.time_zone };
      live.conversation = { visit, offered: [], callBackNumber: live.callBackNumber };
      return { line: noteLine(live, visitQuestion(visit), true), ends: null };
    }
    const said = live.lastLine!;
    const arrivedAtMilliseconds = Date.now();
    if (mayHaveCutOff(said, message, arrivedAtMilliseconds)) await lateReport(live);
    const heard = whatWasHeard(said, message, arrivedAtMilliseconds);
    if (live.conversation.offered.length === 0) {
      // A yes said before the time was read out agrees to nothing. Any answer
      // that cuts off the visit question is dropped too. The line is said again.
      const time = upToTheTime(said.text);
      const isEarlyYes = time !== null && (isPlainYes(message) || plainlyConfirms(message)) && !hasHeard(heard, time);
      // The last word may be lost to the cut.
      const cutsOffVisit = said.isVisitQuestion && heard.isReported && heard.letters < lettersOf(said.text.replace(/\S+$/, "")).length;
      const cutShort = live.conversation.cutShort ?? 0;
      if (isEarlyYes && cutShort >= MAX_CUT_SHORT) {
        const stopped = giveUp(live.conversation);
        return { line: stopped.reply, ends: stopped.ends };
      }
      if (isEarlyYes || (cutsOffVisit && cutShort < MAX_CUT_SHORT)) {
        live.conversation = { ...live.conversation, cutShort: cutShort + 1 };
        log({ event: "voice.asked_again", call_sid: live.callSid, question: said.isVisitQuestion ? "visit" : "time", repeats: cutShort + 1 });
        return { line: noteLine(live, said.isVisitQuestion ? visitQuestionAgain(live.conversation.visit) : said.text, said.isVisitQuestion), ends: null };
      }
    }
    const turn = await rescheduleTurn(message, live.conversation, toolsFor(database!, live.conversation.visit), model, heard);
    live.conversation = turn.state;
    noteLine(live, turn.reply, false);
    return { line: turn.reply, ends: turn.ends };
  };

  const registerHandlers = (live: LiveCall) => {
    live.runtime.tac.onMessageReady(async ({ conversationId, message, session, abortSignal }) => {
      if (live.ending) return null;
      live.conversationId = conversationId;
      let result: { line: string; ends: string | null };
      try {
        result = await answer(live, message);
      } catch (error) {
        log({ event: "voice.turn_failed", call_sid: live.callSid, error: errorCode(error) });
        result = { line: failureLine(live.callBackNumber), ends: "failed" };
      }
      // An interrupt that arrives while the answer is worked out is about the
      // line before, and the SDK ends the turn for it. The reply is still
      // said, since the visit may already have moved.
      const signal = abortSignal?.aborted ? undefined : abortSignal;
      if (result.ends) await endCall(live, session, result.line, result.ends, signal);
      else if (result.line.length > 0) await say(live, conversationId, result.line, signal);
      // Null tells the SDK the reply was already sent.
      return null;
    });
    live.runtime.tac.onInterrupt(({ utteranceUntilInterrupt }) => {
      // What the customer heard of the question they talked over.
      if (live.identityQuestion && live.identityQuestion.heard === null) live.identityQuestion.heard = typeof utteranceUntilInterrupt === "string" ? utteranceUntilInterrupt : "";
      // A report with no words says only that the line was cut, so none of it counts as heard.
      const reported = utteranceUntilInterrupt ?? "";
      if (live.lastLine && isReportAbout(live.lastLine.text, reported)) {
        live.lastLine.reported = reported;
        live.onReport?.();
      }
      log({ event: "voice.interrupted", call_sid: live.callSid });
    });
    live.runtime.voiceChannel.on("setup", ({ callSid }: { callSid: string }) => {
      if (callSid !== live.callSid) closeSocket(live);
    });
    live.runtime.voiceChannel.on("webSocketConnected", ({ conversationId }: { conversationId: ConversationId }) => {
      live.conversationId ??= conversationId;
    });
  };

  const startCall = async (envelope: AnsweredEnvelope): Promise<LiveCall | string> => {
    const { fields, publicHost, reminderId } = envelope;
    const callSid = fields["CallSid"] ?? "";
    const customerPhone = fields["To"] ?? "";
    if (!database) return "no_database";
    const callBackNumber = callBackNumberOf(bindings);
    if (!callBackNumber) return "no_call_back_number";
    let target: { phone: string; full_name: string; business_name: string };
    try {
      target = await database.call("reminder_call_answered", { p_reminder_id: reminderId, p_call_sid: callSid });
    } catch (error) {
      return `reminder_${errorCode(error)}`;
    }
    if (target.phone !== customerPhone) return "reminder_number_mismatch";
    const runtime = await createVoiceRuntime(bindings, publicHost);
    const live: LiveCall = {
      callSid, reminderId, customerPhone, customerName: target.full_name, businessName: target.business_name, callBackNumber, runtime,
      token: null, socket: null, conversationId: null, gate: initialIdentityGate, conversation: null, openingAtMilliseconds: null, identityQuestion: null,
      lastLine: null, onReport: null, ending: false, timers: [],
    };
    registerHandlers(live);
    live.timers.push(
      setTimeout(() => {
        const session = live.conversationId ? live.runtime.voiceChannel.getConversationSession(live.conversationId) : undefined;
        if (session && !live.ending) void endCall(live, session, TIME_LIMIT_LINE, "time_limit");
        else closeSocket(live);
      }, MAX_CALL_MILLISECONDS),
    );
    return live;
  };

  const handleAnsweredCall = async (request: Request): Promise<Response> => {
    const envelope = (await request.json()) as AnsweredEnvelope;
    const callSid = envelope.fields["CallSid"] ?? "";
    if (call && (call.callSid !== callSid || call.reminderId !== envelope.reminderId || call.socket || call.ending)) return twiml(`<Say>${REFUSAL}</Say><Hangup/>`);
    if (!call) {
      const started = await startCall(envelope).catch((error: unknown) => `start_${errorCode(error)}`);
      if (typeof started === "string") {
        log({ event: "voice.call_refused", call_sid: callSid, reason: started });
        return twiml(`<Say>${REFUSAL}</Say><Hangup/>`);
      }
      call = started;
    }
    // A retried webhook gets a fresh token, and the earlier one stops working.
    const token = createCallToken();
    call.token = { digest: await digestOf(token), expiresAtMilliseconds: Date.now() + TOKEN_LIFETIME_MILLISECONDS, used: false };
    const socketUrl = new URL(`wss://${envelope.publicHost}${VOICE_SOCKET_PATH}`);
    socketUrl.searchParams.set("callSid", callSid);
    socketUrl.searchParams.set("callToken", token);
    // The SDK reads a call the way it reads an incoming one, so it's given
    // the customer as From and the business as To. It then opens the
    // conversation for the customer.
    const sdkFields = { ...envelope.fields, From: call.customerPhone, To: envelope.fields["From"] ?? "" };
    const answer = await call.runtime.voiceChannel.handleIncomingCall(twiMLRequestFromForm(sdkFields), {
      hostTwimlOptions: {
        websocketUrl: socketUrl.toString(),
        actionUrl: `https://${envelope.publicHost}${VOICE_ACTION_PATH}`,
        welcomeGreeting: outboundOpening(call.businessName, call.customerName),
      },
    });
    call.openingAtMilliseconds = Date.now();
    log({ event: "voice.call_started", call_sid: callSid });
    return new Response(answer, { headers: { "content-type": "application/xml", "cache-control": "no-store" } });
  };

  const handleSocket = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const live = call;
    const refuse = (reason: string) => {
      // The reason only, never the URL: its query carries the token.
      log({ event: "voice.socket_refused", reason });
      return plain(403, "forbidden");
    };
    if (!live || url.searchParams.get("callSid") !== live.callSid) return refuse("wrong_call");
    if (failedTokenChecks >= MAX_FAILED_TOKEN_CHECKS) return refuse("locked");
    if (live.socket || live.ending) return refuse("used");
    const check = await checkCallToken(live.token, url.searchParams.get("callToken"), Date.now());
    if (check !== "accepted") {
      failedTokenChecks += 1;
      return refuse(check);
    }
    const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
    server.accept();
    live.socket = server;
    const socket = createNodeStyleSocket(server, () => undefined, () => {
      live.timers.forEach(clearTimeout);
      log({ event: "voice.call_ended", call_sid: live.callSid });
    });
    live.runtime.voiceChannel.handleWebSocketConnection(socket as unknown as Parameters<VoiceRuntime["voiceChannel"]["handleWebSocketConnection"]>[0]);
    return new Response(null, { status: 101, webSocket: client });
  };

  const handleActionCallback = async (request: Request): Promise<Response> => {
    const { fields } = (await request.json()) as { fields: Record<string, string> };
    if (call && fields["CallSid"] === call.callSid) {
      try {
        await call.runtime.voiceChannel.handleTwilioProviderCallback(fields);
      } catch {
        // The SDK's cleanup is best effort here. The socket's close runs ours.
      }
    }
    return twiml("<Hangup/>");
  };

  return {
    fetch: (request: Request): Promise<Response> => {
      const path = new URL(request.url).pathname;
      if (path === "/answered") return handleAnsweredCall(request);
      if (path === "/socket") return handleSocket(request);
      if (path === "/action-callback") return handleActionCallback(request);
      return Promise.resolve(plain(404, "not found"));
    },
  };
};
