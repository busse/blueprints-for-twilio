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
// the call ends. That holds over the opening, during a slow turn, and over a
// goodbye, until the line closes, so it's read from the socket itself and
// never waits for another turn.
//
// No line ends in silence. Conversation Relay says nothing when nobody
// speaks, so the call keeps its own timer: it asks again, then again, and then
// says goodbye. A goodbye can't be interrupted, except this one, once. The call sends the message
// that closes the line once the goodbye should have finished, since Twilio
// doesn't say that it waits.
//
// The socket is accepted with accept(), so the object stays awake for the
// whole call, as in the platform blueprint.

import { twiMLRequestFromForm } from "twilio-agent-connect";

import { createVoiceRuntime, VOICE_ACTION_PATH, VOICE_SOCKET_PATH, type VoiceRuntime } from "./agent-connect";
import { condolences, saysCustomerDied } from "./bereavement";
import { spokenNumber } from "./call-back";
import { checkCallToken, createCallToken, digestOf, TOKEN_LIFETIME_MILLISECONDS, type IssuedToken } from "./call-token";
import { isRefusal, type Database } from "./database";
import { ANY_SPEED_MS_PER_CHARACTER, hasHeard, isReportAbout, lettersOf, mayHaveCutOff, startedAnswering, timeToSay, usualTimeToSay, whatWasHeard, type SaidLine } from "./heard";
import { FASTEST_MS_PER_CHARACTER, identityStep, initialIdentityGate, isPickupGreeting, asksIfHuman, isMachine, NOT_A_PERSON, saysTheyAreHere, outboundVoicemail, nobodyAnswered, openingMoment, outboundOpening, TAKE_YOUR_TIME, whoIsCalling, type GateOutcome, type IdentityGate } from "./identity-check";
import { createNodeStyleSocket } from "./node-style-socket";
import { isSpokenOptOut, optOutFailedReply, spokenOptOutReply } from "./opt-out";
import { callBackNumberOf } from "./ports";
import { giveUp, isListeningNoise, isPlainYes, keepVisitYesOrNo, MAX_CUT_SHORT, MAX_TOO_EARLY, nobodySpoke, agreesToVisit, NO_VISIT, plainlyConfirms, rescheduleTurn, resumed, visitQuestion, visitQuestionAgain, type ConversationState, type IntentModel, type Visit, type VisitTools } from "./rescheduling";

/** The longest a call may run. The object is billed while it's awake, so a forgotten call ends. */
export const MAX_CALL_MILLISECONDS = 10 * 60_000;
/** Twilio closes the socket after the `end` message. If it doesn't, the call does, once any goodbye must be over. */
const CLOSE_GRACE_MILLISECONDS = 30_000;
const MAX_FAILED_TOKEN_CHECKS = 5;
/** How long to wait for an interrupt's report when the answer it's about came first. */
const LATE_REPORT_MILLISECONDS = 250;
/** About how long after someone begins to talk Twilio sends their first words. */
const FIRST_WORDS_MILLISECONDS = 500;
/** How long the line may be quiet after a question before the call speaks again, and after "Take your time". */
const ANSWER_WAIT_MILLISECONDS = 5_000;
const PAUSE_WAIT_MILLISECONDS = 15_000;
/** The wait after a "Hello?" that may have come just as the opening ended. */
const PICKUP_WAIT_MILLISECONDS = 1_500;
/** How many times in a row a silent call asks again before it says goodbye. */
const MAX_SILENCES = 2;
/** How long an answer may take before "Hello?" gets "One moment, please". */
const SLOW_ANSWER_MILLISECONDS = 1_000;
const STILL_THERE = "Are you still there?";
const ONE_MOMENT = "One moment, please.";
/** How long the line stays open for someone still talking as it would close, and at most. */
const LAST_WORDS_MILLISECONDS = 3_000;
const MAX_LAST_WORDS_MILLISECONDS = 15_000;
/** "Okay, bye" to a goodbye needs no answer. */
const ONLY_GOODBYE = /^\W*(?:(?:ok|okay|thanks|thank you)\W+)*(?:bye|goodbye|bye bye)\W*$/i;
const OPT_OUT_TRIES = 3;
const OPT_OUT_TRY_MILLISECONDS = 1_500;

