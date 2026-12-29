// One phone call, held in one Durable Object named by its CallSid. The
// Durable Object in src/worker.ts is a shell around createCallSession. Everything
// the call needs lives here, next to the Conversation Relay socket, for the
// life of the call:
//
// - the routed firm, fixed by the first incoming-call webhook and never
//   changed afterwards
// - the firm's agent session (the SMS channel's session helper, never the
//   service role), its scheduling port, and its records
// - the call's Agent Connect instance and VoiceChannel
// - the single-use socket token, the conversation state, and the totals
//   for the call's one receipt
// - the Twilio conversation id, which the SDK reports once the socket's
//   setup message has been tied to the call's conversation, and which is
//   recorded for the routed firm (channel_conversations)
//
// What a turn needs is also written to the object's storage after every
// step (call-store.ts), so an object that restarts mid-call, on an eviction
// or a deploy, reads the call back. It routes the call again from the stored
// signed fields, keeps the used socket token used, and never writes the
// receipt twice. Conversation Relay drops the socket when the object
// restarts. When it then posts the action callback with the call still in
// progress, the restored object answers with TwiML that opens a new socket
// with a fresh token, and the conversation carries on with its history.
//
// The Worker has already checked the Twilio signature, the account, and
// the routing before it sends anything here. This module routes again from
// the same signed fields and checks the socket token, so it doesn't depend
// on the Worker's checks alone.
//
// Every write of the live record also moves the object's alarm to
// storedCallLimitMs past now (call-store.ts). A call that gets no further
// callback, such as a restarted one Twilio never reaches again, is closed
// when the alarm fires: its records are written once, as abandoned, and
// the live record with the caller's number is replaced by the closed one.
//
// A reminder call (src/reminders/, docs/reminders.md) is the same call
// placed the other way. The Worker sends it here from /twiml/outbound with
// the reminder's id. The object checks with the database that the reminder
// is being placed on this call to this number, greets by asking for the
// policyholder by name, and runs the identity check in code
// (outbound-conversation.ts) before any turn of the conversation core. The
// call holds no visit until the policyholder confirms who they are: it
// records the outcome "answered" first, and only then reads the visit
// through reminder_visit, which the database refuses before that outcome
// is on record. A caller on any call who says "stop calling me" is opted
// out in code, and the call ends.
//
// The socket is accepted with accept(), so the object stays in memory for
// the whole call. Hibernation (ctx.acceptWebSocket) would rebuild the object
// between messages and drop the SDK's in-memory call state.

import { twiMLRequestFromForm, type ConversationId, type ConversationSession, type PendingHandoffData } from "twilio-agent-connect";

import type { TopicClassifier } from "../../agent/guardrail";
import type { LanguageModel } from "../../agent/model";
import type { ContextLookup, ConversationContext, SchedulingPort } from "../../agent/ports";
import type { OfferedSlot } from "../../agent/prompt";
import { characterCount, handleTurn, initialConversationState, timesSurelyHeard, type ConversationState, type ReceiptData, type TurnResult } from "../../agent/turn";
import { unmatchedHandoffSummary } from "../../domain/handoffs";
import type { ConversationRecordAnswer, ConversationRecords } from "../sms/records";
import type { FirmRoute, RoutingTable } from "../sms/routing";
import type { SignatureLogEntry } from "../webhook-signature";
import type { VoiceRuntime } from "./agent-connect";
import { addSlowTurn, addTurn, callReceipt, emptyCallTotals, voiceSecondsOf, type CallReceipt, type CallTotals } from "./call-receipt";
import { readIncomingCall, routeCall, type IncomingCall } from "./call-routing";
import { createMemoryCallStorage, readStoredCall, STORED_CALL_KEY, type CallStorage, type StoredClosedCall, type StoredLiveCall, type StoredOutbound, type StoredReceipt } from "./call-store";
import { checkCallToken, createCallToken, digestOf, type IssuedToken, type TokenCheck } from "./call-token";
import { createNodeStyleSocket } from "./node-style-socket";
import { createOutgoingReply, type OutgoingReply } from "./outgoing-reply";
import { SOCKET_CALL_SID_PARAMETER, SOCKET_TOKEN_PARAMETER, VOICE_ACTION_CALLBACK_PATH, VOICE_SOCKET_PATH } from "./paths";
import { GREETING_FASTEST_MS_PER_CHARACTER, greetingShortestMs, introductionReason, promptDuringGreeting, WELCOME_GREETING_INTERRUPTIBLE, withIntroduction } from "./greeting";
import { createPromptGate, type PromptGate } from "./prompt-settling";
import {
  answerKey,
  heardInFull,
  queueSpeech,
  sameAnswer,
  silenceDelayMs,
  silentPlayback,
  SPEECH_SLOWEST_MS_PER_CHARACTER,
  beganSpeakingAtMs,
  timesHeard,
  unheardRest,
  type PlaybackEstimate,
} from "./playback";
import { SPOKEN, speakable, speechText, spokenReplyFor, spokenTokens, type CallEnding } from "./spoken-replies";
import { realScheduler, watchTurn, type Scheduler } from "./turn-watch";
import { hangUp, sayAndHangUp, twimlResponse } from "./twiml";
import { readOutboundCall, routeOutboundCall } from "./outbound";
import {
  initialOutboundGate,
  openingThroughName,
  outboundOpening,
  outboundStep,
  outboundStillThere,
  visitQuestionAgainStep,
  visitQuestionStep,
  type ConfirmedVisit,
  type GateOutcome,
  type GateStep,
  type PromptHearing,
} from "../../reminders/outbound-conversation";
import { isSpokenOptOut, spokenOptOutReply } from "../../reminders/opt-out";

/** What the call needs from the routed firm, all bound to its agent session. */
export type VoiceWorkspace = {
  firmId: string;
  firmName: string;
  port: SchedulingPort;
  /** The SMS channel's records: conversation state is shared between the channels. */
  records: ConversationRecords;
  /**
   * Records the call's one receipt with its voice seconds. Skipped with no
   * appointment or claim. A reminder call's receipt names the reminder and
   * is marked outbound.
   */
  recordCallReceipt: (receipt: CallReceipt, voiceSeconds: number, outbound?: { reminderId: string }) => Promise<"recorded" | "skipped">;
  /** Opts the number out of calls (contact_opt_out_by_phone). Answers how many policyholders it opted out. */
  optOut?: (phone: string) => Promise<number>;
  /** A reminder call's writes, under the agent session. */
  reminders?: ReminderCallRecords;
};

/** What a reminder call writes: that it was answered on this call, and how it went. */
export type ReminderCallRecords = {
  /** reminder_call_answered: the number and name the reminder is for. Throws when the reminder isn't being placed on this call. */
  answered: (reminderId: string, callSid: string) => Promise<{ phone: string; fullName: string }>;
  /** reminder_call_outcome: recorded, or already when an earlier outcome won. */
  outcome: (reminderId: string, callSid: string, outcome: GateOutcome) => Promise<string>;
  /**
   * reminder_visit: the visit, or null when it's no longer upcoming. The
   * database refuses (throws) until this call recorded the outcome "answered".
   */
  visit: (reminderId: string, callSid: string) => Promise<ConfirmedVisit | null>;
};

export type VoiceLogEntry =
  | SignatureLogEntry
  | {
      event:
        | "voice.invalid"
        | "voice.routing_refused"
        | "voice.call_refused"
        | "voice.call_started"
        | "voice.call_restored"
        | "voice.call_reconnecting"
        | "voice.socket_refused"
        | "voice.socket_opened"
        | "voice.turn_done"
        | "voice.turn_debug"
        | "voice.turn_failed"
        | "voice.turn_holding"
        | "voice.turn_too_slow"
        | "voice.interrupted"
        | "voice.unknown_caller"
        | "voice.call_ending"
        | "voice.call_ended"
        | "voice.records_failed"
        | "voice.reminder_outcome"
        | "voice.opted_out"
        | "voice.introduced"
        | "voice.prompt_dropped"
        | "voice.asked_again"
        | "voice.line_closed"
        | "voice.demo_limit";
      [field: string]: string | number | boolean | null;
    };

/** The header a refused socket's answer carries back to the Worker, with the reason only. */
export const CALL_TOKEN_CHECK_HEADER = "x-call-token-check";

/** Failed token checks a call allows before its socket is refused for good. */
export const MAX_FAILED_TOKEN_ATTEMPTS = 5;

export type CallTimings = {
  /** The longest a call may run, from the incoming-call webhook. */
  maxCallMs: number;
  /** Silence after the assistant finishes speaking before it asks if anyone is there. */
  silenceMs: number;
  /** How long Twilio has to open the socket after the TwiML is returned. */
  socketTokenLifetimeMs: number;
  /** A pause before each text token. 0 in production. Tests raise it to interrupt mid-reply. */
  tokenPacingMs: number;
  /** How long to wait for Twilio to close the socket after the end message. */
  closeGraceMs: number;
  /**
   * How long to wait after a complete prompt for more speech before running
   * the turn. Prompts that arrive inside it are merged into one message.
   */
  settleMs: number;
  /** How long a turn may go without saying anything before the holding line. */
  firstSentenceBudgetMs: number;
  /** How long a turn may run before the call stops waiting and hands off to a person. */
  turnHardLimitMs: number;
  /**
   * The fastest rate the assistant's words could be spoken, in milliseconds
   * per character (greeting.ts). A prompt sooner than a line's length at
   * this rate was spoken over it: the greeting, a reminder call's opening,
   * or the visit question. 0 treats every line as finished.
   */
  greetingMsPerCharacter: number;
  /**
   * The slowest rate the assistant's words are likely to be spoken, in
   * milliseconds per character (playback.ts). The silence check starts
   * once everything said has finished at this rate. 0 starts it when the
   * words are sent.
   */
  playbackMsPerCharacter: number;
};

export const DEFAULT_CALL_TIMINGS: CallTimings = {
  maxCallMs: 10 * 60_000,
  silenceMs: 20_000,
  socketTokenLifetimeMs: 60_000,
  tokenPacingMs: 0,
  closeGraceMs: 10_000,
  settleMs: 600,
  firstSentenceBudgetMs: 2_500,
  turnHardLimitMs: 12_000,
  greetingMsPerCharacter: GREETING_FASTEST_MS_PER_CHARACTER,
  playbackMsPerCharacter: SPEECH_SLOWEST_MS_PER_CHARACTER,
};

export type CallSessionDependencies = {
  accountSid: string;
  routingTable: RoutingTable;
  /** Signs in as the firm's agent and binds the port and the records to it. */
  openFirm: (route: FirmRoute) => Promise<VoiceWorkspace>;
  createRuntime: (route: FirmRoute, publicHost: string) => Promise<VoiceRuntime>;
  /** Throws on a configuration error. */
  models: () => { model: LanguageModel; topicClassifier?: TopicClassifier };
  clock: () => Date;
  log: (entry: VoiceLogEntry) => void;
  timings: CallTimings;
  /** The Durable Object's storage. Defaults to memory, which doesn't survive a restart. */
  storage?: CallStorage;
  /** Runs the call's timers. Defaults to setTimeout. Tests pass a fake clock. */
  scheduler?: Scheduler;
  /**
   * Said once in a turn that runs a tool, after the guardrails clear the
   * message, so the caller isn't left in silence. Null says nothing.
   * Defaults to SPOKEN.acknowledgement.
   */
  acknowledgement?: string | null;
  /**
   * For local development only. Logs a voice.turn_debug entry per turn with
   * the tool names, the outcome, the flags, and the timing. It never holds
   * what anyone said.
   */
  debugTurns?: boolean;
  /**
   * The public demo line (demo-line.ts): every caller is the same shared
   * demonstration persona, so one caller's conversation state is never
   * read by the next. Each call starts fresh, and its state isn't stored.
   */
  sharedCaller?: boolean;
};