/** How long a goodbye is given before the line closes: the time to say it, and a moment to answer it. */
export type ClosingPace = (line: string) => number;
const closingPace: ClosingPace = (line) => timeToSay(line) + 1_500;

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
  gate: IdentityGate;
  /** Null until the customer confirms who they are. */
  conversation: ConversationState | null;
  /** When the call's socket opened. Twilio starts the opening then. */
  openedAtMilliseconds: number;
  /** The last line that waits for an answer, with the words heard of it when an interrupt cut it off. Null until the opening has been answered. */
  lastLine: (SaidLine & { isVisitQuestion: boolean; isStillThere: boolean }) | null;
  /** The question about the visit that waits for an answer, to say again after a silence. */
  question: string;
  /** When the line being said should have finished. */
  lineEndsAtMilliseconds: number;
  /** Called when a report about the last line arrives. */
  onReport: (() => void) | null;
  /** How many times in a row nobody spoke. */
  silences: number;
  silenceTimer: ReturnType<typeof setTimeout> | undefined;
  /** An answer is being worked out, and whether the customer was asked to wait for it. */
  busy: "no" | "yes" | "asked_to_wait";
  /** When the answer being worked out arrived. */
  busySinceMilliseconds: number;
  /** When the customer began the words they're still saying, or null. */
  talkingSinceMilliseconds: number | null;
  /** When the customer began their last whole answer, if Twilio sent its first words early. */
  beganAtMilliseconds: number | null;
  /** The list being said can't be interrupted, because "mm-hmm" stopped it. */
  isHeld: boolean;
  /** Words the customer is still saying, in case they hang up before the end. */
  unfinishedWords: string;
  isOptedOut: boolean;
  /** A request to stop is being saved, or its goodbye is being said. */
  isOptingOut: boolean;
  /** Someone said that the customer has died. The call says it's sorry once, and then ends. */
  isMourning: boolean;
  ending: boolean;
  /** The goodbye being said is for a silent line. An answer brings the call back, once. */
  isLeavingSilence: boolean;
  hasComeBack: boolean;
  /** Their next words are the first since that goodbye, so a bare yes may only mean "I'm here". */
  isReturning: boolean;
  /** Stored when the line closes, since the database keeps the first outcome and they may still answer. */
  outcomeAtClose: GateOutcome | null;
  closingTimer: ReturnType<typeof setTimeout> | undefined;
  /** When the line closes, and the latest it may, when someone is still talking. */
  closesAtMilliseconds: number;
  closesByMilliseconds: number;
  timers: ReturnType<typeof setTimeout>[];
};

const twiml = (body: string): Response =>
  new Response(`<?xml version="1.0" encoding="UTF-8"?><Response>${body}</Response>`, { headers: { "content-type": "application/xml", "cache-control": "no-store" } });

const plain = (status: number, body: string): Response => new Response(body, { status, headers: { "content-type": "text/plain" } });

const log = (entry: Record<string, string | number | boolean>): void => console.log(JSON.stringify(entry));

const errorCode = (error: unknown): string => (isRefusal(error) ? error.code : "error");

/** A line up to the end of the last time it names, or null when it names none. */
const upToTheTime = (line: string): string | null => /^.*\d:\d\d[ap]m/s.exec(line)?.[0] ?? null;

/** The openers of a repeated question that make no sense a second time. */
const OPENERS = /^(?:Sorry, I didn't catch that|All right|Just to check|Thank you)\. /;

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

export const createCallSession = (bindings: Readonly<Record<string, unknown>>, options: { database: Database | null; model: IntentModel; closing?: ClosingPace; /** For a script that answers at once: takes the opening as heard. */ isOpeningHeard?: boolean; /** Keeps a number whose request to stop couldn't be saved, to try again after the call. */ keepOptOut?: (phone: string) => Promise<void>; /** The same, for a record that the customer has died. */ keepDeath?: (call: { reminderId: string; callSid: string }) => Promise<void> }) => {
  const { database, model, closing = closingPace } = options;
  let call: LiveCall | null = null;
  let failedTokenChecks = 0;

  const closeSocket = (live: LiveCall): void => {
    try {
      live.socket?.close(1000, "call ended");
    } catch {
      // Already closed.
    }
  };

  const send = (live: LiveCall, message: Record<string, unknown>): void => {
    try {
      live.socket?.send(JSON.stringify(message));
    } catch {
      // The customer has hung up.
    }
  };

  /** Speaks again when nobody has, some time after the line being said should have finished. */
  const listen = (live: LiveCall, waitMilliseconds: number): void => {
    clearTimeout(live.silenceTimer);
    if (live.ending) return;
    live.silenceTimer = setTimeout(() => void onSilence(live), Math.max(0, live.lineEndsAtMilliseconds - Date.now()) + waitMilliseconds);
  };

  /** Says a line. The customer can talk over any line but a list they said "mm-hmm" to and a goodbye. The first goodbye to a silent line stops for them too. */
  const say = (live: LiveCall, text: string): void => {
    send(live, { type: "text", token: text, last: true, interruptible: (!live.ending || live.isLeavingSilence) && !live.isHeld });
    live.lineEndsAtMilliseconds = Date.now() + usualTimeToSay(text);
    listen(live, text === TAKE_YOUR_TIME ? PAUSE_WAIT_MILLISECONDS : ANSWER_WAIT_MILLISECONDS);
  };

  /** Says a last line, and closes the line with the `end` message once it has been heard. Said again, the new line replaces the old. */
  const endCall = (live: LiveCall, line: string, reason: string, canComeBack = false): void => {
    live.ending = true;
    live.isLeavingSilence = canComeBack;
    clearTimeout(live.silenceTimer);
    clearTimeout(live.closingTimer);
    log({ event: "voice.call_ending", call_sid: live.callSid, reason });
    say(live, line);
    live.closesAtMilliseconds = Date.now() + closing(line);
    live.closesByMilliseconds = live.closesAtMilliseconds + MAX_LAST_WORDS_MILLISECONDS;
    const close = (): void => {
      // Someone began to talk, and it may be "stop calling me".
      if (live.closesAtMilliseconds > Date.now()) {
        live.closingTimer = setTimeout(close, live.closesAtMilliseconds - Date.now());
        return;
      }
      live.isLeavingSilence = false;
      storeOutcomeAtClose(live);
      send(live, { type: "end", handoffData: JSON.stringify({ reason }) });
      live.timers.push(setTimeout(() => closeSocket(live), CLOSE_GRACE_MILLISECONDS));
    };
    close();
  };

  const recordOutcome = async (live: LiveCall, outcome: GateOutcome | "answered" | "customer_died"): Promise<void> => {
    const answer = await database!.call<string>("reminder_call_outcome", { p_reminder_id: live.reminderId, p_call_sid: live.callSid, p_outcome: outcome });
    log({ event: "voice.reminder_outcome", call_sid: live.callSid, outcome, answer });
  };

  const storeOutcomeAtClose = (live: LiveCall): void => {
    const outcome = live.outcomeAtClose;
    live.outcomeAtClose = null;
    if (outcome) void recordOutcome(live, outcome).catch(() => log({ event: "voice.records_failed", call_sid: live.callSid }));
  };

  /** Records a request to stop, even while the call says goodbye or works on something else. No model decides it. */
  const saveOptOut = async (live: LiveCall): Promise<boolean> => {
    if (live.isOptedOut) return true;
    for (let tries = 0; tries < OPT_OUT_TRIES && !live.isOptedOut; tries += 1) {
      try {
        const opted = await Promise.race([
          database!.call<number>("contact_opt_out_by_phone", { p_phone: live.customerPhone, p_channel: "voice" }),
          new Promise<never>((_, reject) => live.timers.push(setTimeout(() => reject(new Error("too slow")), OPT_OUT_TRY_MILLISECONDS))),
        ]);
        live.isOptedOut = true;
        log({ event: "voice.opted_out", call_sid: live.callSid, customers: opted });
      } catch (error) {
        log({ event: "voice.opt_out_failed", call_sid: live.callSid, error: errorCode(error) });
      }
    }
    // The opt-out stands without this, so the reply doesn't wait for it.
    if (!live.isOptedOut) await options.keepOptOut?.(live.customerPhone).catch(() => log({ event: "voice.opt_out_lost", call_sid: live.callSid }));
    if (live.isOptedOut && !live.conversation) void recordOutcome(live, "opted_out").catch(() => log({ event: "voice.records_failed", call_sid: live.callSid }));
    return live.isOptedOut;
  };

  const optOut = async (live: LiveCall): Promise<void> => {
    // The condolences go on, and the request is saved behind them.
    if (live.isMourning) return void saveOptOut(live);
    // Said twice, it's still one request. The first one's goodbye goes on.
    if (live.isOptingOut) return;
    live.isOptingOut = true;
    live.isLeavingSilence = false;
    live.outcomeAtClose = null;
    // The line stays open while the request is saved.
    live.ending = true;
    clearTimeout(live.silenceTimer);
    clearTimeout(live.closingTimer);
    const isSaved = await saveOptOut(live);
    if (live.isMourning) return;
    // After a failure, asking again tries again.
    live.isOptingOut = isSaved;
    endCall(live, isSaved ? spokenOptOutReply(live.businessName) : optOutFailedReply(live.callBackNumber), isSaved ? "opted_out" : "failed");
  };

  /** Records that the customer has died, and tries again after the call if the database can't take it. */
  const saveDeath = async (live: LiveCall): Promise<boolean> => {
    for (let tries = 0; tries < OPT_OUT_TRIES; tries += 1) {
      try {
        await Promise.race([
          recordOutcome(live, "customer_died"),
          new Promise<never>((_, reject) => live.timers.push(setTimeout(() => reject(new Error("too slow")), OPT_OUT_TRY_MILLISECONDS))),
        ]);
        return true;
      } catch (error) {
        log({ event: "voice.records_failed", call_sid: live.callSid, error: errorCode(error) });
      }
    }
    if (!options.keepDeath) return false;
    return options.keepDeath({ reminderId: live.reminderId, callSid: live.callSid }).then(() => true, () => false);
  };

  /** Ends the call after someone says that the customer has died, whatever it was doing. */
  const mourn = async (live: LiveCall): Promise<void> => {
    if (live.isMourning) return;
    live.isMourning = true;
    live.isLeavingSilence = false;
    live.outcomeAtClose = null;
    // The line stays open while this is recorded.
    live.ending = true;
    clearTimeout(live.silenceTimer);
    clearTimeout(live.closingTimer);
    endCall(live, condolences(live.callBackNumber, await saveDeath(live)), "customer_died");
  };

  /** Asks again when nobody has spoken, then says goodbye. */
  const onSilence = async (live: LiveCall): Promise<void> => {
    if (live.ending) return;
    if (live.busy !== "no") {
      if (live.busy === "asked_to_wait") return endCall(live, failureLine(live.callBackNumber), "failed");
      live.busy = "asked_to_wait";
      return say(live, ONE_MOMENT);
    }
    live.silences += 1;
    log({ event: "voice.silence", call_sid: live.callSid, count: live.silences });
    if (live.silences > MAX_SILENCES) {
      // A second silence is the last one, and so is one near the time limit.
      const canComeBack = !live.hasComeBack && Date.now() - live.openedAtMilliseconds < MAX_CALL_MILLISECONDS - 60_000;
      if (live.conversation) return endCall(live, nobodySpoke(live.conversation).reply, "no_answer", canComeBack);
      live.outcomeAtClose = "unconfirmed";
      return endCall(live, nobodyAnswered(live), "unconfirmed", canComeBack);
    }
    if (!live.conversation) return say(live, noteLine(live, whoIsCalling(live.businessName, live.customerName)));
    live.conversation = resumed(live.conversation);
    say(live, noteLine(live, `${STILL_THERE} ${live.question}`));
  };

  /** Remembers a line that waits for an answer, and returns it. */
  const noteLine = (live: LiveCall, text: string): string => {
    const isStillThere = text.startsWith(STILL_THERE);
    if (live.conversation && !isStillThere && text.includes("?")) live.question = text.replace(OPENERS, "");
    const isVisitQuestion = live.conversation !== null && text.endsWith(visitQuestionAgain(live.conversation.visit));
    live.lastLine = { text, reported: null, saidAtMilliseconds: Date.now(), isVisitQuestion, isStillThere };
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
    const arrivedAtMilliseconds = Date.now();
    const said = live.lastLine;
    if (said && mayHaveCutOff(said, message, arrivedAtMilliseconds)) await lateReport(live);
    if (!live.conversation) {
      // Twilio sends their first words a moment after they begin.
      const beganAtMilliseconds = live.beganAtMilliseconds === null ? startedAnswering(message, arrivedAtMilliseconds) : live.beganAtMilliseconds - FIRST_WORDS_MILLISECONDS;
      const opening = said || options.isOpeningHeard ? "finished" : openingMoment(live.businessName, live.customerName, beganAtMilliseconds - live.openedAtMilliseconds);
      // The name is at the end of the question, so the usual careful estimate would refuse a prompt yes.
      const question = `Is this ${live.customerName.split(" ")[0]}`;
      const questionCut = said !== null && !hasHeard(whatWasHeard(said, message, arrivedAtMilliseconds, said.text.includes("say yes or no") ? ANY_SPEED_MS_PER_CHARACTER : FASTEST_MS_PER_CHARACTER), question);
      const step = identityStep(live.gate, message, live, opening, questionCut);
      if (step.kind === "wait") {
        log({ event: "voice.prompt_dropped", call_sid: live.callSid, reason: opening });
        return { line: "", ends: null };
      }
      if (step.kind === "reply") {
        live.gate = step.gate;
        // "Take your time" asks nothing, so the question before it still waits.
        if (step.reply !== TAKE_YOUR_TIME) noteLine(live, step.reply);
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
      return { line: noteLine(live, visitQuestion(visit)), ends: null };
    }
    if (!said) return { line: noteLine(live, live.question), ends: null };
    if (isMachine(message)) return { line: outboundVoicemail(live.businessName, live.callBackNumber), ends: "voicemail" };
    const heard = whatWasHeard(said, message, arrivedAtMilliseconds);
    // "Hello?" and a yes to "Are you still there?" say only that they're listening.
    const isListening = isPickupGreeting(message) || asksIfHuman(message) || saysTheyAreHere(message) || (said.isStillThere && isPlainYes(message) && heard.letters <= lettersOf(`${STILL_THERE} ${live.question.split(" ").slice(0, 3).join(" ")}`).length);
    if (isListening) {
      live.conversation = resumed(live.conversation);
      const introduction = asksIfHuman(message) ? `${NOT_A_PERSON} ` : /\bwho/i.test(message) ? `This is ${live.businessName}'s automated assistant. ` : "";
      const question = live.question;
      const line = noteLine(live, `${introduction}${question}`);
      // They need to hear who is calling only once.
      live.question = question;
      return { line, ends: null };
    }
    // "Mm-hmm" over the list means go on. The list starts again, and this time talking doesn't stop it.
    if (live.conversation.offered.length > 1 && !live.conversation.asked && !live.conversation.paused && isListeningNoise(message) && heard.letters < lettersOf(said.text).length) {
      if (live.isHeld) return { line: "", ends: null };
      live.isHeld = true;
      return { line: noteLine(live, live.question), ends: null };
    }
    live.isHeld = false;
    if (live.conversation.offered.length === 0) {
      // A yes said before the time was read out agrees to nothing. Any answer
      // that cuts off the visit question before then is dropped too. The line
      // is said again. Once they've heard the time, their answer counts.
      const time = upToTheTime(said.text);
      const isTooEarly = time !== null && !hasHeard(heard, time);
      const isEarlyYes = isTooEarly && (isPlainYes(message) || plainlyConfirms(message) || agreesToVisit(message, live.conversation.visit));
      const cutsOffVisit = isTooEarly && said.isVisitQuestion && heard.isReported;
      const cutShort = live.conversation.cutShort ?? 0;
      if (isEarlyYes && cutShort >= MAX_TOO_EARLY) {
        const stopped = giveUp(live.conversation);
        return { line: stopped.reply, ends: stopped.ends };
      }
      // With no report that they cut it off, the voice may only be a fast one.
      if (isEarlyYes && (cutShort >= MAX_CUT_SHORT || !heard.isReported)) {
        const plainer = keepVisitYesOrNo({ ...live.conversation, cutShort: cutShort + 1 });
        live.conversation = plainer.state;
        return { line: noteLine(live, plainer.reply), ends: null };
      }
      if (isEarlyYes || (cutsOffVisit && cutShort < MAX_CUT_SHORT)) {
        live.conversation = { ...live.conversation, cutShort: cutShort + 1 };
        log({ event: "voice.asked_again", call_sid: live.callSid, question: said.isVisitQuestion ? "visit" : "time", repeats: cutShort + 1 });
        return { line: noteLine(live, said.isVisitQuestion ? visitQuestionAgain(live.conversation.visit) : said.text), ends: null };
      }
    }
    const turn = await rescheduleTurn(message, live.conversation, toolsFor(database!, live.conversation.visit), model, heard);
    live.conversation = turn.state;
    noteLine(live, turn.reply);
    return { line: turn.reply, ends: turn.ends };
  };

  /** Someone answered just as a silent call was saying goodbye. */
  const comeBack = (live: LiveCall): void => {
    clearTimeout(live.closingTimer);
    live.ending = false;
    live.isLeavingSilence = false;
    live.hasComeBack = true;
    live.isReturning = true;
    live.outcomeAtClose = null;
    log({ event: "voice.came_back", call_sid: live.callSid });
  };

  const takeAnswer = async (live: LiveCall, message: string): Promise<void> => {
    // A request to stop is handled as it comes off the socket (onFrame).
    if (isSpokenOptOut(message) || (live.ending && !live.isLeavingSilence)) return;
    if (live.isLeavingSilence && ONLY_GOODBYE.test(message)) return;
    if (live.isLeavingSilence) comeBack(live);
    if (live.isReturning) {
      live.isReturning = false;
      // "Yes" may only mean "I'm here", so the question is asked again.
      if (isPlainYes(message) || isListeningNoise(message) || isPickupGreeting(message) || saysTheyAreHere(message)) {
        live.silences = 0;
        if (live.conversation) live.conversation = resumed(live.conversation);
        return say(live, noteLine(live, live.conversation ? live.question : whoIsCalling(live.businessName, live.customerName)));
      }
    }
    live.busy = "yes";
    live.busySinceMilliseconds = Date.now();
    let result: { line: string; ends: string | null };
    try {
      result = await answer(live, message);
    } catch (error) {
      log({ event: "voice.turn_failed", call_sid: live.callSid, error: errorCode(error) });
      result = { line: failureLine(live.callBackNumber), ends: "failed" };
    }
    live.busy = "no";
    // They asked for no more calls, or it took too long, while this was worked out.
    if (live.ending) return;
    if (result.ends) endCall(live, result.line, result.ends);
    else if (result.line.length > 0) {
      live.silences = 0;
      say(live, result.line);
    } else {
      // Something said over the opening. It goes on to its question. If they
      // spoke as it ended, they may be waiting for an answer.
      const mayBeOver = !live.conversation && Date.now() - live.openedAtMilliseconds > [...outboundOpening(live.businessName, live.customerName)].length * FASTEST_MS_PER_CHARACTER;
      listen(live, mayBeOver ? PICKUP_WAIT_MILLISECONDS : ANSWER_WAIT_MILLISECONDS);
    }
  };

  const registerHandlers = (live: LiveCall) => {
    live.runtime.tac.onMessageReady(async ({ message }) => {
      // The SDK waits for each answer before it hands over the next.
      await takeAnswer(live, message);
      // Null tells the SDK the reply was already sent.
      return null;
    });
    live.runtime.tac.onInterrupt(({ utteranceUntilInterrupt }) => {
      // A report with no words says only that the line was cut, so none of it counts as heard.
      const reported = utteranceUntilInterrupt ?? "";
      if (live.lastLine && isReportAbout(live.lastLine.text, reported)) {
        live.lastLine.reported = reported;
        live.onReport?.();
      }
      // Someone spoke over the goodbye to a silent line, which stopped it.
      if (live.isLeavingSilence) comeBack(live);
      // The line has stopped. If no words follow, such as after a cough, the call speaks again.
      live.lineEndsAtMilliseconds = Date.now();
      listen(live, ANSWER_WAIT_MILLISECONDS);
      log({ event: "voice.interrupted", call_sid: live.callSid });
    });
    live.runtime.voiceChannel.on("setup", ({ callSid }: { callSid: string }) => {
      if (callSid !== live.callSid) closeSocket(live);
    });
  };

  /** Sees each message from Twilio before the SDK does. */
  const onFrame = (live: LiveCall, frame: string): void => {
    let message: { type?: unknown; voicePrompt?: unknown; last?: unknown };
    try {
      message = JSON.parse(frame) as typeof message;
    } catch {
      return;
    }
    if (message.type !== "prompt" || typeof message.voicePrompt !== "string") return;
    live.talkingSinceMilliseconds ??= Date.now();
    if (message.last !== false) {
      live.beganAtMilliseconds = live.unfinishedWords === "" ? null : live.talkingSinceMilliseconds;
      live.talkingSinceMilliseconds = null;
    }
    live.unfinishedWords = message.last === false ? message.voicePrompt : "";
    const hasDied = message.last !== false && saysCustomerDied(message.voicePrompt, live.customerName, live.conversation !== null);
    if (hasDied) void mourn(live);
    // Someone is talking, so the call waits for the rest. A slow answer still counts from when it began.
    if (live.busy === "no") listen(live, ANSWER_WAIT_MILLISECONDS);
    else if (live.busy === "yes" && message.last !== false && !live.ending && !isSpokenOptOut(message.voicePrompt) && Date.now() - live.busySinceMilliseconds > SLOW_ANSWER_MILLISECONDS) {
      live.busy = "asked_to_wait";
      say(live, ONE_MOMENT);
    }
    if (message.last === false && live.ending) live.closesAtMilliseconds = Math.max(live.closesAtMilliseconds, Math.min(live.closesByMilliseconds, Date.now() + LAST_WORDS_MILLISECONDS));
    if (message.last !== false && isSpokenOptOut(message.voicePrompt)) void optOut(live);
  };

  const onHangUp = (live: LiveCall): void => {
    live.ending = true;
    for (const timer of [...live.timers, live.silenceTimer, live.closingTimer]) clearTimeout(timer);
    storeOutcomeAtClose(live);
    if (saysCustomerDied(live.unfinishedWords, live.customerName, live.conversation !== null)) void saveDeath(live);
    // They may hang up on their last word, before it's reported as finished.
    if (isSpokenOptOut(live.unfinishedWords)) void saveOptOut(live);
    log({ event: "voice.call_ended", call_sid: live.callSid });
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
      token: null, socket: null, gate: initialIdentityGate, conversation: null, openedAtMilliseconds: 0, lastLine: null, question: "", lineEndsAtMilliseconds: 0,
      onReport: null, silences: 0, silenceTimer: undefined, busy: "no", busySinceMilliseconds: 0, talkingSinceMilliseconds: null, beganAtMilliseconds: null, isHeld: false, unfinishedWords: "", isOptedOut: false, isOptingOut: false, isMourning: false, ending: false, isLeavingSilence: false, hasComeBack: false, isReturning: false, outcomeAtClose: null, closingTimer: undefined, closesAtMilliseconds: 0, closesByMilliseconds: 0, timers: [],
    };
    registerHandlers(live);
    live.timers.push(
      setTimeout(() => {
        if (live.ending) return;
        if (live.socket) endCall(live, TIME_LIMIT_LINE, "time_limit");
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
        // Nearly everyone says "Hello?" as they pick up. By default that would
        // stop the opening, so it can't be interrupted. What people say over it,
        // or over a goodbye, still arrives, since it may be "stop calling me".
        welcomeGreetingInterruptible: "none",
        reportInputDuringAgentSpeech: "speech",
        // A new line replaces the one being said, so two never queue up.
        preemptible: true,
        // Words as they're said. The call depends on this: they restart its timers,
        // so it doesn't speak, or close the line, while someone is talking.
        partialPrompts: true,
        extra: { partialPromptOnHangup: true },
      },
    });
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
    live.openedAtMilliseconds = Date.now();
    live.lineEndsAtMilliseconds = Date.now() + usualTimeToSay(outboundOpening(live.businessName, live.customerName));
    listen(live, ANSWER_WAIT_MILLISECONDS);
    const socket = createNodeStyleSocket(server, (frame) => onFrame(live, frame), () => onHangUp(live));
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