/** What the Worker sends the object for the incoming-call webhook. */
export type IncomingCallEnvelope = {
  fields: Record<string, string>;
  publicHost: string;
  /** Set for a reminder call, from the signed URL Twilio requested. */
  outbound?: { reminderId: string };
};

/**
 * What the Worker sends the object for the action and status callbacks. A
 * status callback carries the firm the Worker routed from the called number.
 */
export type CallbackEnvelope = { fields: Record<string, string>; firm?: string };

/** Paths on the object itself. Only the Worker calls them, through the namespace. */
export const CALL_OBJECT_PATHS = {
  incomingCall: "/incoming-call",
  socket: "/socket",
  actionCallback: "/action-callback",
  statusCallback: "/status-callback",
} as const;

/** The call statuses Twilio sends when a call is over. */
export const FINAL_CALL_STATUSES: ReadonlySet<string> = new Set(["completed", "busy", "failed", "no-answer", "canceled"]);

/** Facts about the call for tests. No phone numbers or tokens. Never served by the production Worker. */
export type CallSnapshot = {
  instanceId: string;
  callSid: string | null;
  firm: string | null;
  socketOpened: boolean;
  socketClosed: boolean;
  conversationId: string | null;
  turns: number;
  interrupts: number;
  ending: CallEnding | null;
  finalized: boolean;
  /** "unknown" means a write started before a restart and its answer was never stored, so it wasn't sent again. */
  receipt: "recorded" | "skipped" | "failed" | "unknown" | null;
  voiceSeconds: number | null;
  spokenCharacters: number;
  stateSaved: boolean;
  socketRefusals: readonly string[];
  callStatuses: readonly string[];
  actionCallbacks: number;
  spokenReplies: readonly string[];
  /** What recording the call's Twilio conversation answered, or failed, or null before the SDK reported one. */
  conversationRecord: ConversationRecordAnswer | "failed" | null;
  /** What recording a handoff for an unknown caller answered, or null when none was asked for. */
  unmatchedHandoff: string | null;
  /** Whether this object read the call back from storage. */
  restored: boolean;
  /** Every flag a turn of the call raised, once each. */
  flags: readonly string[];
  /** A reminder call's progress, or null for an incoming call. */
  outbound: { reminderId: string; stage: string; outcome: string | null } | null;
  /** How many policyholders a "stop calling me" on this call opted out, or null when nobody asked. */
  optedOut: number | "failed" | null;
};

export type CallSession = {
  fetch: (request: Request) => Promise<Response>;
  /** The Durable Object's alarm: closes a call that had no activity for storedCallLimitMs. Never throws. */
  alarm: () => Promise<void>;
  snapshot: () => CallSnapshot;
  /** Resolves when the call's records have been written, or at once when there's no call. */
  settled: () => Promise<void>;
};

type LiveCall = {
  incoming: IncomingCall;
  fields: Record<string, string>;
  route: FirmRoute;
  workspace: VoiceWorkspace;
  runtime: VoiceRuntime;
  publicHost: string;
  startedAtMs: number;
  /** Read back from storage by a restarted object. */
  restored: boolean;
  token: IssuedToken | null;
  socket: WebSocket | null;
  /** Whether a socket was ever accepted for the call, by this object or before a restart. */
  socketOpened: boolean;
  socketClosed: boolean;
  conversationId: string | null;
  state: ConversationState | null;
  stateLoaded: boolean;
  totals: CallTotals;
  currentTurn: Promise<void> | null;
  ending: CallEnding | null;
  endAfterTurn: CallEnding | null;
  silentStretches: number;
  promptStartedAtMs: number | null;
  firstTokenMs: number[];
  interrupts: number;
  finalized: Promise<void> | null;
  receipt: CallSnapshot["receipt"];
  receiptState: StoredReceipt;
  voiceSeconds: number | null;
  spokenCharacters: number;
  endedAtMs: number | null;
  stateSaved: boolean;
  callStatuses: string[];
  actionCallbacks: number;
  spokenReplies: string[];
  /** The words of the last reply, as sent to be spoken. An interrupt trims the history to what was heard of it. */
  lastReplyText: string | null;
  /** What Conversation Relay says the caller heard before an interrupt, until it's applied to the history. */
  pendingInterruption: string | null;
  /** The open times the last reply listed or asked about, and its words. Null when it named none, or another line followed. */
  spokenList: { text: string; slots: readonly OfferedSlot[] } | null;
  /** The words heard of a reply cut short, until the offered times are trimmed to them. Empty when the report had none. */
  listCutHeard: string | null;
  flags: Set<string>;
  /** The conversation id last recorded, and the write in flight or done. */
  recordedConversationId: string | null;
  conversationRecording: Promise<void> | null;
  conversationRecord: CallSnapshot["conversationRecord"];
  unmatchedHandoff: string | null;
  /** Writes started during the call that finalize waits for. */
  pendingRecords: Promise<void>[];
  /** The storage writes, in order. */
  persisting: Promise<void>;
  timers: { timeLimit?: () => void; silence?: () => void; closeGrace?: () => void };
  prompts: PromptGate;
  /** A reminder call's state, or null for an incoming call. */
  outbound: StoredOutbound | null;
  optedOut: number | "failed" | null;
  /** When everything the assistant said ends, by estimate (playback.ts). An interrupt stops it. */
  playback: PlaybackEstimate;
  /** The last line or reply said, what the caller heard of it when an interrupt cut it, and when it ends at the fastest rate. */
  lastReply: { text: string; shortestEndMs: number; cutHeard: string | null } | null;
  /** When the last reply started. */
  lastReplyStartedAtMs: number;
  /** The last answer the call acted on, to recognize the same answer heard twice. */
  lastAnswer: { key: string; atMs: number } | null;
  /** When each complete prompt arrived on the socket, oldest first, until the SDK hands it over. */
  promptArrivals: { text: string; atMs: number }[];
  /** The last assistant entry of the history as it was before an interrupt trimmed it. */
  untrimmedAssistantText: string | null;
  /** When a reminder call's opening was answered with TwiML, or null on an incoming call. */
  openingAtMs: number | null;
  /** A reminder call's visit, once read after identity was confirmed. */
  visit: ConfirmedVisit | null;
};

/**
 * How long a stored live call may go without activity before the alarm
 * closes it: the longest call plus the wait for Twilio to close the socket.
 * A live call writes its record on every turn, interrupt, and socket
 * change, and ends itself on silence or at its time limit well before this.
 */
export const storedCallLimitMs = (timings: CallTimings): number => timings.maxCallMs + timings.closeGraceMs;

const errorName = (error: unknown): string => (error instanceof Error ? error.message.slice(0, 120) : "unknown error");

const plain = (status: number, body: string): Response =>
  new Response(body, { status, headers: { "content-type": "text/plain", "cache-control": "no-store" } });

const sleep = (milliseconds: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, milliseconds));

const endMessage = (reason: CallEnding): PendingHandoffData => ({ type: "end", handoffData: JSON.stringify({ reason }) });

/** Characters of a text token sent to Conversation Relay, or 0 for any other message. */
const spokenCharactersOf = (frame: string): number => {
  try {
    const parsed = JSON.parse(frame) as { type?: unknown; token?: unknown };
    return parsed.type === "text" && typeof parsed.token === "string" ? characterCount(parsed.token) : 0;
  } catch {
    return 0;
  }
};

/** The text of a complete caller prompt, or null for any other message. */
const finalPromptOf = (text: string): string | null => {
  try {
    const parsed = JSON.parse(text) as { type?: unknown; voicePrompt?: unknown; last?: unknown };
    return parsed.type === "prompt" && parsed.last !== false && typeof parsed.voicePrompt === "string" ? parsed.voicePrompt : null;
  } catch {
    return null;
  }
};

/** A turn may run again this many times when the caller keeps talking. */
const MAX_TURN_RERUNS = 3;

const messageTypeOf = (text: string): string | null => {
  try {
    const parsed = JSON.parse(text) as { type?: unknown };
    return typeof parsed.type === "string" ? parsed.type : null;
  } catch {
    return null;
  }
};

/** Lowercase words and single spaces, so a heard reply can be compared with what was sent. */
const comparable = (text: string): string => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/**
 * The history after an interrupt: the last assistant reply becomes the
 * words the caller heard of it. Conversation Relay reports them, and they're
 * taken only when they're the start of what was sent, so the history never
 * holds words the assistant didn't say.
 */
/** The state carried over from texts, or from before a restart. What was heard of its open times on this call isn't known. */
const notHeardOnCall = (state: ConversationState | null): ConversationState | null => (state ? timesSurelyHeard(state, state.offeredSlots.length, 0) : null);

export const historyAfterInterrupt = (state: ConversationState, sentReply: string, heard: string): ConversationState => {
  const heardWords = comparable(heard);
  if (heardWords.length === 0 || !comparable(sentReply).startsWith(heardWords)) return state;
  const last = state.transcript.at(-1);
  if (!last || last.from !== "assistant") return state;
  return { ...state, transcript: [...state.transcript.slice(0, -1), { ...last, text: heard.trim() }] };
};

export const createCallSession = (dependencies: CallSessionDependencies): CallSession => {
  const { log, timings } = dependencies;
  const storage = dependencies.storage ?? createMemoryCallStorage();
  const scheduler = dependencies.scheduler ?? realScheduler;
  const instanceId = crypto.randomUUID();
  const socketRefusals: string[] = [];
  let call: LiveCall | null = null;
  let starting: Promise<LiveCall | string> | null = null;
  /** A call whose records were written before this object started. */
  let closedCall: StoredClosedCall | null = null;
  let loading: Promise<void> | null = null;
  // Failed token checks for this call. Past MAX_FAILED_TOKEN_ATTEMPTS the
  // call's socket is refused for good, so the 32 byte token can't be
  // guessed at, even on the path where it's the only gate (an upgrade
  // without a signature when no auth token is configured). Stored, so a
  // restart doesn't reset it.
  let failedTokenAttempts = 0;

  const nowMs = () => dependencies.clock().getTime();
  const base = (live: LiveCall) => ({ firm: live.route.slug, call_sid: live.incoming.callSid });

  const clearTimer = (live: LiveCall, name: keyof LiveCall["timers"]) => {
    live.timers[name]?.();
    delete live.timers[name];
  };

  const closeSocket = (live: LiveCall, code: number, reason: string) => {
    try {
      live.socket?.close(code, reason);
    } catch {
      // Already closed.
    }
  };

  // ------------------------------------------------------------ what was heard

  /** Starts a new reply: what's said next is one reply, for the interrupt and the same-answer checks. */
  const startReply = (live: LiveCall) => {
    const now = nowMs();
    live.lastReply = { text: "", shortestEndMs: Math.max(live.playback.shortestEndMs, now), cutHeard: null };
    live.lastReplyStartedAtMs = now;
  };

  /**
   * Notes words sent to be spoken (playback.ts). They play after anything
   * still playing. A fresh line starts a new reply, and other words join
   * the reply in progress.
   */
  const noteSpeech = (live: LiveCall, text: string, fresh: boolean) => {
    if (fresh || !live.lastReply) startReply(live);
    live.playback = queueSpeech(live.playback, text, nowMs(), {
      fastestMsPerCharacter: timings.greetingMsPerCharacter,
      slowestMsPerCharacter: timings.playbackMsPerCharacter,
    });
    const reply = live.lastReply ?? { text: "", shortestEndMs: 0, cutHeard: null };
    live.lastReply = { text: `${reply.text}${reply.text.length > 0 && !/\s$/.test(reply.text) && !/^\s/.test(text) ? " " : ""}${text}`, shortestEndMs: live.playback.shortestEndMs, cutHeard: reply.cutHeard };
  };

  /** Notes each token as the SDK takes it to send. */
  async function* notedTokens(live: LiveCall, tokens: AsyncIterable<string>): AsyncGenerator<string> {
    for await (const token of tokens) {
      noteSpeech(live, token, false);
      yield token;
    }
  }

  /** Says one line with the SDK's sendResponse, noted as spoken. */
  const sayLine = (live: LiveCall, conversationId: string, text: string, fresh: boolean): Promise<void> => {
    leaveOffer(live);
    noteSpeech(live, text, fresh);
    return live.runtime.voiceChannel.sendResponse(conversationId as ConversationId, text);
  };

  /** When the SDK hands a prompt over, when it arrived on the socket. A prompt that came some other way arrived now. */
  const arrivalOf = (live: LiveCall, text: string): number => {
    const index = live.promptArrivals.findIndex((arrival) => arrival.text === text);
    if (index === -1) return nowMs();
    const arrival = live.promptArrivals[index]!;
    live.promptArrivals.splice(0, index + 1);
    return arrival.atMs;
  };

  /** Whether the caller heard something the assistant said after their last answer, in full, before this prompt. */
  const heardSinceLastAnswer = (live: LiveCall, arrivedAtMs: number): boolean => {
    const reply = live.lastReply;
    if (!reply || reply.text.trim().length === 0 || !live.lastAnswer || live.lastReplyStartedAtMs < live.lastAnswer.atMs) return false;
    if (reply.cutHeard !== null) return heardInFull(reply.text, reply.cutHeard);
    return arrivedAtMs >= reply.shortestEndMs;
  };

  /** Where a reminder call's opening was, and whether its visit question was heard, when a prompt arrived. */
  const hearingOf = (live: LiveCall, arrivedAtMs: number): PromptHearing => {
    const outbound = live.outbound;
    if (!outbound) return {};
    const hearing: PromptHearing = {};
    if (outbound.gate.stage === "identity" && live.openingAtMs !== null) {
      const elapsed = arrivedAtMs - live.openingAtMs;
      const rate = timings.greetingMsPerCharacter;
      const firmName = live.workspace.firmName;
      hearing.opening =
        elapsed < greetingShortestMs(openingThroughName(firmName, outbound.policyholderName), rate)
          ? "before_name"
          : elapsed < greetingShortestMs(outboundOpening(firmName, outbound.policyholderName), rate)
            ? "playing"
            : "finished";
    }
    const reply = live.lastReply;
    const lastLine =
      reply && reply.cutHeard !== null && !heardInFull(reply.text, reply.cutHeard)
        ? "cut"
        : reply && reply.cutHeard === null && arrivedAtMs < reply.shortestEndMs
          ? "playing"
          : "heard";
    if (outbound.gate.stage === "visit") hearing.visitQuestion = lastLine;
    if (outbound.gate.stage === "identity" && outbound.gate.whoAnswers + outbound.gate.unclearAnswers > 0) hearing.identityQuestion = lastLine;
    return hearing;
  };

  /** Puts back the last assistant entry an interrupt trimmed, once the caller has heard all of it. */
  const restoreTrimmedReply = (live: LiveCall, text: string | null) => {
    const untrimmed = text ?? live.untrimmedAssistantText;
    live.untrimmedAssistantText = null;
    const last = live.state?.transcript.at(-1);
    if (!live.state || untrimmed === null || !last || last.from !== "assistant") return;
    live.state = { ...live.state, transcript: [...live.state.transcript.slice(0, -1), { ...last, text: untrimmed }] };
  };

  // ------------------------------------------------------------ storage

  const storedOf = (live: LiveCall): StoredLiveCall => ({
    version: 1,
    kind: "live",
    fields: live.fields,
    publicHost: live.publicHost,
    firm: live.route.slug,
    startedAtMs: live.startedAtMs,
    token: live.token ? { digest: [...live.token.digest], expiresAtMs: live.token.expiresAtMs, used: live.token.used } : null,
    failedTokenAttempts,
    socketOpened: live.socketOpened,
    conversationId: live.conversationId,
    conversationRecorded: live.conversationRecord === "recorded" || live.conversationRecord === "seen" ? live.recordedConversationId : null,
    conversationRecord: live.conversationRecord,
    state: live.state,
    stateLoaded: live.stateLoaded,
    totals: live.totals,
    spokenCharacters: live.spokenCharacters,
    firstTokenMs: live.firstTokenMs,
    interrupts: live.interrupts,
    ending: live.ending,
    flags: [...live.flags],
    receipt: live.receiptState,
    ...(live.outbound ? { outbound: live.outbound } : {}),
  });

  /** Writes what the call has now. Writes run in order. A failed write is logged, and the call goes on. */
  const persist = (live: LiveCall): Promise<void> => {
    const record = storedOf(live);
    // Activity moves the alarm on, so a call that stops getting callbacks is closed after the limit.
    live.persisting = live.persisting
      .then(() => storage.put(STORED_CALL_KEY, record))
      .then(() => storage.setAlarm(storedCallLimitMs(timings)))
      .catch((error: unknown) => log({ event: "voice.records_failed", ...base(live), record: "call_storage", error: errorName(error) }));
    return live.persisting;
  };

  /** Replaces the record with one that holds no number, state, or history, once the call's records are written. */
  const persistClosed = (live: LiveCall): Promise<void> => {
    const record: StoredClosedCall = { version: 1, kind: "closed", firm: live.route.slug, callSid: live.incoming.callSid, ending: live.ending, receipt: live.receiptState };
    live.persisting = live.persisting
      .then(() => storage.put(STORED_CALL_KEY, record))
      .then(() => storage.deleteAlarm())
      .catch((error: unknown) => log({ event: "voice.records_failed", ...base(live), record: "call_storage", error: errorName(error) }));
    return live.persisting;
  };

  // ------------------------------------------------------------ ending

  /** Writes the call's state and its one receipt. Runs once, and once across a restart. Never throws. */
  const finalize = (live: LiveCall): Promise<void> => {
    live.endedAtMs ??= nowMs();
    live.finalized ??= (async () => {
      clearTimer(live, "timeLimit");
      clearTimer(live, "silence");
      // A turn still running when the caller hung up finishes first, so its
      // tokens and outcome count.
      if (live.currentTurn) await live.currentTurn;
      if (live.conversationRecording) await live.conversationRecording;
      await Promise.all(live.pendingRecords);
      const records = live.workspace.records;
      if (!dependencies.sharedCaller && live.totals.turns > 0 && live.state && live.state.appointmentId !== null) {
        try {
          // A later text can pick only what was surely heard, and a yes by text doesn't answer the call's question.
          leaveOffer(live);
          const { asked: _asked, askedUnheard: _unheard, ...state } = live.state;
          await records.saveState(live.incoming.callerNumber, { ...state, offeredSlots: state.offeredSlots.slice(0, state.heardTimes) });
          live.stateSaved = true;
        } catch (error) {
          log({ event: "voice.records_failed", ...base(live), record: "conversation_state", error: errorName(error) });
        }
      }
      live.voiceSeconds = voiceSecondsOf(live.startedAtMs, live.endedAtMs ?? nowMs());
      const receipt = callReceipt(live.totals, live.spokenCharacters, live.firstTokenMs.length > 0 ? Math.max(...live.firstTokenMs) : null, live.ending);
      if (live.receiptState === "writing") {
        // A write started before a restart and its answer was never stored.
        // It may have landed, so it's never sent again.
        live.receipt = "unknown";
        log({ event: "voice.records_failed", ...base(live), record: "receipt", error: "the receipt write was interrupted by a restart" });
      } else if (live.receiptState !== "not_written") {
        live.receipt = live.receiptState;
      } else if (receipt) {
        live.receiptState = "writing";
        await persist(live);
        try {
          live.receipt = await live.workspace.recordCallReceipt(
            receipt,
            live.voiceSeconds,
            live.outbound ? { reminderId: live.outbound.reminderId } : undefined,
          );
          live.receiptState = live.receipt;
        } catch (error) {
          live.receipt = "failed";
          live.receiptState = "failed";
          log({ event: "voice.records_failed", ...base(live), record: "receipt", error: errorName(error) });
        }
      }
      const firstTokens = live.firstTokenMs;
      log({
        event: "voice.call_ended",
        ...base(live),
        voice_seconds: live.voiceSeconds,
        turns: live.totals.turns,
        interrupts: live.interrupts,
        ending: live.ending,
        outcome: live.totals.outcome,
        receipt: live.receipt,
        restored: live.restored,
        first_token_ms_max: firstTokens.length > 0 ? Math.max(...firstTokens) : null,
        model_latency_ms: Math.round(live.totals.modelLatencyMs),
      });
      await persistClosed(live);
    })();
    return live.finalized;
  };

  /**
   * Says a last line and ends the Conversation Relay session. The line goes
   * out with the SDK's sendResponse, and the `end` message rides the SDK's
   * pending-handoff slot, so it's sent only after the line. Twilio then
   * posts the action callback, which answers with a hangup. If Twilio hasn't
   * closed the socket after closeGraceMs, the object closes it.
   */
  const endCall = async (live: LiveCall, reason: CallEnding, text: string): Promise<void> => {
    if (live.ending) return;
    live.ending = reason;
    void persist(live);
    clearTimer(live, "silence");
    log({ event: "voice.call_ending", ...base(live), reason });
    const conversationId = live.conversationId;
    const session = conversationId && live.socket ? live.runtime.voiceChannel.getConversationSession(conversationId as ConversationId) : undefined;
    if (conversationId && session) {
      session.pendingHandoffData = endMessage(reason);
      live.spokenReplies.push(text);
      try {
        await sayLine(live, conversationId, text, true);
      } catch {
        closeSocket(live, 1000, "call ended");
      }
    } else {
      closeSocket(live, 1000, "call ended");
    }
    live.timers.closeGrace = scheduler.after(timings.closeGraceMs, () => closeSocket(live, 1000, "call ended"));
  };

  // ------------------------------------------------------------ silence

  /**
   * The silence check. It starts when everything the assistant said has
   * finished playing, by the slow estimate (playback.ts), never when the
   * words were sent, so "Are you still there?" never talks over the
   * assistant. Only the socket's messages and the turns it starts arm it.
   */
  const armSilence = (live: LiveCall) => {
    clearTimer(live, "silence");
    if (live.ending || live.socketClosed) return;
    live.timers.silence = scheduler.after(silenceDelayMs(live.playback, nowMs(), timings.silenceMs), () => {
      if (live.currentTurn || live.ending) return;
      // More was said since the check started, so it starts again from its end.
      if (nowMs() < live.playback.longestEndMs) {
        armSilence(live);
        return;
      }
      live.silentStretches += 1;
      if (live.silentStretches >= 2) {
        void endCall(live, "silence", SPOKEN.silenceGoodbye);
        return;
      }
      const conversationId = live.conversationId;
      if (!conversationId) {
        void endCall(live, "silence", SPOKEN.silenceGoodbye);
        return;
      }
      const stillThere = live.outbound && live.outbound.gate.stage === "identity" ? outboundStillThere(live.outbound.policyholderName) : SPOKEN.stillThere;
      live.spokenReplies.push(stillThere);
      sayLine(live, conversationId, stillThere, true).then(
        () => armSilence(live),
        () => undefined,
      );
    });
  };

  // ------------------------------------------------------------ the conversation

  /**
   * Records the call's Twilio conversation for the routed firm, once per
   * id. The id comes from the SDK: in orchestrated mode (every firm has a
   * Conversation Configuration) it's the conversation the SDK pre-created
   * for the call when it built the TwiML, or the one it found by CallSid
   * after the socket's setup message. A conversation already recorded for
   * another firm is a routing error, and the call ends.
   */
  const noteConversation = (live: LiveCall, conversationId: string): Promise<void> => {
    if (live.recordedConversationId === conversationId && live.conversationRecording) return live.conversationRecording;
    live.recordedConversationId = conversationId;
    live.conversationRecording = (async () => {
      try {
        live.conversationRecord = await live.workspace.records.recordConversation({
          conversationId,
          channel: "voice",
          phone: live.incoming.callerNumber,
          callSid: live.incoming.callSid,
        });
      } catch (error) {
        live.conversationRecord = "failed";
        log({ event: "voice.records_failed", ...base(live), record: "channel_conversation", error: errorName(error) });
        return;
      }
      void persist(live);
      if (live.conversationRecord === "another_firm") {
        log({ event: "voice.routing_refused", ...base(live), reason: "conversation_of_another_firm" });
        if (!live.ending) void endCall(live, "failure", SPOKEN.unavailable);
      }
    })();
    return live.conversationRecording;
  };

  // ------------------------------------------------------------ turns

  const wroteAnything = (result: TurnResult): boolean =>
    result.handoff !== null || result.actions.some((action) => action.kind !== "slots_offered");

  /** Timing and outcome for the log. No content: no words, numbers, or ids beyond the call's own. */
  const logTurn = (live: LiveCall, result: TurnResult) => {
    const timing = result.receipt.timing;
    const timingFields = {
      model_calls: result.receipt.modelCalls,
      classifier_ms: timing?.classifierMs ?? null,
      model_ms: (timing?.modelCallMs ?? []).map((milliseconds) => Math.round(milliseconds)).join(","),
      tool_ms: (timing?.toolCallMs ?? []).map((entry) => Math.round(entry.ms)).join(","),
      turn_ms: timing ? Math.round(timing.totalMs) : null,
      // Parameter names only, such as output_config.effort, when the model rejected one and the call was sent again without it.
      ...(result.receipt.droppedParameters && result.receipt.droppedParameters.length > 0 ? { dropped_parameters: result.receipt.droppedParameters.join(",") } : {}),
    };
    log({ event: "voice.turn_done", ...base(live), outcome: result.outcome, flags: result.flags.join(","), ...timingFields });
    if (dependencies.debugTurns) {
      log({
        event: "voice.turn_debug",
        ...base(live),
        tools: result.receipt.toolNames.join(","),
        outcome: result.outcome,
        handoff_reason: result.handoff?.reason ?? null,
        flags: result.flags.join(","),
        injection_signals: result.injectionSignals.map((signal) => signal.signal).join(","),
        tool_timing: (timing?.toolCallMs ?? []).map((entry) => `${entry.name}:${Math.round(entry.ms)}`).join(","),
        ...timingFields,
      });
    }
  };

  /** One run of the core for a caller's text. Its tokens count toward the call's receipt either way. */
  const runCore = async (
    live: LiveCall,
    text: string,
    receivedAt: Date,
    mayRunAgain: boolean,
    stopped: () => boolean,
    acknowledge: () => void,
    onReplySentence: (sentence: string) => void,
  ): Promise<TurnResult> => {
    const { workspace } = live;
    const { model, topicClassifier } = dependencies.models();
    const result = await handleTurn(
      {
        firmId: workspace.firmId,
        senderPhone: live.incoming.callerNumber,
        message: text,
        channel: "voice",
        receivedAt,
        ...(live.state ? { state: live.state } : {}),
      },
      {
        port: workspace.port,
        model,
        ...(topicClassifier ? { topicClassifier } : {}),
        // A newer prompt stops the turn before any write, so it can run
        // again with everything the caller said. A turn the call stopped
        // waiting for (the hard limit) stops the same way.
        superseded: () => stopped() || (mayRunAgain && live.prompts.newerArrived()),
        acknowledge,
        // The model's own words go out a screened sentence at a time, as
        // the model writes them (src/agent/reply-stream.ts).
        onReplySentence,
      },
    );
    live.totals = addTurn(live.totals, result.receipt);
    for (const flag of result.flags) live.flags.add(flag);
    logTurn(live, result);
    return result;
  };

  /**
   * A turn that took too long: the hard limit passed, or the model call
   * timed out. The caller hears the fixed handoff reply and the call stays
   * open, and a handoff is recorded so a person calls back.
   */
  const handOffSlowTurn = async (live: LiveCall, context: ConversationContext | null, stage: "hard_limit" | "model_timeout"): Promise<string> => {
    const { workspace } = live;
    log({ event: "voice.turn_too_slow", ...base(live), stage });
    live.flags.add("turn_too_slow");
    live.totals = { ...addSlowTurn(live.totals), outcome: "handed_to_person" };
    if (context) {
      try {
        await workspace.port.recordHandoff({
          firmId: context.firm.id,
          policyholderId: context.policyholder.id,
          appointmentId: context.appointment.id,
          claimId: context.claim.id,
          topic: null,
          reason: "technical",
          summary: "The assistant took too long to answer on a call.",
          channel: "voice",
          createdAt: dependencies.clock().toISOString(),
        });
      } catch (error) {
        log({ event: "voice.records_failed", ...base(live), record: "handoff", error: errorName(error) });
      }
    }
    return SPOKEN.failureStaying(workspace.firmName);
  };

  const runTurn = async (
    live: LiveCall,
    conversationId: string,
    message: string,
    session: ConversationSession,
    abortSignal: AbortSignal | undefined,
  ): Promise<void> => {
    const { workspace, runtime } = live;
    const caller = live.incoming.callerNumber;
    let spokenEnding: CallEnding | null = null;
    // Everything this turn says is one reply.
    startReply(live);
    // The turn's reply on the socket. It opens on the first streamed
    // sentence, or on the whole reply when nothing was streamed.
    const outgoing = replyOnSocket(live, conversationId, abortSignal);
    let sentencesSent = 0;
    /** Set when the call stopped waiting for the turn. Nothing more of its reply is sent. */
    let abandoned = false;
    /** Set once a short line (the acknowledgement or the holding line) was said this turn. */
    let fillerSaid = false;
    let watch: ReturnType<typeof watchTurn> | null = null;
    // The first reply of an incoming call opens with the firm's
    // introduction when the caller may not have heard the greeting
    // (greeting.ts). Whatever is said first this turn carries it.
    const firstReplyOfCall = !live.outbound && live.totals.turns === 0;
    const promptAtMs = live.promptStartedAtMs ?? nowMs();
    const spokeOverGreeting =
      firstReplyOfCall &&
      promptDuringGreeting({
        greeting: SPOKEN.greeting(workspace.firmName),
        answeredAtMs: live.startedAtMs,
        promptAtMs,
        msPerCharacter: timings.greetingMsPerCharacter,
      });
    const introduceBecause = introductionReason({ firstReplyOfCall, promptDuringGreeting: spokeOverGreeting });
    /** True until the introduction the turn owes has been said. */
    let introductionOwed = introduceBecause !== null;
    let introductionInStream = false;
    if (introduceBecause) {
      log({ event: "voice.introduced", ...base(live), reason: introduceBecause, prompt_ms: Math.max(0, Math.round(promptAtMs - live.startedAtMs)) });
    }
    /** Opens the text with the introduction once, when it's owed. */
    const introduce = (text: string): string => {
      if (!introductionOwed) return text;
      introductionOwed = false;
      return withIntroduction(text, workspace.firmName);
    };
    const sayFiller = (line: string, logged: boolean) => {
      if (fillerSaid || sentencesSent > 0 || abandoned || abortSignal?.aborted) return;
      fillerSaid = true;
      watch?.spoke();
      if (logged) log({ event: "voice.turn_holding", ...base(live) });
      const words = introduce(line);
      live.spokenReplies.push(words);
      sayLine(live, conversationId, words, false).catch(() => undefined);
    };
    const onReplySentence = (sentence: string) => {
      if (abandoned) return;
      let words = speakable(sentence);
      if (words.length === 0) return;
      if (sentencesSent === 0 && !fillerSaid && introductionOwed) {
        words = introduce(words);
        introductionInStream = true;
      }
      watch?.spoke();
      // Sentences after the first carry the space between them.
      outgoing.send([sentencesSent > 0 ? ` ${words}` : words]);
      sentencesSent += 1;
    };
    try {
      if (!live.stateLoaded) {
        // The state the SMS channel stores for this firm and policyholder,
        // so a caller who texted earlier carries on where they left off.
        // A shared demonstration caller starts fresh on every call.
        live.state = dependencies.sharedCaller ? null : notHeardOnCall(await workspace.records.loadState(caller));
        live.stateLoaded = true;
      }
      // Fragments of one thought arrive as separate prompts. Wait a moment
      // and merge what arrives (prompt-settling.ts).
      let text = await live.prompts.settle(message);
      const acknowledgement = dependencies.acknowledgement === undefined ? SPOKEN.acknowledgement : dependencies.acknowledgement;
      const acknowledge = () => {
        if (acknowledgement) sayFiller(acknowledgement, false);
      };
      let receivedAt = dependencies.clock();
      // The context before the turn, for the spoken templates. The core
      // loads its own copy, and nothing here decides what it does.
      let lookup: ContextLookup = await workspace.port.loadContext({ firmId: workspace.firmId, senderPhone: caller, now: receivedAt });
      const turnWatch = watchTurn({
        firstSentenceBudgetMs: timings.firstSentenceBudgetMs,
        hardLimitMs: timings.turnHardLimitMs,
        scheduler,
        onHold: () => sayFiller(SPOKEN.holding, true),
      });
      watch = turnWatch;
      const stopped = () => abandoned;
      const core = (async () => {
        let run = 0;
        let result: TurnResult = await runCore(live, text, receivedAt, run < MAX_TURN_RERUNS, stopped, acknowledge, onReplySentence);
        // Nothing was written or said, and the caller said more: run the turn
        // again with all of it. A turn that wrote anything, or already spoke
        // part of its reply, is never merged.
        while (
          !abandoned &&
          run < MAX_TURN_RERUNS &&
          result.streamedReply.length === 0 &&
          (result.flags.includes("superseded") || (!wroteAnything(result) && live.prompts.newerArrived()))
        ) {
          run += 1;
          // The discarded run spent tokens, which count. It isn't a turn.
          live.state = { ...(live.state ?? initialConversationState), tokensUsed: result.nextState.tokensUsed };
          live.totals = { ...live.totals, turns: live.totals.turns - 1, promptCharacters: live.totals.promptCharacters - result.receipt.inboundCharacters };
          text = live.prompts.absorbNewer(text);
          receivedAt = dependencies.clock();
          lookup = await workspace.port.loadContext({ firmId: workspace.firmId, senderPhone: caller, now: receivedAt });
          result = await runCore(live, text, receivedAt, run < MAX_TURN_RERUNS, stopped, acknowledge, onReplySentence);
        }
        return result;
      })();
      const finished = await Promise.race([core.then((result) => ({ kind: "done" as const, result })), turnWatch.hardLimit.then(() => ({ kind: "expired" as const }))]);
      turnWatch.finish();
      const context: ConversationContext | null = lookup.kind === "found" ? lookup.context : null;

      if (finished.kind === "expired") {
        // The call stops waiting. The core stops before any write (stopped()
        // is true), and when it returns, its tokens still count.
        abandoned = true;
        live.pendingRecords.push(
          core.then(
            (late) => {
              live.state = { ...(live.state ?? initialConversationState), tokensUsed: late.nextState.tokensUsed };
            },
            () => undefined,
          ),
        );
        // Nothing said yet carries the introduction, so it opens this line when it's owed.
        const line = introduce(await handOffSlowTurn(live, context, "hard_limit"));
        live.lastReplyText = line;
        leaveOffer(live);
        live.spokenReplies.push(line);
        const tokens = spokenTokens(line);
        outgoing.send(sentencesSent > 0 ? tokens.map((token, index) => (index === 0 ? ` ${token}` : token)) : tokens);
        await outgoing.end();
        return;
      }

      const result = finished.result;
      live.state = result.nextState;
      const streamed = result.streamedReply.length > 0;
      // The model didn't answer in time and nothing was written: the caller
      // hears the fixed handoff reply, and a person is asked to call back.
      const timedOut = result.flags.includes("model_timeout") && result.outcome !== "handed_off" && !wroteAnything(result);
      // After a streamed reply, only what the turn added (a replacement
      // after a cut, or a fixed reply after the model's first words) is
      // left to say. It's chosen the same way a whole reply is.
      const spoken = timedOut
        ? { text: await handOffSlowTurn(live, context, "model_timeout"), endsCall: null }
        : streamed && result.replyAfterStream.length === 0
          ? { text: "", endsCall: null }
          : spokenReplyFor({
              result: streamed ? { ...result, reply: result.replyAfterStream } : result,
              context,
              firmName: workspace.firmName,
              callerKnown: lookup.kind !== "unknown_sender",
              now: receivedAt,
              outbound: live.outbound !== null,
            });
      if (spoken.endsCall === "unknown_caller") {
        // A handoff for the number, so a person can follow up as the caller
        // is told. At most one a day per number (the database decides). It
        // runs while the reply streams, and the call's end waits for it. The
        // log names the answer, never the number.
        live.pendingRecords.push(
          workspace.records
            .recordUnmatchedHandoff({ phone: caller, channel: "voice", summary: unmatchedHandoffSummary("voice") })
            .then(
              (answer) => {
                live.unmatchedHandoff = answer;
                log({ event: "voice.unknown_caller", ...base(live), handoff: answer });
              },
              (error: unknown) => {
                live.unmatchedHandoff = "failed";
                log({ event: "voice.unknown_caller", ...base(live), handoff: "failed" });
                log({ event: "voice.records_failed", ...base(live), record: "unmatched_handoff", error: errorName(error) });
              },
            ),
        );
      }
      if (spoken.endsCall) {
        spokenEnding = spoken.endsCall;
        live.ending = spoken.endsCall;
        // Sent by the SDK as Conversation Relay's `end` message once the
        // reply has streamed.
        session.pendingHandoffData = endMessage(spoken.endsCall);
        log({ event: "voice.call_ending", ...base(live), reason: spoken.endsCall });
      }
      const replyText = spoken.text.length > 0 ? introduce(spoken.text) : spoken.text;
      const streamedText = streamed ? speakable(result.streamedReply) : "";
      const said = [introductionInStream ? withIntroduction(streamedText, workspace.firmName) : streamedText, replyText].filter(Boolean).join(" ");
      live.spokenReplies.push(said);
      live.lastReplyText = said;
      const offer = timedOut ? undefined : result.actions.find((action) => action.kind === "slots_offered" || (action.kind === "times_asked" && action.slots.length === 1));
      live.spokenList = offer && "slots" in offer && offer.slots.length > 0 ? { text: said, slots: offer.slots } : null;
      if (replyText.length > 0) {
        const tokens = spokenTokens(speechText(replyText));
        outgoing.send(sentencesSent > 0 ? tokens.map((token, index) => (index === 0 ? ` ${token}` : token)) : tokens);
      }
      await outgoing.end();
    } catch (error) {
      log({ event: "voice.turn_failed", ...base(live), error: errorName(error) });
      watch?.finish();
      await outgoing.end().catch(() => undefined);
      if (!live.ending) {
        spokenEnding = "failure";
        live.ending = "failure";
        session.pendingHandoffData = endMessage("failure");
        live.spokenReplies.push(SPOKEN.unavailable);
        const fallback = replyOnSocket(live, conversationId, abortSignal);
        fallback.send(spokenTokens(SPOKEN.unavailable));
        await fallback.end().catch(() => undefined);
      }
    }
    if (spokenEnding && session.pendingHandoffData) {
      // The caller interrupted the last line, so the SDK kept the end
      // message. A short goodbye carries it.
      await sayLine(live, conversationId, "Goodbye.", false).catch(() => closeSocket(live, 1000, "call ended"));
    }
    if (spokenEnding) live.timers.closeGrace = scheduler.after(timings.closeGraceMs, () => closeSocket(live, 1000, "call ended"));
  };

  /** One reply on the socket, through the SDK's sendStreamingResponse (outgoing-reply.ts). */
  const replyOnSocket = (live: LiveCall, conversationId: string, abortSignal: AbortSignal | undefined): OutgoingReply =>
    createOutgoingReply({
      stream: (tokens, signal) =>
        live.runtime.voiceChannel.sendStreamingResponse(conversationId as ConversationId, notedTokens(live, tokens), signal ? { signal } : undefined),
      signal: abortSignal,
      pacingMs: timings.tokenPacingMs,
      sleep,
    });

  /** Notes how many of the times just said the caller surely heard, after words were cut short. */
  const trimOffer = (live: LiveCall) => {
    const heard = live.listCutHeard;
    live.listCutHeard = null;
    if (heard === null || !live.state || !live.spokenList) return;
    const { text, slots } = live.spokenList;
    // The words heard can start with "One moment.", said before the list in the same reply.
    const count = Math.max(timesHeard(text, heard, slots.length), timesHeard(live.lastReply?.text ?? text, heard, slots.length));
    live.state = timesSurelyHeard(live.state, slots.length, count);
  };

  /**
   * What the caller had surely heard of the offered times when they began to
   * talk, with no report of an interrupt, or before a late one. Every guess
   * errs toward "not heard", which costs one question: the slowest speaking
   * rate for the list, and for the caller's own words, which end before the
   * prompt arrives.
   */
  const noteSpokenOver = (live: LiveCall, message: string, arrivedAtMs: number) => {
    // A report for a reply that's still ending is applied before the next turn reads the offer.
    trimOffer(live);
    const reply = live.lastReply;
    if (!live.spokenList || !reply || reply.cutHeard !== null) return;
    const rate = timings.playbackMsPerCharacter;
    if (rate === 0) return;
    // An empty message is another line about to be said, now.
    const beganAtMs = message.length === 0 ? arrivedAtMs : beganSpeakingAtMs(message, arrivedAtMs, live.spokenList.slots.length === 1 ? "likely" : "careful");
    const sayingMs = [...reply.text].length * rate;
    const startedAtMs = live.playback.longestEndMs - sayingMs;
    if (beganAtMs >= live.playback.longestEndMs) return;
    live.listCutHeard = reply.text.slice(0, Math.max(0, Math.floor((beganAtMs - startedAtMs) / rate)));
    trimOffer(live);
  };

  /**
   * Another line is about to be said, so an interrupt from now on is about
   * that line and not the open times. A question about one time is asked
   * again before a yes counts, since the yes may answer the new line.
   */
  const leaveOffer = (live: LiveCall, now = nowMs()) => {
    noteSpokenOver(live, "", now);
    live.spokenList = null;
    if (live.state?.asked !== undefined) live.state = { ...live.state, askedUnheard: true };
  };

  /** Trims the history, and the times on offer, to what the caller heard, once the turn has its state. */
  const applyInterruption = (live: LiveCall) => {
    trimOffer(live);
    const heard = live.pendingInterruption;
    live.pendingInterruption = null;
    if (heard === null || !live.state || live.lastReplyText === null) return;
    const before = live.state.transcript.at(-1);
    live.state = historyAfterInterrupt(live.state, live.lastReplyText, heard);
    const after = live.state.transcript.at(-1);
    // Kept, so a reply said again in full can put the whole of it back.
    if (before && after && before.from === "assistant" && before.text !== after.text) live.untrimmedAssistantText = before.text;
  };

  // ------------------------------------------------------------ the reminder call's gate

  /**
   * Whether code answers this prompt before the core: an opt-out on any
   * call, the identity check and the visit question on a reminder call, or
   * the caller's last answer heard again on any call.
   */
  const gateFor = (live: LiveCall, message: string, arrivedAtMs: number): "opt_out" | "outbound" | "same_answer" | null => {
    if (isSpokenOptOut(message)) return "opt_out";
    if (live.outbound && live.outbound.gate.stage !== "conversation") return "outbound";
    if (sameAnswer({ previous: live.lastAnswer, text: message, atMs: arrivedAtMs, heardSincePrevious: heardSinceLastAnswer(live, arrivedAtMs) })) return "same_answer";
    return null;
  };

  /**
   * The caller's last answer heard again (playback.ts). It isn't a turn.
   * When it cut the reply to that answer short, the part the caller didn't
   * hear is said again in code, and the history gets the whole reply back.
   * The model never sees the fragment.
   */
  const runSameAnswer = async (live: LiveCall, conversationId: string): Promise<void> => {
    const reply = live.lastReply;
    const rest = reply && reply.cutHeard !== null ? unheardRest(reply.text.trim(), reply.cutHeard) : null;
    log({ event: "voice.prompt_dropped", ...base(live), reason: "same_answer", asked_again: rest !== null });
    if (rest === null) return;
    restoreTrimmedReply(live, null);
    if (live.spokenList && live.state) {
      // The whole list is on offer again, unless this is cut short too.
      const { heardTimes: _heard, askedUnheard: _unheard, ...state } = live.state;
      live.state = state;
      live.spokenList = { text: rest, slots: live.spokenList.slots };
    }
    live.spokenReplies.push(rest);
    startReply(live);
    const outgoing = replyOnSocket(live, conversationId, undefined);
    outgoing.send(spokenTokens(rest));
    await outgoing.end().catch(() => undefined);
  };

  /** The visit a reminder call read once identity was confirmed, read again when this object doesn't hold it. */
  const visitOf = async (live: LiveCall): Promise<ConfirmedVisit | null> => {
    if (live.visit) return live.visit;
    const outbound = live.outbound;
    const reminders = live.workspace.reminders;
    if (!outbound || !reminders) return null;
    try {
      live.visit = await reminders.visit(outbound.reminderId, live.incoming.callSid);
    } catch (error) {
      log({ event: "voice.records_failed", ...base(live), record: "reminder_visit", error: errorName(error) });
    }
    return live.visit;
  };

  /** Records how a reminder call went, once. The first outcome wins in the database too. */
  const recordReminderOutcome = (live: LiveCall, outcome: GateOutcome) => {
    const outbound = live.outbound;
    const reminders = live.workspace.reminders;
    if (!outbound || !reminders || outbound.outcome !== null) return;
    outbound.outcome = outcome;
    live.pendingRecords.push(
      reminders.outcome(outbound.reminderId, live.incoming.callSid, outcome).then(
        (answer) => log({ event: "voice.reminder_outcome", ...base(live), outcome, answer }),
        (error: unknown) => log({ event: "voice.records_failed", ...base(live), record: "reminder_outcome", error: errorName(error) }),
      ),
    );
  };

  /**
   * The policyholder confirmed who they are. The outcome "answered" is
   * recorded and awaited first, because the database gives the visit only
   * after it's on record. A refusal or a failed read reads as no visit, so
   * the call ends without naming one.
   */
  const confirmedVisit = async (live: LiveCall): Promise<ConfirmedVisit | null> => {
    const outbound = live.outbound;
    const reminders = live.workspace.reminders;
    if (!outbound || !reminders) return null;
    if (outbound.outcome === null) {
      outbound.outcome = "answered";
      try {
        const answer = await reminders.outcome(outbound.reminderId, live.incoming.callSid, "answered");
        log({ event: "voice.reminder_outcome", ...base(live), outcome: "answered", answer });
      } catch (error) {
        log({ event: "voice.records_failed", ...base(live), record: "reminder_outcome", error: errorName(error) });
        return null;
      }
    }
    try {
      live.visit = await reminders.visit(outbound.reminderId, live.incoming.callSid);
      return live.visit;
    } catch (error) {
      log({ event: "voice.records_failed", ...base(live), record: "reminder_visit", error: errorName(error) });
      return null;
    }
  };

  const runGate = async (
    live: LiveCall,
    conversationId: string,
    message: string,
    kind: "opt_out" | "outbound",
    session: ConversationSession,
    hearing: PromptHearing,
  ): Promise<"answered" | "turn"> => {
    const { workspace } = live;
    const caller = live.incoming.callerNumber;
    let step: GateStep;
    let askedAgain = false;
    if (kind === "opt_out" || !live.outbound) {
      step = { kind: "reply", gate: live.outbound?.gate ?? initialOutboundGate, reply: spokenOptOutReply(workspace.firmName), ends: "opted_out", outcome: "opted_out" };
    } else {
      step = outboundStep(live.outbound.gate, message, { firmName: workspace.firmName, policyholderName: live.outbound.policyholderName }, hearing);
      if (step.kind === "confirmed") step = visitQuestionStep(step.gate, workspace.firmName, await confirmedVisit(live));
      if (step.kind === "repeat_visit_question") {
        askedAgain = true;
        step = visitQuestionAgainStep(step.gate, workspace.firmName, await visitOf(live));
      }
    }
    if (live.outbound) live.outbound.gate = step.gate;
    if (step.kind === "turn") return "turn";
    if (step.kind === "wait") {
      // A pickup greeting over the opening, or a prompt over the visit
      // question while it plays. Nothing is said, and the call waits for an
      // answer to what it asked.
      log({ event: "voice.prompt_dropped", ...base(live), reason: live.outbound?.gate.stage === "visit" ? "visit_question_playing" : hearing.identityQuestion === "playing" ? "identity_question_playing" : "pickup_greeting" });
      return "answered";
    }
    if (askedAgain) {
      // The visit question was cut off before it was heard. It's asked
      // again, and the history holds it in place of the fragment.
      log({ event: "voice.asked_again", ...base(live), question: "visit", repeats: live.outbound?.gate.visitRepeats ?? 0 });
      live.untrimmedAssistantText = null;
      if (live.state) {
        const last = live.state.transcript.at(-1);
        const transcript = last && last.from === "assistant" ? live.state.transcript.slice(0, -1) : live.state.transcript;
        live.state = { ...live.state, transcript: [...transcript, { from: "assistant", text: step.reply }] };
      }
    }
    if (step.outcome === "opted_out") {
      // The number is opted out of calls before the goodbye is said. The
      // log names the count, never the number.
      try {
        live.optedOut = workspace.optOut ? await workspace.optOut(caller) : 0;
      } catch (error) {
        live.optedOut = "failed";
        log({ event: "voice.records_failed", ...base(live), record: "opt_out", error: errorName(error) });
      }
      log({ event: "voice.opted_out", ...base(live), policyholders: live.optedOut });
    }
    if (step.outcome) recordReminderOutcome(live, step.outcome);
    if (step.outcome === "answered" && step.ends === null && !live.stateLoaded) {
      try {
        live.state = notHeardOnCall(await workspace.records.loadState(caller));
        live.stateLoaded = true;
      } catch (error) {
        // Without the history, the next "yes" couldn't be tied to the visit
        // question. The call says so and ends, as a failed turn does.
        log({ event: "voice.turn_failed", ...base(live), error: errorName(error) });
        live.ending = "failure";
        session.pendingHandoffData = endMessage("failure");
        live.spokenReplies.push(SPOKEN.unavailable);
        await sayLine(live, conversationId, SPOKEN.unavailable, false).catch(() => closeSocket(live, 1000, "call ended"));
        live.timers.closeGrace = scheduler.after(timings.closeGraceMs, () => closeSocket(live, 1000, "call ended"));
        return "answered";
      }
    }
    const spoken = speechText(step.reply);
    if (step.outcome === "answered" && step.ends === null) {
      // The visit question goes into the history, so the next turn reads
      // "yes" as an answer to it.
      const state = live.state ?? initialConversationState;
      live.state = {
        ...state,
        transcript: [...state.transcript, { from: "policyholder", text: message }, { from: "assistant", text: step.reply }],
      };
    }
    if (step.ends && !live.ending) {
      // As a turn that ends the call does: the SDK sends the `end` message
      // after the reply.
      live.ending = step.ends;
      session.pendingHandoffData = endMessage(step.ends);
      log({ event: "voice.call_ending", ...base(live), reason: step.ends });
    }
    live.spokenReplies.push(spoken);
    live.lastReplyText = step.reply;
    leaveOffer(live);
    startReply(live);
    const outgoing = replyOnSocket(live, conversationId, undefined);
    outgoing.send(spokenTokens(spoken));
    await outgoing.end().catch(() => undefined);
    if (step.ends) {
      if (session.pendingHandoffData) {
        // The caller interrupted the last line, so the SDK kept the end message.
        await sayLine(live, conversationId, "Goodbye.", false).catch(() => closeSocket(live, 1000, "call ended"));
      }
      live.timers.closeGrace = scheduler.after(timings.closeGraceMs, () => closeSocket(live, 1000, "call ended"));
    }
    return "answered";
  };

  const registerHandlers = (live: LiveCall) => {
    const { tac, voiceChannel } = live.runtime;
    tac.onMessageReady(async ({ conversationId, message, session, abortSignal }) => {
      if (live.ending || live.socketClosed) return null;
      const arrivedAtMs = arrivalOf(live, message);
      // A prompt already merged into an earlier turn.
      if (live.prompts.take(message) === "skip") return null;
      live.conversationId = conversationId;
      // No turn runs until the conversation is known to be this firm's.
      await noteConversation(live, conversationId);
      if (live.conversationRecord === "another_firm" || live.ending) return null;
      clearTimer(live, "silence");
      live.silentStretches = 0;
      // The identity check and the visit question on a reminder call, "stop
      // calling me" on any call, and an answer heard twice are answered here
      // in code. None of them reaches the core.
      const hearing = hearingOf(live, arrivedAtMs);
      const gated = gateFor(live, message, arrivedAtMs);
      if (gated !== "same_answer") live.lastAnswer = { key: answerKey(message), atMs: arrivedAtMs };
      if (gated) {
        const gateTurn =
          gated === "same_answer"
            ? runSameAnswer(live, conversationId).then(() => "answered" as const)
            : runGate(live, conversationId, message, gated, session, hearing);
        live.currentTurn = gateTurn.then(() => undefined);
        let handled: "answered" | "turn" = "answered";
        try {
          handled = await gateTurn;
        } finally {
          live.currentTurn = null;
          if (handled === "answered") {
            live.promptStartedAtMs = null;
            applyInterruption(live);
            void persist(live);
            armSilence(live);
          }
        }
        if (handled === "answered") return null;
      }
      noteSpokenOver(live, message, arrivedAtMs);
      const turn = runTurn(live, conversationId, message, session, abortSignal);
      live.currentTurn = turn;
      try {
        await turn;
      } finally {
        live.currentTurn = null;
        live.promptStartedAtMs = null;
        applyInterruption(live);
        void persist(live);
        if (live.endAfterTurn && !live.ending) {
          void endCall(live, live.endAfterTurn, SPOKEN.timeLimit);
        } else {
          armSilence(live);
        }
      }
      // Null tells the SDK the reply was already sent.
      return null;
    });
    tac.onInterrupt(({ utteranceUntilInterrupt }) => {
      live.interrupts += 1;
      live.pendingInterruption = typeof utteranceUntilInterrupt === "string" ? utteranceUntilInterrupt : null;
      live.listCutHeard = live.pendingInterruption ?? "";
      // The speech stopped where the caller cut in, and the reply playing
      // was heard up to the words Conversation Relay reports.
      live.playback = silentPlayback(nowMs());
      if (live.lastReply && live.lastReply.cutHeard === null) live.lastReply = { ...live.lastReply, cutHeard: live.pendingInterruption ?? "" };
      // A turn still running applies it once its reply is in the history.
      if (!live.currentTurn) {
        applyInterruption(live);
        void persist(live);
      }
      log({ event: "voice.interrupted", ...base(live) });
    });
    voiceChannel.on("setup", ({ callSid }: { callSid: string }) => {
      // The socket was opened with this call's token. A setup for another
      // call on it is refused.
      if (callSid !== live.incoming.callSid) {
        socketRefusals.push("setup_for_another_call");
        live.ending = "failure";
        closeSocket(live, 1008, "wrong call");
      }
    });
    voiceChannel.on("webSocketConnected", ({ conversationId }: { conversationId: string }) => {
      live.conversationId ??= conversationId;
      void noteConversation(live, conversationId);
    });
    voiceChannel.onCallStatus((event) => {
      live.callStatuses.push(event.callStatus ?? "unknown");
    });
  };

  // ------------------------------------------------------------ requests

  const refuse = (reason: string, extra: Record<string, string | null> = {}): Response => {
    log({ event: "voice.call_refused", reason, ...extra });
    return twimlResponse(sayAndHangUp(SPOKEN.refused));
  };

  const armTimeLimit = (live: LiveCall) => {
    const remaining = Math.max(0, timings.maxCallMs - (nowMs() - live.startedAtMs));
    live.timers.timeLimit = scheduler.after(remaining, () => {
      if (live.currentTurn) live.endAfterTurn = "time_limit";
      else void endCall(live, "time_limit", SPOKEN.timeLimit);
    });
  };

  const startCall = async (
    incoming: IncomingCall,
    fields: Record<string, string>,
    route: FirmRoute,
    publicHost: string,
    startedAtMs: number,
  ): Promise<LiveCall | string> => {
    try {
      dependencies.models();
    } catch {
      return "model_configuration";
    }
    let workspace: VoiceWorkspace;
    try {
      workspace = await dependencies.openFirm(route);
    } catch {
      return "sign_in";
    }
    let runtime: VoiceRuntime;
    try {
      runtime = await dependencies.createRuntime(route, publicHost);
    } catch {
      return "agent_connect";
    }
    const live: LiveCall = {
      incoming,
      fields,
      route,
      workspace,
      runtime,
      publicHost,
      startedAtMs,
      restored: false,
      token: null,
      socket: null,
      socketOpened: false,
      socketClosed: false,
      conversationId: null,
      state: null,
      stateLoaded: false,
      totals: emptyCallTotals,
      currentTurn: null,
      ending: null,
      endAfterTurn: null,
      silentStretches: 0,
      promptStartedAtMs: null,
      firstTokenMs: [],
      interrupts: 0,
      finalized: null,
      receipt: null,
      receiptState: "not_written",
      voiceSeconds: null,
      spokenCharacters: 0,
      endedAtMs: null,
      stateSaved: false,
      callStatuses: [],
      actionCallbacks: 0,
      spokenReplies: [],
      lastReplyText: null,
      pendingInterruption: null,
      spokenList: null,
      listCutHeard: null,
      flags: new Set(),
      recordedConversationId: null,
      conversationRecording: null,
      conversationRecord: null,
      unmatchedHandoff: null,
      pendingRecords: [],
      persisting: Promise.resolve(),
      timers: {},
      prompts: createPromptGate({ settleMs: timings.settleMs, wait: sleep }),
      outbound: null,
      optedOut: null,
      playback: silentPlayback(startedAtMs),
      lastReply: null,
      lastReplyStartedAtMs: startedAtMs,
      lastAnswer: null,
      promptArrivals: [],
      untrimmedAssistantText: null,
      openingAtMs: null,
      visit: null,
    };
    registerHandlers(live);
    armTimeLimit(live);
    return live;
  };

  /**
   * Builds the call again from storage after a restart. The firm is routed
   * again from the stored signed fields with the server-side routing table,
   * and a call that now routes elsewhere is refused.
   */
  const restoreCall = async (stored: StoredLiveCall): Promise<LiveCall | string> => {
    const reading = stored.outbound ? readOutboundCall(stored.fields, dependencies.accountSid) : readIncomingCall(stored.fields, dependencies.accountSid);
    if (reading.kind === "invalid") return `restore_invalid_${reading.reason}`;
    const decision = stored.outbound ? routeOutboundCall(dependencies.routingTable, reading.call) : routeCall(dependencies.routingTable, reading.call);
    if (decision.kind === "refused") return `restore_${decision.reason}`;
    if (decision.route.slug !== stored.firm) return "restore_firm_changed";
    const started = await startCall(reading.call, stored.fields, decision.route, stored.publicHost, stored.startedAtMs);
    if (typeof started === "string") return `restore_${started}`;
    const live = started;
    live.restored = true;
    live.token = stored.token ? { digest: new Uint8Array(stored.token.digest), expiresAtMs: stored.token.expiresAtMs, used: stored.token.used } : null;
    failedTokenAttempts = stored.failedTokenAttempts;
    live.socketOpened = stored.socketOpened;
    live.conversationId = stored.conversationId;
    if (stored.conversationRecorded !== null) {
      live.recordedConversationId = stored.conversationRecorded;
      live.conversationRecording = Promise.resolve();
    }
    live.conversationRecord = (stored.conversationRecord as CallSnapshot["conversationRecord"]) ?? null;
    live.state = notHeardOnCall(stored.state);
    live.stateLoaded = stored.stateLoaded;
    live.totals = stored.totals;
    live.spokenCharacters = stored.spokenCharacters;
    live.firstTokenMs = [...stored.firstTokenMs];
    live.interrupts = stored.interrupts;
    live.ending = stored.ending;
    live.flags = new Set(stored.flags);
    live.receiptState = stored.receipt;
    // A record stored before the gate counted who-is-calling lines and repeats reads them as none.
    live.outbound = stored.outbound ? { ...stored.outbound, gate: { ...initialOutboundGate, ...stored.outbound.gate } } : null;
    log({ event: "voice.call_restored", ...base(live), turns: live.totals.turns, socket_opened: live.socketOpened, ending: live.ending });
    return live;
  };

  /** Reads the call back once per object, before the first request. A failed restore is tried again on the next request. */
  const ensureLoaded = (): Promise<void> => {
    loading ??= (async () => {
      let stored;
      try {
        stored = readStoredCall(await storage.get(STORED_CALL_KEY));
      } catch (error) {
        log({ event: "voice.records_failed", record: "call_storage", error: errorName(error) });
        loading = null;
        return;
      }
      if (!stored) return;
      if (stored.kind === "closed") {
        closedCall = stored;
        return;
      }
      const restored = await restoreCall(stored);
      if (typeof restored === "string") {
        log({ event: "voice.call_refused", reason: restored, firm: stored.firm });
        loading = null;
        return;
      }
      call = restored;
    })();
    return loading;
  };

  /** Issues a fresh single-use token and answers with the SDK's Conversation Relay TwiML. */
  const answerWithTwiml = async (live: LiveCall, greeting: string, reason: string): Promise<{ answered: boolean; response: Response }> => {
    // A retried webhook gets a fresh token, and the earlier one stops working.
    const token = createCallToken();
    live.token = { digest: await digestOf(token), expiresAtMs: nowMs() + timings.socketTokenLifetimeMs, used: false };
    const socketUrl = new URL(`wss://${live.publicHost}${VOICE_SOCKET_PATH}`);
    socketUrl.searchParams.set(SOCKET_CALL_SID_PARAMETER, live.incoming.callSid);
    socketUrl.searchParams.set(SOCKET_TOKEN_PARAMETER, token);
    let twiml: string;
    try {
      // On a reminder call the SDK is given the policyholder as From and the
      // firm as To, the way it reads an incoming call, so it opens the
      // conversation for the policyholder.
      const sdkFields = live.outbound ? { ...live.fields, From: live.incoming.callerNumber, To: live.incoming.calledNumber } : live.fields;
      twiml = await live.runtime.voiceChannel.handleIncomingCall(twiMLRequestFromForm(sdkFields), {
        hostTwimlOptions: {
          websocketUrl: socketUrl.toString(),
          actionUrl: `https://${live.publicHost}${VOICE_ACTION_CALLBACK_PATH}`,
          welcomeGreeting: greeting,
          // Line noise can't stop the greeting (greeting.ts). Later replies
          // keep Twilio's default, so a caller can still talk over them.
          welcomeGreetingInterruptible: WELCOME_GREETING_INTERRUPTIBLE,
        },
      });
    } catch (error) {
      live.token = null;
      return { answered: false, response: refuse(reason, { firm: live.route.slug, error: errorName(error) }) };
    }
    // The greeting is spoken by Conversation Relay from the TwiML, so its
    // characters are counted here. It plays first, from now.
    live.spokenCharacters += characterCount(greeting);
    live.playback = silentPlayback(nowMs());
    noteSpeech(live, greeting, true);
    // The token's digest is stored before Twilio sees the token.
    await persist(live);
    return { answered: true, response: twimlResponse(twiml) };
  };

  const handleIncomingCall = async (request: Request): Promise<Response> => {
    const envelope = (await request.json()) as IncomingCallEnvelope;
    const outboundRequest = envelope.outbound ?? null;
    const reading = outboundRequest ? readOutboundCall(envelope.fields, dependencies.accountSid) : readIncomingCall(envelope.fields, dependencies.accountSid);
    if (reading.kind === "invalid") return refuse(`invalid_${reading.reason}`);
    const incoming = reading.call;
    const decision = outboundRequest ? routeOutboundCall(dependencies.routingTable, incoming) : routeCall(dependencies.routingTable, incoming);
    if (decision.kind === "refused") return refuse(decision.reason);
    const route = decision.route;

    if (closedCall) return refuse("call_already_ended", { firm: closedCall.firm });
    const existing = call ?? (starting ? await starting : null);
    if (existing !== null) {
      if (typeof existing === "string") return refuse(existing);
      // The firm was fixed when this object took the call. A later webhook
      // can't move the call to another firm or another caller.
      if (
        existing.route.slug !== route.slug ||
        existing.incoming.callerNumber !== incoming.callerNumber ||
        existing.incoming.callSid !== incoming.callSid ||
        (existing.outbound?.reminderId ?? null) !== (outboundRequest?.reminderId ?? null)
      ) {
        return refuse("call_already_routed", { firm: existing.route.slug });
      }
      if (existing.socketOpened || existing.ending) return refuse("call_already_connected", { firm: existing.route.slug });
    }

    if (!call) {
      starting ??= startCall(incoming, envelope.fields, route, envelope.publicHost, nowMs());
      const started = await starting;
      if (typeof started === "string") {
        starting = null;
        return refuse(started, { firm: route.slug });
      }
      if (outboundRequest) {
        // The database must agree that this reminder is being placed on this
        // call, to this number, before the call says anything.
        const reminders = started.workspace.reminders;
        let target: { phone: string; fullName: string } | null = null;
        try {
          target = reminders ? await reminders.answered(outboundRequest.reminderId, incoming.callSid) : null;
        } catch (error) {
          log({ event: "voice.records_failed", firm: route.slug, call_sid: incoming.callSid, record: "reminder_answered", error: errorName(error) });
        }
        if (!target || target.phone !== incoming.callerNumber) {
          starting = null;
          return refuse(target ? "reminder_number_mismatch" : "reminder_not_placed", { firm: route.slug });
        }
        started.outbound = { reminderId: outboundRequest.reminderId, policyholderName: target.fullName, gate: initialOutboundGate, outcome: null };
      }
      call = started;
    }
    const live = call;
    // The greeting is counted once per call, however many times the webhook is retried.
    const counted = live.spokenCharacters;
    const greeting = live.outbound ? outboundOpening(live.workspace.firmName, live.outbound.policyholderName) : SPOKEN.greeting(live.workspace.firmName);
    const { answered, response } = await answerWithTwiml(live, greeting, "twiml");
    if (answered && live.outbound) live.openingAtMs = nowMs();
    if (answered && counted > 0) {
      live.spokenCharacters = counted;
      await persist(live);
    }
    if (answered) log({ event: "voice.call_started", ...base(live) });
    return response;
  };

  const refuseSocket = (reason: TokenCheck | string, status: number): Response => {
    socketRefusals.push(reason);
    // The reason only, never the URL: its query carries the token.
    log({ event: "voice.socket_refused", reason, ...(call ? base(call) : {}) });
    return new Response("forbidden", {
      status,
      headers: { "content-type": "text/plain", "cache-control": "no-store", [CALL_TOKEN_CHECK_HEADER]: reason },
    });
  };

  const handleSocket = async (request: Request): Promise<Response> => {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return plain(426, "expected a WebSocket upgrade");
    const url = new URL(request.url);
    const live = call;
    if (!live) return refuseSocket("no_call", 403);
    if (url.searchParams.get(SOCKET_CALL_SID_PARAMETER) !== live.incoming.callSid) return refuseSocket("wrong_call", 403);
    if (failedTokenAttempts >= MAX_FAILED_TOKEN_ATTEMPTS) return refuseSocket("locked", 403);
    if (live.ending || live.socket || live.finalized) return refuseSocket("used", 403);
    const check = await checkCallToken(live.token, url.searchParams.get(SOCKET_TOKEN_PARAMETER), nowMs());
    if (check !== "accepted") {
      failedTokenAttempts += 1;
      await persist(live);
      return refuseSocket(check, 403);
    }
    // The token is stored as used before the socket is accepted, so a
    // restart can't make it usable again.
    live.socketOpened = true;
    await persist(live);

    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    // accept(), not ctx.acceptWebSocket(): hibernation would drop the SDK's
    // in-memory call state between messages.
    server.accept();
    live.socket = server;
    live.socketClosed = false;
    const socket = createNodeStyleSocket(server, {
      onReceived: (text) => {
        const type = messageTypeOf(text);
        // Any prompt, partial ones included, means the caller is talking,
        // so the silence check starts over.
        const prompt = finalPromptOf(text);
        if (prompt !== null) {
          live.prompts.heard(prompt);
          live.promptArrivals = [...live.promptArrivals.slice(-7), { text: prompt, atMs: nowMs() }];
        }
        if (type === "prompt" || type === "dtmf") {
          live.silentStretches = 0;
          live.promptStartedAtMs ??= nowMs();
          if (!live.currentTurn) armSilence(live);
        }
      },
      onSent: (text) => {
        live.spokenCharacters += spokenCharactersOf(text);
        if (live.promptStartedAtMs !== null && messageTypeOf(text) === "text") {
          live.firstTokenMs.push(nowMs() - live.promptStartedAtMs);
          live.promptStartedAtMs = null;
        }
      },
      onClosed: () => {
        live.socketClosed = true;
        clearTimer(live, "closeGrace");
        void finalize(live);
      },
    });
    try {
      live.runtime.voiceChannel.handleWebSocketConnection(socket as unknown as Parameters<VoiceRuntime["voiceChannel"]["handleWebSocketConnection"]>[0]);
    } catch (error) {
      log({ event: "voice.turn_failed", ...base(live), stage: "socket", error: errorName(error) });
      server.close(1011, "socket handoff failed");
      return plain(500, "socket handoff failed");
    }
    log({ event: "voice.socket_opened", ...base(live), restored: live.restored });
    armSilence(live);
    return new Response(null, { status: 101, webSocket: client });
  };

  /** Checks a callback belongs to this object's call. */
  const callbackFor = async (request: Request): Promise<{ live: LiveCall; fields: Record<string, string>; firm: string | undefined } | null> => {
    const { fields, firm } = (await request.json()) as CallbackEnvelope;
    const live = call;
    if (!live || fields["CallSid"] !== live.incoming.callSid || fields["AccountSid"] !== dependencies.accountSid) return null;
    return { live, fields, firm };
  };

  /** Whether this object restarted after the call's socket opened, and the socket was lost with it. */
  const socketLostToRestart = (live: LiveCall): boolean => live.restored && live.socketOpened && live.socket === null;

  const handleActionCallback = async (request: Request): Promise<Response> => {
    const callback = await callbackFor(request);
    if (callback) {
      const { live, fields } = callback;
      live.actionCallbacks += 1;
      // The object restarted mid-call, so Conversation Relay lost its
      // socket. While the call is still in progress, a new Conversation
      // Relay session picks the conversation up where it was.
      if (socketLostToRestart(live) && !live.ending && !live.finalized && fields["CallStatus"] === "in-progress") {
        log({ event: "voice.call_reconnecting", ...base(live), turns: live.totals.turns });
        const opening = live.outbound !== null && live.outbound.gate.stage === "identity";
        const reconnected = live.outbound && opening ? outboundOpening(live.workspace.firmName, live.outbound.policyholderName) : SPOKEN.reconnected;
        const answer = await answerWithTwiml(live, reconnected, "reconnect_twiml");
        if (answer.answered && opening) live.openingAtMs = nowMs();
        return answer.response;
      }
      try {
        await live.runtime.voiceChannel.handleTwilioProviderCallback(fields);
      } catch {
        // The SDK's cleanup is best effort here. The socket's close runs ours.
      }
      if (live.socketClosed || !live.socket) void finalize(live);
    }
    // The Conversation Relay session is over. Hang up.
    return twimlResponse(hangUp());
  };

  /**
   * The call status callback. On a final status (completed, busy, failed,
   * no answer, or canceled), the call's records are written once, even when
   * the socket never closed cleanly. A call that never connected, lost its
   * socket to a restart, or ended with a turn still running is recorded as
   * abandoned.
   */
  const handleStatusCallback = async (request: Request): Promise<Response> => {
    const callback = await callbackFor(request);
    if (!callback) return plain(200, "");
    const { live, fields, firm } = callback;
    // The Worker routed the callback from the called number. It must be the
    // firm this call was routed to when it started.
    if (firm !== undefined && firm !== live.route.slug) {
      log({ event: "voice.routing_refused", ...base(live), reason: "status_for_another_firm" });
      return plain(200, "");
    }
    const result = await live.runtime.voiceChannel.handleCallStatusEvent(fields);
    const status = fields["CallStatus"] ?? "";
    if (FINAL_CALL_STATUSES.has(status)) {
      if (!live.ending && (status !== "completed" || !live.socketOpened || socketLostToRestart(live) || live.currentTurn !== null)) {
        live.ending = "abandoned";
        log({ event: "voice.call_ending", ...base(live), reason: "abandoned", call_status: status });
      }
      if (live.socket && !live.socketClosed) closeSocket(live, 1000, "call ended");
      void finalize(live);
    }
    return new Response(result.content, { status: result.status, headers: { "content-type": result.contentType } });
  };

  /**
   * A stored live record this object couldn't read back into a call, such as
   * one whose firm no longer routes. Its records can't be written, so the
   * record is replaced by the closed one, which holds no number, and the
   * receipt is logged as missing when one was owed.
   */
  const closeUnrestored = async (): Promise<void> => {
    const stored = readStoredCall(await storage.get(STORED_CALL_KEY));
    if (!stored || stored.kind !== "live") return;
    const record: StoredClosedCall = {
      version: 1,
      kind: "closed",
      firm: stored.firm,
      callSid: stored.fields["CallSid"] ?? "",
      ending: stored.ending ?? "abandoned",
      receipt: stored.receipt,
    };
    await storage.put(STORED_CALL_KEY, record);
    await storage.deleteAlarm();
    closedCall = record;
    log({ event: "voice.call_ended", firm: record.firm, call_sid: record.callSid, ending: record.ending, receipt: null, closed_by: "alarm", restored: false });
    if (stored.receipt === "not_written" && stored.totals.turns > 0) {
      log({ event: "voice.records_failed", firm: record.firm, call_sid: record.callSid, record: "receipt", error: "the call could not be read back, so its receipt was not written" });
    }
  };

  /**
   * The alarm. A call still open with no activity for storedCallLimitMs is
   * closed: as abandoned unless it already had an ending, with its records
   * written by finalize, which runs once and never writes a receipt twice. A
   * call already closed, here or before a restart, is left alone.
   */
  const handleAlarm = async (): Promise<void> => {
    try {
      await ensureLoaded();
      if (closedCall) return;
      const live = call;
      if (!live) {
        await closeUnrestored();
        return;
      }
      if (live.finalized) {
        await live.finalized;
        return;
      }
      if (!live.ending) {
        live.ending = "abandoned";
        log({ event: "voice.call_ending", ...base(live), reason: "abandoned", call_status: "no_callback" });
      }
      if (live.socket && !live.socketClosed) closeSocket(live, 1000, "call ended");
      await finalize(live);
    } catch (error) {
      log({ event: "voice.records_failed", record: "call_storage", error: errorName(error) });
    }
  };

  return {
    alarm: handleAlarm,
    fetch: async (request) => {
      await ensureLoaded();
      const path = new URL(request.url).pathname;
      switch (path) {
        case CALL_OBJECT_PATHS.incomingCall:
          return handleIncomingCall(request);
        case CALL_OBJECT_PATHS.socket:
          return handleSocket(request);
        case CALL_OBJECT_PATHS.actionCallback:
          return handleActionCallback(request);
        case CALL_OBJECT_PATHS.statusCallback:
          return handleStatusCallback(request);
        default:
          return plain(404, "not found");
      }
    },
    snapshot: () => ({
      instanceId,
      callSid: call?.incoming.callSid ?? closedCall?.callSid ?? null,
      firm: call?.route.slug ?? closedCall?.firm ?? null,
      socketOpened: call?.socketOpened ?? false,
      socketClosed: call?.socketClosed ?? false,
      conversationId: call?.conversationId ?? null,
      turns: call?.totals.turns ?? 0,
      interrupts: call?.interrupts ?? 0,
      ending: call?.ending ?? closedCall?.ending ?? null,
      finalized: (call !== null && call.finalized !== null) || closedCall !== null,
      receipt: call?.receipt ?? (closedCall && closedCall.receipt !== "not_written" && closedCall.receipt !== "writing" ? closedCall.receipt : null),
      voiceSeconds: call?.voiceSeconds ?? null,
      spokenCharacters: call?.spokenCharacters ?? 0,
      stateSaved: call?.stateSaved ?? false,
      socketRefusals: [...socketRefusals],
      callStatuses: [...(call?.callStatuses ?? [])],
      actionCallbacks: call?.actionCallbacks ?? 0,
      spokenReplies: [...(call?.spokenReplies ?? [])],
      conversationRecord: call?.conversationRecord ?? null,
      unmatchedHandoff: call?.unmatchedHandoff ?? null,
      restored: call?.restored ?? false,
      flags: [...(call?.flags ?? [])],
      outbound: call?.outbound ? { reminderId: call.outbound.reminderId, stage: call.outbound.gate.stage, outcome: call.outbound.outcome } : null,
      optedOut: call?.optedOut ?? null,
    }),
    settled: async () => {
      await ensureLoaded();
      if (call?.finalized) await call.finalized;
    },
  };
};
