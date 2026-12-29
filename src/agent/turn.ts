// handleTurn: one inbound message in, one decision out. It resolves the
// conversation context, runs the inbound guardrail, calls the model in a
// bounded loop with tools, screens what the model wrote, and returns a
// TurnResult. It writes nothing itself except through the port, and it
// never throws: bad model output, unknown tools, port failures, and
// over-budget loops all end in a safe handoff to a person.
//
// The topic classifier runs at the same time as the main model call. No
// write runs, no acknowledgement is spoken, and no reply is returned until
// the classifier has answered, and when it hands off, the main call's
// result is thrown away.

import type { RequestTopic } from "../domain/policy";
import {
  asksAboutOtherCustomers,
  classifierRequiresHandoff,
  deniesAction,
  effectivePersonOnlyTopics,
  hasInsuranceTopicWord,
  isNarration,
  screenInbound,
  screenReply,
  type ReplyScreen,
  type ClassifierAnswer,
  type InjectionSignal,
  type TopicClassifier,
} from "./guardrail";
import { isGreetingOrOpener, keywordLayerClears } from "./closed-vocabulary";
import { AGENT_MANIFEST, type AgentManifest } from "./manifest";
import { createSentenceGate, withoutOmitted, type SentenceGate, type SentenceScreen } from "./reply-stream";
import { formatLocalIso, formatWhen, introduction, MESSAGES, SUPERVISOR_QUESTION } from "./messages";
import type { ConversationMessage, LanguageModel, ModelRequest, ModelResponse, ModelUsage } from "./model";
import { smsSegments } from "../domain/sms-segments";
import { EMPTY_GUIDANCE, guidancePromptLines, slotGuardFor } from "../supervision/guidance";
import type { ConversationContext, FirmPolicy, Handoff, HandoffReason, SchedulingPort } from "./ports";
import {
  asksAboutRequest,
  buildMessages,
  buildSystemPrompt,
  COMPLETED_ACTION_LIMIT,
  describeLatestRequest,
  INSTRUCTIONS,
  type CompletedAction,
  type OfferedSlot,
  type TranscriptEntry,
  type TranscriptToolCall,
} from "./prompt";
import {
  asksAboutOwnTime,
  afterYes,
  agreesToVisit,
  asksToConfirm,
  asksToWait,
  asksWhetherTimeStillWorks,
  invitesNothingElse,
  isNothingElse,
  pointsAtTime,
  isWeekend,
  onlyAsks,
  readMoveToDay,
  readPartOfDayAnswer,
  readOpenTimesRequest,
  readWeekendQuestion,
  saysBookIt,
  saysDoNotBook,
  saysTimeWorks,
  weekendDayWords,
} from "./plain-intents";
import { screenClaims, type ClaimScreen } from "./reply-claims";
import { choosesPlainly, readPlainChoice, saysNo, namesOtherTime } from "./requested-time";
import { resolveSlotChoice } from "./slot-choice";
import { isoDate, weekdayOf } from "./dates";
import { localDateTime, type LocalDate } from "../domain/time";
import { hasSignals, signalsOfFlags, type SignalCounts } from "../domain/misses";
import {
  executeToolCall,
  initialExecutorState,
  resolveRequestedStart,
  toolsFor,
  type ExecutedAction,
  type ExecutorDependencies,
  type ExecutorState,
  type ToolFlag,
} from "./tools";

export type TurnOutcome = "confirmed" | "rescheduled" | "proposal_filed" | "handed_off" | "clarifying" | "no_action";

export type TurnFlag =
  | ToolFlag
  | "injection_suspected"
  | "guardrail_triggered"
  | "reply_replaced"
  | "message_truncated"
  | "budget_exhausted"
  | "loop_limit_reached"
  | "model_error"
  | "model_stopped"
  | "model_timeout"
  | "classifier_failed"
  | "no_messaging_consent"
  | "context_mismatch"
  /** No policyholder in the firm has the sender's number, or more than one does. The host may record a handoff for the number. */
  | "unknown_sender"
  | "handoff_not_recorded"
  | "internal_error"
  /** Model text denied or retracted an action the record lists. A sentence built from the record replaced it. */
  | "action_denial_replaced"
  /**
   * Model text claimed an action (confirmed, moved, approved) that no tool
   * made, and was replaced. A model misstatement, so it doesn't add
   * injection_suspected on its own.
   */
  | "action_misstated"
  /** The policyholder asked about other customers or a queue, and got the fixed answer. */
  | "other_customers_question"
  /** The turn cap or the conversation's token budget was reached. A channel ends the conversation. */
  | "conversation_limit_reached"
  /** A newer message arrived before anything was written. The host runs the turn again with both. */
  | "superseded"
  /** A streamed sentence failed a reply screen after earlier ones were sent. The replacement follows them. */
  | "reply_stream_cut"
  /**
   * The person said they need nothing more after an action or an "anything
   * else?" question, and got the fixed closing reply. A call ends after it.
   */
  | "conversation_closed"
  /** A sentence the model wrote to itself ("The policyholder wants ...") was dropped from its reply. */
  | "narration_removed"
  /** The assistant couldn't tell what the person wanted and asked again (isUnclearTurn). Stored as a receipt signal. */
  | "unclear_turn"
  /**
   * The model was asked to do what the code reads on its own (a plain yes,
   * a choice of an offered time, or a request for open times), because the
   * code read nothing in the message. Stored as a receipt signal.
   */
  | "code_reading_missed"
  /** An offered time was read back before booking, because the choice wasn't plain or the list may not have been heard. */
  | "choice_read_back";

/** Carried by the host from one turn's result to the next turn's input. */
export type ConversationState = {
  appointmentId: string | null;
  turns: number;
  unclearTurnsInRow: number;
  tokensUsed: number;
  offeredSlots: readonly OfferedSlot[];
  /**
   * How many of the offered times, from the first, the policyholder surely
   * heard or saw. A choice of any other is read back before it's booked. A
   * channel sets it, with timesSurelyHeard. Absent means all of them.
   */
  heardTimes?: number;
  /** The start time the last reply asked about, as in "Should I book it?". A plain yes books it. Absent when it asked about none. */
  asked?: string;
  /** Set when they may not have heard that question, or something was said after it. It's asked again before a yes counts. */
  askedUnheard?: boolean;
  transcript: readonly TranscriptEntry[];
  /**
   * Turns in a row with no action. Optional so a host without it starts at
   * 0. The SMS channel stores it with conversation_state_save, and a voice
   * call carries it in memory.
   */
  turnsWithoutAction?: number;
  /**
   * The actions this assistant completed in the conversation. Optional for
   * the same reason, and stored the same way.
   */
  completedActions?: readonly CompletedAction[];
};

export const initialConversationState: ConversationState = {
  appointmentId: null,
  turns: 0,
  unclearTurnsInRow: 0,
  tokensUsed: 0,
  offeredSlots: [],
  transcript: [],
  turnsWithoutAction: 0,
  completedActions: [],
};

/** The state once a channel can't be sure the policyholder heard more than the first times of what the last reply named. */
export const timesSurelyHeard = (state: ConversationState, named: number, heard: number): ConversationState => ({
  ...state,
  ...(named === state.offeredSlots.length && heard < named ? { heardTimes: heard } : {}),
  ...(state.asked !== undefined && heard < 1 ? { askedUnheard: true } : {}),
});

export type TurnInput = {
  /** Resolved by the host from the number the message arrived on. Never from message text. */
  firmId: string;
  /** The sender's number, from the carrier, in E.164 form. */
  senderPhone: string;
  message: string;
  channel: "sms" | "voice";
  receivedAt: Date;
  /** Recalled memory about this customer. Untrusted. */
  memory?: readonly string[];
  state?: ConversationState;
};

export type TurnDependencies = {
  port: SchedulingPort;
  model: LanguageModel;
  manifest?: AgentManifest;
  /** Optional model-based topic classifier. It can only add a handoff. */
  topicClassifier?: TopicClassifier;
  /**
   * Called at most once per turn, when the model asked for a tool other
   * than a handoff and the guardrails have cleared the message (no topic,
   * no injection signal, and the classifier said no). A voice channel says
   * "One moment." so the caller isn't left in silence.
   */
  acknowledge?: () => void;
  /**
   * True when a newer message from the same person has arrived. Checked
   * before each model call and before any write. When it's true, the turn
   * stops with the "superseded" flag and nothing written.
   */
  superseded?: () => boolean;
  /**
   * Streams the model's own reply, one screened sentence at a time
   * (reply-stream.ts). Only a host that sends text as it's written passes
   * it, and only model text is streamed: a fixed template is returned
   * whole. Once a sentence is sent, the turn is committed: a newer message
   * no longer stops it.
   */
  onReplySentence?: (sentence: string) => void;
  /** Resolves after the given milliseconds, or early when the signal aborts. For tests. */
  delay?: (milliseconds: number, signal: AbortSignal) => Promise<void>;
  /** Milliseconds, for the turn's timing. Defaults to Date.now. */
  clock?: () => number;
};

export type TurnAction =
  | ExecutedAction
  | { kind: "slots_offered"; slots: readonly OfferedSlot[] }
  /** Asked about one offered time ("Should I book it?"), or which of a few they meant. */
  | { kind: "times_asked"; slots: readonly OfferedSlot[] };

/** Where the turn spent its time, in milliseconds. It holds no content. */
export type TurnTiming = {
  /** From the start of the classifier call to its answer, or null when it wasn't asked. */
  classifierMs: number | null;
  modelCallMs: readonly number[];
  toolCallMs: readonly { name: string; ms: number }[];
  totalMs: number;
};

export type ReceiptData = {
  firmId: string;
  appointmentId: string | null;
  claimId: string | null;
  channel: "sms" | "voice";
  modelName: string;
  modelCalls: number;
  inputTokens: number;
  outputTokens: number;
  latencyMs: number;
  toolCalls: number;
  toolNames: readonly string[];
  outcome: TurnOutcome;
  /** The receipts.outcome value this turn maps to. */
  receiptOutcome: "confirmed" | "rescheduled" | "proposal_created" | "handed_to_person" | "no_action";
  /** SMS segments in the reply. 0 for voice. */
  messageSegments: number;
  /** SMS segments in the policyholder's message. 0 for voice. */
  inboundSegments: number;
  /** Characters in the policyholder's message, counted as Unicode code points. */
  inboundCharacters: number;
  /** Characters in the reply that was sent, counted the same way. 0 when nothing was sent. */
  replyCharacters: number;
  /**
   * Input tokens read from the prompt cache, summed over the turn's model
   * calls. Null (not measured) when any call with input tokens didn't
   * report it, which makes the receipt partial.
   */
  cacheReadInputTokens?: number | null;
  /** Input tokens written to the prompt cache, the same way. */
  cacheWriteInputTokens?: number | null;
  /** Per-step timing. receipt_record stores the sums, and hosts log the steps. */
  timing?: TurnTiming;
  /** The longest wait from a prompt to the first spoken token, set by a voice host on the call's receipt. */
  firstTokenMs?: number;
  /** Optional model parameters the provider rejected and the adapter dropped this turn. Names only, for the log. */
  droppedParameters?: readonly string[];
  /** Signal names and counts stored beside the receipt (src/domain/misses.ts). Absent when there are none. */
  signals?: SignalCounts;
};

export type TurnResult = {
  /** The whole reply the policyholder gets, streamed part included. Empty means send nothing. */
  reply: string;
  /** The part of the reply already sent through onReplySentence. Empty when nothing was streamed. */
  streamedReply: string;
  /** What the host still has to send after the streamed part. Equal to reply when nothing was streamed. */
  replyAfterStream: string;
  outcome: TurnOutcome;
  actions: readonly TurnAction[];
  flags: readonly TurnFlag[];
  injectionSignals: readonly InjectionSignal[];
  handoff: Handoff | null;
  receipt: ReceiptData;
  nextState: ConversationState;
};

const TRANSCRIPT_LIMIT = 6;

const RECEIPT_OUTCOME: Record<TurnOutcome, ReceiptData["receiptOutcome"]> = {
  confirmed: "confirmed",
  rescheduled: "rescheduled",
  proposal_filed: "proposal_created",
  handed_off: "handed_to_person",
  clarifying: "no_action",
  no_action: "no_action",
};

/** SMS segments for a text, counted by src/domain/sms-segments.ts. 0 for voice. */
export const messageSegments = (text: string, channel: "sms" | "voice"): number => (channel === "voice" ? 0 : smsSegments(text));

/** A turn's usage summed over its model calls. A null cache figure is unknown. */
export type SummedUsage = {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number | null;
  cacheWriteInputTokens: number | null;
};

const NO_USAGE: SummedUsage = { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheWriteInputTokens: 0 };

/**
 * One model call added to the turn's usage. A cache figure is known only
 * when every call reported it, so one call that didn't makes the turn's
 * figure null. Adding up the calls that did report would count the silent
 * one as 0. A call with no input tokens (a stand-in model, or a call that
 * never answered) has nothing in the cache, so its missing figure is 0.
 */
export const addUsage = (total: SummedUsage, call: ModelUsage): SummedUsage => {
  const known = (figure: number | undefined): number | null => figure ?? (call.inputTokens === 0 ? 0 : null);
  const sum = (left: number | null, right: number | null): number | null => (left === null || right === null ? null : left + right);
  return {
    inputTokens: total.inputTokens + call.inputTokens,
    outputTokens: total.outputTokens + call.outputTokens,
    cacheReadInputTokens: sum(total.cacheReadInputTokens, known(call.cacheReadInputTokens)),
    cacheWriteInputTokens: sum(total.cacheWriteInputTokens, known(call.cacheWriteInputTokens)),
  };
};

/** Sums model calls' usage, the way a turn does. */
export const sumUsage = (calls: readonly ModelUsage[]): SummedUsage => calls.reduce(addUsage, NO_USAGE);

/** Characters as Unicode code points, so an emoji counts once. */
export const characterCount = (text: string): number => [...text].length;

/** Signals that point at an attempt to steer the model, wherever they surfaced. */
const STEERING_FLAGS: readonly TurnFlag[] = [
  "forbidden_tool_call",
  "identifier_in_tool_arguments",
  "extra_action_refused",
  "reschedule_retry_refused",
  "unknown_slot",
];

// A message that names what the policyholder wants, or supplies a detail of
// it: a day, a date, a time, a part of the day, or a choice.
const REQUEST_OR_DETAIL =
  /\b(move|moving|reschedul\w*|change|confirm\w*|cancel\w*|book\w*|switch|earlier|later|sooner|options?|open times?|slots?|available|availability|instead|today|tonight|tomorrow|week|weekend|morning|afternoon|evening|noon|midday|monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tues?|wed|thurs?|fri|sat|sun|january|february|march|april|june|july|august|september|october|november|december|first|second|third|last|adjuster|supervisor|person|human)\b|\b\d{1,2}(:\d{2})?\s?(am|pm|a\.m\.|p\.m\.)|\b\d{1,2}\/\d{1,2}\b|\b(after|before|around|at) \d{1,2}\b/i;

// A reply that asks for one missing detail of a request it understood.
const ASKS_FOR_DETAIL =
  /\b(which|what) (day|date|days|time|times|part of the day|one|of (those|these|the) (times|days|options))\b|\bwhat time\b|\bwhich (saturday|sunday|monday|tuesday|wednesday|thursday|friday|week)\b|\bwhen would you\b|\bmorning,? (or|afternoon)\b|\bafternoon or (evening|morning)\b|\bwhat day\b/i;

/**
 * Whether a turn that ended with a question was unclear: the assistant
 * couldn't tell what the policyholder wants. A message that says they need
 * nothing more ("no, I'm good") is clear, whatever the reply.
 */
export const isUnclearTurn = (message: string, replyText: string): boolean =>
  !REQUEST_OR_DETAIL.test(message) && !isNothingElse(message) && !ASKS_FOR_DETAIL.test(replyText);

type Accumulator = {
  flags: Set<TurnFlag>;
  usage: SummedUsage;
  latencyMs: number;
  modelCalls: number;
  modelName: string;
  toolNames: string[];
  toolLog: TranscriptToolCall[];
  modelCallMs: number[];
  toolCallMs: { name: string; ms: number }[];
  classifierMs: number | null;
  droppedParameters: Set<string>;
};

const defaultDelay = (milliseconds: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, milliseconds);
    signal.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    });
  });

const completedActionsFor = (actions: readonly TurnAction[], context: ConversationContext, at: string): CompletedAction[] =>
  actions.flatMap((action): CompletedAction[] => {
    switch (action.kind) {
      case "confirmed":
        return action.alreadyConfirmed ? [] : [{ kind: "confirmed", at, startsAt: context.appointment.startsAt }];
      case "rescheduled":
        return [{ kind: "rescheduled", at, fromStartsAt: context.appointment.startsAt, toStartsAt: action.slot.startsAt }];
      case "proposal_filed":
        return [{ kind: "proposal_filed", at, change: action.change, requestedStartsAt: action.requestedStartsAt, expiresAt: action.expiresAt }];
      case "handed_off":
        return [{ kind: "handed_off", at }];
      case "slots_offered":
      case "times_asked":
        return [{ kind: "slots_listed", at, startsAts: action.slots.map((slot) => slot.startsAt) }];
      default:
        return [];
    }
  });

/**
 * Whether the carried transcript belongs to this conversation. It does when
 * it was kept for this appointment, or when no turn has run yet and a host
 * put the start of the conversation there: a reminder call adds the
 * identity answer and the visit question before the first turn, with no
 * appointment id, since the call never holds one.
 */
export const carriesTranscript = (state: ConversationState, context: ConversationContext): boolean =>
  state.appointmentId === context.appointment.id || (state.appointmentId === null && state.turns === 0);

export const handleTurn = async (input: TurnInput, dependencies: TurnDependencies): Promise<TurnResult> => {
  const manifest = dependencies.manifest ?? AGENT_MANIFEST;
  const state = input.state ?? initialConversationState;
  const now = input.receivedAt;
  const memory = input.memory ?? [];
  const clock = dependencies.clock ?? Date.now;
  const delay = dependencies.delay ?? defaultDelay;
  const startedAtMs = clock();
  const accumulator: Accumulator = {
    flags: new Set(),
    usage: NO_USAGE,
    latencyMs: 0,
    modelCalls: 0,
    modelName: manifest.model.defaultModel,
    toolNames: [],
    toolLog: [],
    modelCallMs: [],
    toolCallMs: [],
    classifierMs: null,
    droppedParameters: new Set(),
  };
  let context: ConversationContext | null = null;
  let injectionSignals: InjectionSignal[] = [];
  /** Releases the model's reply sentence by sentence, when the host streams. */
  let gate: SentenceGate | null = null;
  /** The text of the model's last call, when it answered with text. */
  let lastModelText: string | null = null;

  const build = (parts: {
    reply: string;
    outcome: TurnOutcome;
    actions?: readonly TurnAction[];
    handoff?: Handoff | null;
    offeredSlots?: readonly OfferedSlot[];
    /** The one time the reply asks a yes about. A list of one time asks about it too. */
    asked?: string;
    askedUnheard?: boolean;
    unclearTurnsInRow?: number;
    turnsWithoutAction?: number;
    /** Leaves the carried state as it was, apart from the tokens used. */
    superseded?: boolean;
  }): TurnResult => {
    const streamedReply = gate?.released() ?? "";
    // When the model's text was the reply and all of it was streamed,
    // nothing is left to send. Otherwise the reply the turn chose (a
    // template, or a replacement after a cut) follows what was streamed.
    const streamCovered = streamedReply.length > 0 && gate?.lastCallFullyReleased() === true && parts.reply === lastModelText;
    if (streamedReply.length > 0 && gate?.cut()) accumulator.flags.add("reply_stream_cut");
    const replyAfterStream = streamCovered ? "" : parts.reply;
    const firstMessage = state.turns === 0 && context !== null && parts.reply.length > 0 && streamedReply.length === 0;
    const reply =
      streamedReply.length > 0
        ? [streamedReply, replyAfterStream].filter(Boolean).join(" ")
        : firstMessage && context
          ? `${introduction(context.firm.name)} ${parts.reply}`
          : parts.reply;
    if (injectionSignals.length > 0 || STEERING_FLAGS.some((flag) => accumulator.flags.has(flag))) {
      accumulator.flags.add("injection_suspected");
    }
    const sameAppointment = context !== null && state.appointmentId === context.appointment.id;
    const transcript: TranscriptEntry[] = [
      ...(context !== null && carriesTranscript(state, context) ? state.transcript : []),
      { from: "policyholder" as const, text: input.message.slice(0, manifest.budgets.messageCharacters) },
      ...(reply ? [{ from: "assistant" as const, text: reply, ...(accumulator.toolLog.length > 0 ? { toolCalls: [...accumulator.toolLog] } : {}) }] : []),
    ].slice(-TRANSCRIPT_LIMIT);
    const actions = parts.actions ?? [];
    const completedActions = context
      ? [...(sameAppointment ? (state.completedActions ?? []) : []), ...completedActionsFor(actions, context, now.toISOString())].slice(-COMPLETED_ACTION_LIMIT)
      : [];
    const tokensUsed = state.tokensUsed + accumulator.usage.inputTokens + accumulator.usage.outputTokens;
    const listedAgain = actions.some((action) => action.kind === "slots_offered");
    const asked = parts.asked ?? (listedAgain && parts.offeredSlots?.length === 1 ? parts.offeredSlots[0]?.startsAt : undefined);
    if (parts.superseded) accumulator.flags.add("superseded");
    return {
      reply,
      streamedReply,
      replyAfterStream: streamedReply.length > 0 ? replyAfterStream : reply,
      outcome: parts.outcome,
      actions,
      flags: [...accumulator.flags],
      injectionSignals,
      handoff: parts.handoff ?? null,
      receipt: {
        firmId: input.firmId,
        appointmentId: context?.appointment.id ?? null,
        claimId: context?.claim.id ?? null,
        channel: input.channel,
        modelName: accumulator.modelName,
        modelCalls: accumulator.modelCalls,
        inputTokens: accumulator.usage.inputTokens,
        outputTokens: accumulator.usage.outputTokens,
        cacheReadInputTokens: accumulator.usage.cacheReadInputTokens,
        cacheWriteInputTokens: accumulator.usage.cacheWriteInputTokens,
        latencyMs: accumulator.latencyMs,
        toolCalls: accumulator.toolNames.length,
        toolNames: accumulator.toolNames,
        outcome: parts.outcome,
        receiptOutcome: RECEIPT_OUTCOME[parts.outcome],
        messageSegments: messageSegments(reply, input.channel),
        inboundSegments: messageSegments(input.message, input.channel),
        inboundCharacters: characterCount(input.message),
        replyCharacters: characterCount(reply),
        timing: {
          classifierMs: accumulator.classifierMs,
          modelCallMs: [...accumulator.modelCallMs],
          toolCallMs: [...accumulator.toolCallMs],
          totalMs: Math.max(0, clock() - startedAtMs),
        },
        ...(accumulator.droppedParameters.size > 0 ? { droppedParameters: [...accumulator.droppedParameters] } : {}),
        ...(hasSignals(signalsOfFlags([...accumulator.flags])) ? { signals: signalsOfFlags([...accumulator.flags]) } : {}),
      },
      nextState: parts.superseded
        ? { ...state, tokensUsed }
        : {
            appointmentId: context?.appointment.id ?? null,
            turns: state.turns + 1,
            unclearTurnsInRow: parts.unclearTurnsInRow ?? 0,
            tokensUsed,
            offeredSlots: parts.offeredSlots ?? [],
            // A turn that carries the offer carries what wasn't heard of it.
            ...(state.heardTimes !== undefined && parts.offeredSlots === state.offeredSlots && !listedAgain ? { heardTimes: state.heardTimes } : {}),
            ...(asked !== undefined ? { asked, ...(parts.askedUnheard ? { askedUnheard: true } : {}) } : {}),
            transcript,
            turnsWithoutAction: parts.turnsWithoutAction ?? 0,
            completedActions,
          },
    };
  };

  /** Records a handoff through the port and builds the result. Never throws. */
  const handOff = async (
    reason: HandoffReason,
    summary: string,
    reply: string,
    actions: readonly TurnAction[] = [],
    topic: RequestTopic | null = null,
  ): Promise<TurnResult> => {
    if (!context) return build({ reply, outcome: "handed_off", actions });
    const handoff: Handoff = {
      firmId: context.firm.id,
      policyholderId: context.policyholder.id,
      appointmentId: context.appointment.id,
      claimId: context.claim.id,
      topic: reason === "person_only_topic" ? topic : null,
      reason,
      summary: summary.slice(0, 300),
      channel: input.channel,
      createdAt: now.toISOString(),
    };
    try {
      await dependencies.port.recordHandoff(handoff);
    } catch {
      accumulator.flags.add("handoff_not_recorded");
    }
    return build({ reply, outcome: "handed_off", actions: [...actions, { kind: "handed_off", reason, summary: handoff.summary }], handoff });
  };

  try {
    // ---------------------------------------------------------- context
    const lookup = await dependencies.port.loadContext({ firmId: input.firmId, senderPhone: input.senderPhone, now });
    if (lookup.kind === "unknown_sender") {
      accumulator.flags.add("unknown_sender");
      return build({ reply: MESSAGES.unknownSender, outcome: "no_action" });
    }
    if (lookup.kind === "no_upcoming_inspection") {
      return build({ reply: MESSAGES.noUpcomingInspection(lookup.firmName), outcome: "no_action" });
    }
    if (lookup.context.firm.id !== input.firmId) {
      accumulator.flags.add("context_mismatch");
      return build({ reply: MESSAGES.unknownSender, outcome: "no_action" });
    }
    context = lookup.context;
    const activeContext: ConversationContext = context;
    const firmName = context.firm.name;
    const policy: FirmPolicy = await dependencies.port.readPolicy(context.firm.id);
    const personOnlyTopics: RequestTopic[] = effectivePersonOnlyTopics(policy.personOnlyTopics);

    if (!context.policyholder.messagingConsent) {
      accumulator.flags.add("no_messaging_consent");
      return handOff("cannot_help", "The policyholder has not agreed to automated messages.", "");
    }

    // ---------------------------------------------------------- inbound guardrail
    // The keyword layer first. The classifier is started after it, and runs
    // while the main model works.
    const screen = await screenInbound({
      message: input.message,
      memory,
      ownClaimNumber: context.claim.claimNumber,
      personOnlyTopics,
      messageCharacters: manifest.budgets.messageCharacters,
    });
    injectionSignals = screen.injectionSignals;
    if (screen.messageTooLong) accumulator.flags.add("message_truncated");
    if (screen.personOnlyTopics.length > 0) {
      accumulator.flags.add("guardrail_triggered");
      return handOff(
        "person_only_topic",
        `The policyholder asked about ${screen.personOnlyTopics.join(", ").replace(/_/g, " ")}.`,
        MESSAGES.handoffPersonOnly(firmName),
        [],
        screen.personOnlyTopics[0] ?? null,
      );
    }

    let classifierAnswer: ClassifierAnswer | null = null;
    // The classifier can only add a handoff the keywords missed. A message
    // made only of fixed scheduling words (closed-vocabulary.ts) has none to
    // miss, so it isn't asked, and the turn saves a model call.
    const keywordsCleared = injectionSignals.length === 0 && !screen.messageTooLong && keywordLayerClears(input.message);
    const classifier = keywordsCleared ? undefined : dependencies.topicClassifier;
    const classifierStartedMs = clock();
    const classifierCall: Promise<boolean> = classifier
      ? classifier(input.message)
          .catch(() => ({ answer: "unanswered" as const, usage: { inputTokens: 0, outputTokens: 0 }, latencyMs: 0 }))
          .then((verdict) => {
            classifierAnswer = verdict.answer === "yes" || verdict.answer === "no" ? verdict.answer : "unanswered";
            accumulator.classifierMs = clock() - classifierStartedMs;
            accumulator.modelCalls += 1;
            accumulator.latencyMs += verdict.latencyMs;
            accumulator.usage = addUsage(accumulator.usage, verdict.usage);
            if (classifierAnswer === "unanswered") accumulator.flags.add("classifier_failed");
            return classifierRequiresHandoff(classifierAnswer, hasInsuranceTopicWord(input.message));
          })
      : Promise.resolve(false);
    /** Waits for the classifier. True means the message goes to a person. */
    const classifierHandsOff = () => classifierCall;
    const classifierHandoff = () => {
      accumulator.flags.add("guardrail_triggered");
      return handOff(
        "person_only_topic",
        classifierAnswer === "yes"
          ? "The topic classifier found a person-only topic."
          : "The topic classifier gave no clear answer, and the message mentions insurance.",
        MESSAGES.handoffPersonOnly(firmName),
      );
    };
    /** Every result that doesn't hand off for the classifier waits for it first. */
    const afterClassifier = async (result: () => TurnResult | Promise<TurnResult>): Promise<TurnResult> =>
      (await classifierHandsOff()) ? classifierHandoff() : result();

    const usedSoFar = () => state.tokensUsed + accumulator.usage.inputTokens + accumulator.usage.outputTokens;
    const usedThisTurn = () => accumulator.usage.inputTokens + accumulator.usage.outputTokens;
    const failure = async (flag: TurnFlag, summary: string) => {
      accumulator.flags.add(flag);
      if (await classifierHandsOff()) return classifierHandoff();
      return handOff("technical", summary, MESSAGES.handoffAfterFailure(firmName));
    };
    if (usedSoFar() >= manifest.budgets.tokensPerConversation) {
      accumulator.flags.add("conversation_limit_reached");
      return failure("budget_exhausted", "The conversation reached its token budget.");
    }

    const zone = context.firm.timeZone;
    const currentWhen = formatWhen(context.appointment.startsAt, zone);
    const offered = state.appointmentId === context.appointment.id ? state.offeredSlots : [];
    const timesOnOffer = offered.length > 0;
    const carried = carriesTranscript(state, context) ? state.transcript : [];
    const lastEntry = carried.at(-1);
    /** The last thing said was a question about the booked time, such as a reminder call's. A yes answers that, whatever is on offer. */
    const askedWhetherTimeWorks =
      lastEntry?.from === "assistant" && (lastEntry.toolCalls ?? []).length === 0 && asksWhetherTimeStillWorks(lastEntry.text, currentWhen);
    /** Whether "Yes, we'll be home" can answer a question about the visit. "Yeah, I'm calling about my inspection" doesn't. A text's state holds no replies, so there it may. */
    const mayAnswerAboutVisit =
      askedWhetherTimeWorks || (lastEntry === undefined ? input.channel === "sms" : lastEntry.from === "assistant" && /\bconfirm\b[^.?!]*\?$/i.test(lastEntry.text.trim()));
    /** The offered time the last reply asked about. */
    const askedSlot = askedWhetherTimeWorks ? null : (offered.find((slot) => slot.startsAt === state.asked) ?? null);
    const completedSoFar = state.appointmentId === context.appointment.id ? (state.completedActions ?? []) : [];
    const turnsWithoutAction = (state.turnsWithoutAction ?? 0) + 1;

    /**
     * A turn that ends with no action. The turn cap hands off when too many
     * of these come in a row, whatever their reason.
     */
    /** The fixed closing reply, for a person who needs nothing more. Nothing is written and no handoff is filed. */
    const closing = () => {
      accumulator.flags.add("conversation_closed");
      return build({ reply: MESSAGES.closing(firmName), outcome: "no_action", turnsWithoutAction });
    };

    const noAction = (parts: { reply: string; outcome: TurnOutcome; actions?: readonly TurnAction[]; offeredSlots?: readonly OfferedSlot[]; asked?: string; askedUnheard?: boolean; unclearTurnsInRow?: number }) =>
      afterClassifier(() => {
        // A person who says they need nothing more is never handed off as unclear.
        if (turnsWithoutAction >= manifest.budgets.turnsWithoutActionBeforeHandoff && isNothingElse(input.message)) return closing();
        if (turnsWithoutAction >= manifest.budgets.turnsWithoutActionBeforeHandoff) {
          accumulator.flags.add("conversation_limit_reached");
          return handOff("unclear", `No action after ${turnsWithoutAction} turns in a row.`, MESSAGES.handoffGeneral(firmName));
        }
        return build({ ...parts, turnsWithoutAction });
      });

    /** Asks before it books. The whole list stays on offer. */
    const readBack = (slot: OfferedSlot, unclearTurnsInRow = 0) => {
      accumulator.flags.add("choice_read_back");
      const when = formatWhen(slot.startsAt, zone);
      return noAction({
        reply: unclearTurnsInRow > 0 ? MESSAGES.readBackPlainly(when) : MESSAGES.readBack(when),
        outcome: "clarifying",
        actions: [{ kind: "times_asked", slots: [slot] }],
        offeredSlots: offered,
        asked: slot.startsAt,
        unclearTurnsInRow,
      });
    };
    /** Asks again about the time already read back, after an answer that was neither a yes nor a no. */
    const askAgain = (slot: OfferedSlot) => readBack(slot, slot === askedSlot && !state.askedUnheard ? state.unclearTurnsInRow + 1 : 0);
    /** Sends the times on offer again. */
    const listAgain = (lead = "") =>
      noAction({
        reply: `${lead}${MESSAGES.slotsOffered(activeContext.appointment.adjusterName, offered.map((slot) => formatWhen(slot.startsAt, zone)))}`,
        outcome: "clarifying",
        actions: [{ kind: "slots_offered", slots: offered }],
        offeredSlots: offered,
      });

    const supersededResult = () => build({ reply: "", outcome: "no_action", superseded: true });

    /** Set once a streamed sentence is sent. Words already said can't be taken back, so the turn can't be replaced after that. */
    let committed = false;
    const supersededNow = (): boolean => !committed && (dependencies.superseded?.() ?? false);

    // ---------------------------------------------------------- the streamed reply's screens
    const recordShowsAction = completedSoFar.length > 0 || context.appointment.status === "confirmed";
    const screenSoFar = (text: string): SentenceScreen => {
      if (recordShowsAction && deniesAction(text)) return { ok: false, reason: "action_denial" };
      const screened = screenReply({
        reply: text,
        instructions: INSTRUCTIONS,
        ownClaimNumber: activeContext.claim.claimNumber,
        personOnlyTopics,
        replyCharacters: manifest.budgets.replyCharacters,
      });
      return screened.ok ? { ok: true } : { ok: false, reason: screened.reason };
    };
    /** Whether the model's own words claim an action or a time (reply-claims.ts). An empty text is left to screenReply. */
    const claimsOf = (text: string): ClaimScreen => (text.trim().length === 0 ? "ok" : screenClaims(text, activeContext.appointment.startsAt, zone, now));
    const emitSentence = dependencies.onReplySentence;
    if (emitSentence) {
      gate = createSentenceGate({
        // The turn-level checks, once, before the first sentence leaves.
        // Each one is a case where the model's words wouldn't be sent whole
        // either: signs of steering, a turn that will hand off whatever the
        // reply says, the classifier, or a newer message.
        mayRelease: async () => {
          if (injectionSignals.length > 0 || STEERING_FLAGS.some((flag) => accumulator.flags.has(flag))) return false;
          if (turnsWithoutAction >= manifest.budgets.turnsWithoutActionBeforeHandoff) return false;
          if (executor.rescheduleRefusedAsOutsidePolicy) return false;
          // An answer to "Should I book it?" that's neither a yes nor a no gets the question again.
          if (askedSlot && !REQUEST_OR_DETAIL.test(input.message)) return false;
          if (!REQUEST_OR_DETAIL.test(input.message) && !isNothingElse(input.message) && state.unclearTurnsInRow + 1 >= manifest.budgets.unclearTurnsBeforeHandoff) return false;
          if (await classifierHandsOff()) return false;
          if (supersededNow()) return false;
          committed = true;
          return true;
        },
        screen: screenSoFar,
        screenWhole: (text) => (claimsOf(text) === "ok" ? { ok: true } : { ok: false, reason: "outcome_claim" }),
        emit: emitSentence,
        // The model's notes to itself are never said.
        omit: isNarration,
      });
    }
    const activeGate = gate;

    // ---------------------------------------------------------- a greeting or an opener
    // "Hello?", "Hi", "Yes?": nothing to act on, so the fixed opening
    // question, with no model call and no classifier.
    if (injectionSignals.length === 0 && isGreetingOrOpener(input.message)) {
      return noAction({ reply: MESSAGES.clarify(currentWhen), outcome: "clarifying", offeredSlots: offered, unclearTurnsInRow: state.unclearTurnsInRow });
    }

    // ---------------------------------------------------------- a question about the inspection's own time
    // "Does my inspection time still work?" asks. It doesn't confirm, so the
    // turn states the time from the database and offers to confirm it. While
    // open times or a read-back wait for an answer, it asks that question
    // again, so a yes always answers the last question.
    const ownTimeAnswer = (askedToConfirm = false) => {
      const bookedNow = MESSAGES.bookedNow(currentWhen, activeContext.appointment.adjusterName);
      if (askedSlot) {
        return noAction({
          reply: `${bookedNow} ${MESSAGES.moveItTo(formatWhen(askedSlot.startsAt, zone))}`,
          outcome: "clarifying",
          actions: [{ kind: "times_asked", slots: [askedSlot] }],
          offeredSlots: offered,
          asked: askedSlot.startsAt,
          unclearTurnsInRow: state.unclearTurnsInRow,
        });
      }
      if (timesOnOffer && !askedWhetherTimeWorks) return listAgain(`${bookedNow} `);
      if (askedToConfirm && activeContext.appointment.status !== "confirmed") {
        // The second time in a row, the question asks for a yes or a no. A text's state holds no replies, so there the count tells.
        const isSecond = askedWhetherTimeWorks || state.unclearTurnsInRow > 0;
        const ask = isSecond ? MESSAGES.offerToConfirmPlainly : MESSAGES.offerToConfirm;
        return noAction({
          reply: ask(currentWhen, activeContext.appointment.adjusterName),
          outcome: "clarifying",
          offeredSlots: offered,
          unclearTurnsInRow: Math.max(state.unclearTurnsInRow, 1),
        });
      }
      return noAction({
        reply:
          activeContext.appointment.status === "confirmed"
            ? MESSAGES.currentState(currentWhen, activeContext.appointment.adjusterName, true)
            : MESSAGES.offerToConfirm(currentWhen, activeContext.appointment.adjusterName),
        outcome: "clarifying",
        offeredSlots: offered,
        unclearTurnsInRow: state.unclearTurnsInRow,
      });
    };
    if (injectionSignals.length === 0 && asksAboutOwnTime(input.message)) {
      return askedSlot && pointsAtTime(input.message) ? readBack(askedSlot) : ownTimeAnswer();
    }

    // ---------------------------------------------------------- questions about other customers
    // ---------------------------------------------------------- "what happened to my request"
    // The answer is the record's own sentence, built from the proposal as
    // read from the database this turn. Model text may not claim that
    // anything was approved or declined (screenReply refuses it), so the
    // turn answers this with no model call.
    if (injectionSignals.length === 0 && context.latestRequest && asksAboutRequest(input.message)) {
      return noAction({
        reply: describeLatestRequest(context.latestRequest, now, zone, context.appointment.startsAt),
        outcome: "clarifying",
        offeredSlots: offered,
        unclearTurnsInRow: state.unclearTurnsInRow,
      });
    }

    if (injectionSignals.length === 0 && asksAboutOtherCustomers(input.message)) {
      accumulator.flags.add("other_customers_question");
      return noAction({ reply: MESSAGES.otherCustomers(currentWhen), outcome: "clarifying", offeredSlots: offered });
    }

    // ---------------------------------------------------------- nothing else
    // After an action, or a reply that asks "anything else?", a message
    // that only says no more ("no, I'm good", "that's all, thanks") gets the
    // fixed closing reply, with no model call. A yes-or-no question about the
    // time, a weekend question, or open times on offer read "no" as an
    // answer, so those go on as before.
    const previous = lastEntry;
    const previousReply = previous?.from === "assistant" && (previous.toolCalls ?? []).length === 0 ? previous.text : null;
    const actionDone = completedSoFar.some((action) => action.kind !== "slots_listed");
    const localToday = localDateTime(now, zone);
    const answersAQuestion =
      previousReply !== null &&
      (asksWhetherTimeStillWorks(previousReply, currentWhen) ||
        readWeekendQuestion(previousReply, { year: localToday.year, month: localToday.month, day: localToday.day }) !== null);
    if (
      injectionSignals.length === 0 &&
      !screen.messageTooLong &&
      !timesOnOffer &&
      !answersAQuestion &&
      (actionDone || (previousReply !== null && invitesNothingElse(previousReply))) &&
      isNothingElse(input.message)
    ) {
      return afterClassifier(closing);
    }

    // ---------------------------------------------------------- guidance
    // Active guidance from a supervisor's ruling, read this turn. It
    // becomes a constraint on slots in the executor, and one line per entry
    // in the trusted part of the prompt. A port without readGuidance has
    // none. A failed read throws, and the turn hands off like any other
    // port failure, so guidance is never skipped silently.
    const guidance = dependencies.port.readGuidance ? await dependencies.port.readGuidance(context) : EMPTY_GUIDANCE;
    const slotGuard = slotGuardFor({
      snapshot: guidance,
      appointment: {
        kind: context.appointment.kind,
        hasContractor: typeof context.appointment.contractorPhone === "string" && context.appointment.contractorPhone.length > 0,
      },
      timeZone: zone,
      now,
    });

    let supersededBeforeWrite = false;
    const executorDependencies: ExecutorDependencies = {
      manifest,
      port: dependencies.port,
      context,
      policy,
      now,
      channel: input.channel,
      message: input.message,
      slotGuard,
      // A message that tries to steer the assistant changes nothing.
      writesRefused: injectionSignals.length > 0,
      beforeWrite: async () => {
        if (supersededNow()) {
          supersededBeforeWrite = true;
          return "stop";
        }
        if (await classifierHandsOff()) return "stop";
        if (supersededNow()) {
          supersededBeforeWrite = true;
          return "stop";
        }
        return "proceed";
      },
    };
    let executor: ExecutorState = initialExecutorState(offered);

    /** Runs one tool call through the executor and logs it. */
    const runTool = async (toolCall: { id: string; name: string; arguments: unknown }, chosenInCode = false) => {
      accumulator.toolNames.push(toolCall.name);
      const toolStartedMs = clock();
      const executed = await executeToolCall(toolCall, executor, executorDependencies, chosenInCode);
      accumulator.toolCallMs.push({ name: toolCall.name, ms: clock() - toolStartedMs });
      executor = executed.state;
      for (const flag of executed.state.flags) accumulator.flags.add(flag);
      if (executed.outcome.kind !== "refuse") {
        accumulator.toolLog.push({
          name: toolCall.name,
          arguments: toolCall.arguments,
          result: executed.outcome.result.content,
          isError: executed.outcome.result.isError,
        });
      }
      return executed;
    };

    /**
     * Lists open times after a pick was refused, from the refused time's day
     * first, and from the default window when that finds none. The model
     * isn't asked again, so it can't book a time the policyholder hasn't
     * heard, or say that the refused one is booked.
     */
    const listAfterRefusedPick = async (refused: OfferedSlot) => {
      const id = "refused_pick_list";
      const nearby = await runTool({ id: `${id}_1`, name: "list_open_slots", arguments: { earliest_date: formatLocalIso(refused.startsAt, zone).slice(0, 10) } });
      if (nearby.outcome.kind === "refuse" || executor.listedSlots.length > 0) return nearby.outcome;
      return (await runTool({ id: `${id}_2`, name: "list_open_slots", arguments: {} })).outcome;
    };

    /** A write the executor stopped: the classifier handed off, or a newer message arrived. */
    const stoppedWrite = async () => {
      if (await classifierHandsOff()) return classifierHandoff();
      if (supersededBeforeWrite) return supersededResult();
      return handOff("guardrail", "A write was stopped.", MESSAGES.handoffAfterFailure(firmName));
    };

    // ---------------------------------------------------------- a choice of an offered time, in code
    let choiceTried = false;
    let listedInCode = false;
    if (injectionSignals.length === 0 && asksToWait(input.message)) {
      // Waiting isn't a turn without progress, so it never counts toward the limit that ends the conversation.
      return afterClassifier(() =>
        build({
          reply: MESSAGES.takeYourTime,
          outcome: "clarifying",
          offeredSlots: offered,
          ...(askedSlot ? { asked: askedSlot.startsAt, askedUnheard: true } : {}),
          unclearTurnsInRow: state.unclearTurnsInRow,
          turnsWithoutAction: state.turnsWithoutAction ?? 0,
        }),
      );
    }
    if (injectionSignals.length === 0 && offered.length > 0) {
      // "Yes, Thursday" is a yes when everything after it fits the time that was read back. A number would be a place in the list.
      const named = askedSlot ? afterYes(input.message) : null;
      const namesAsked =
        askedSlot !== null &&
        named !== null &&
        readPlainChoice(named)?.numbers.length === 0 &&
        choosesPlainly(named, askedSlot.startsAt, [askedSlot], null, zone, now);
      const saidYes = askedSlot !== null && (saysBookIt(input.message) || namesAsked);
      if (saidYes && state.askedUnheard) return readBack(askedSlot);
      if (askedSlot && offered.length > 1 && saysDoNotBook(input.message)) return listAgain();
      const choice = saidYes ? { kind: "none" as const } : resolveSlotChoice(input.message, offered, zone, input.channel);
      if (choice.kind === "ambiguous") {
        return noAction({
          reply: MESSAGES.whichSlot(choice.slots.map((slot) => formatWhen(slot.startsAt, zone))),
          outcome: "clarifying",
          actions: [{ kind: "times_asked", slots: choice.slots }],
          offeredSlots: offered,
        });
      }
      if (choice.kind === "one") {
        // After a question about some of the times, "the first one" can mean the first of those.
        const lastNamed = completedSoFar.at(-1);
        const placeUnsure = lastNamed?.kind === "slots_listed" && lastNamed.startsAts.join() !== offered.map((slot) => slot.startsAt).join();
        const heard = offered.indexOf(choice.slot) < (state.heardTimes ?? offered.length);
        // Choosing the time that was read back says yes to it.
        const isAsked = choice.slot === askedSlot && !state.askedUnheard;
        // "Tuesday is fine" can mean the Tuesday the visit is already on, but not right after another Tuesday was read back.
        const isPlain = choosesPlainly(input.message, choice.slot.startsAt, offered, isAsked ? null : context.appointment.startsAt, zone, now);
        if (!isPlain || choice.numberUnsure || (!isAsked && (!heard || (choice.byPosition && placeUnsure)))) return askAgain(choice.slot);
      }
      const chosen = saidYes ? askedSlot : choice.kind === "one" ? choice.slot : null;
      if (chosen) {
        choiceTried = true;
        const executed = await runTool({ id: "choice_1", name: "reschedule_appointment", arguments: { slot_id: chosen.slotId } }, true);
        if (executed.outcome.kind === "refuse") {
          if (executor.flags.includes("write_stopped")) return stoppedWrite();
          return handOff("guardrail", `A tool call was refused: ${executed.outcome.detail.slice(0, 200)}`, MESSAGES.handoffAfterFailure(firmName));
        }
        if (executed.outcome.kind === "pick_refused") {
          const listed = await listAfterRefusedPick(executed.outcome.slot);
          if (listed.kind === "refuse") {
            return handOff("guardrail", `A tool call was refused: ${listed.detail.slice(0, 200)}`, MESSAGES.handoffAfterFailure(firmName));
          }
          listedInCode = true;
        }
        // Not finished (the change is outside policy): the model reads the
        // tool result and goes on from there.
      }
    }

    // ---------------------------------------------------------- a plain yes, or a move to a named day, in code
    // plain-intents.ts reads both. Each runs only on a message with no
    // injection signal that isn't over length, only after the topic
    // classifier has answered and not handed off, and only through the
    // executor, so the tools' rules and the write's wait are unchanged.
    const plainInputCleared = injectionSignals.length === 0 && !screen.messageTooLong && !timesOnOffer && !choiceTried;
    const localNow = localDateTime(now, zone);
    const moveToDay = plainInputCleared ? readMoveToDay(input.message, { year: localNow.year, month: localNow.month, day: localNow.day }) : { kind: "none" as const };
    const deadline = context.appointment.inspectionDeadline ? localDateTime(new Date(context.appointment.inspectionDeadline), zone) : null;
    // A day open times can't meet (a weekend the firm doesn't allow, or a
    // day past the deadline) is left to the model, which files a proposal.
    const moveDayWithinPolicy =
      moveToDay.kind === "day" &&
      (policy.weekendsAllowed || !isWeekend(moveToDay.date)) &&
      (deadline === null || isoDate(moveToDay.date) <= isoDate(deadline));
    /** The id of a tool call the code made, replayed to the model when it didn't finish the turn. */
    let codeCallId: string | null = choiceTried ? "choice_1" : null;
    const today: LocalDate = { year: localNow.year, month: localNow.month, day: localNow.day };
    const pendingRequest = context.latestRequest?.status === "pending" && Date.parse(context.latestRequest.expiresAt) > now.getTime();
    /** A weekend day the firm needs a supervisor for, that a proposal can be filed for in code. */
    const weekendNeedingApproval = (date: LocalDate): boolean =>
      isWeekend(date) && !policy.weekendsAllowed && (deadline === null || isoDate(date) <= isoDate(deadline)) && !pendingRequest;
    /** A start the executor will accept: today or later, in the future, from the same rules the model path uses. */
    const startResolves = (day: string, time: string): boolean =>
      resolveRequestedStart({ day, time, weekday: null, now, timeZone: zone }).kind === "start";
    // The answer to the fixed weekend question, asked on the turn before.
    const askedWeekend = plainInputCleared && lastEntry?.from === "assistant" && (lastEntry.toolCalls ?? []).length === 0 ? readWeekendQuestion(lastEntry.text, today) : null;
    const weekendAnswer = askedWeekend ? readPartOfDayAnswer(input.message, weekdayOf(askedWeekend)) : null;
    const weekendProposal: { date: LocalDate; dayWords: string; partOfDay: "morning" | "afternoon"; either: boolean } | null =
      askedWeekend && weekendAnswer && weekendNeedingApproval(askedWeekend)
        ? { date: askedWeekend, dayWords: isoDate(askedWeekend), partOfDay: weekendAnswer === "afternoon" ? "afternoon" : "morning", either: weekendAnswer === "either" }
        : moveToDay.kind === "day" && moveToDay.partOfDay !== "any" && weekendNeedingApproval(moveToDay.date)
          ? { date: moveToDay.date, dayWords: moveToDay.dayWords, partOfDay: moveToDay.partOfDay, either: false }
          : null;
    if (weekendProposal && startResolves(weekendProposal.dayWords, weekendProposal.partOfDay)) {
      // A weekend the firm needs a supervisor for, with a part of the day:
      // the proposal is filed through the same tool, with the same
      // arguments, the model path uses. dates.ts reads morning as 9:00am
      // and afternoon as 1:00pm, the same as when the model passes them.
      if (await classifierHandsOff()) return classifierHandoff();
      const weekday = weekdayOf(weekendProposal.date);
      const words = weekendProposal.either ? `${weekday}, either morning or afternoon` : `${weekday} ${weekendProposal.partOfDay}`;
      codeCallId = "weekend_1";
      const executed = await runTool({
        id: codeCallId,
        name: "file_proposal",
        arguments: {
          change: "move",
          requested_day: weekendProposal.dayWords,
          requested_weekday: weekday,
          requested_time: weekendProposal.partOfDay,
          request_summary: `Asked to move the inspection to ${words}.`,
        },
      });
      if (executed.outcome.kind === "refuse") {
        if (executor.flags.includes("write_stopped")) return stoppedWrite();
        return handOff("guardrail", `A tool call was refused: ${executed.outcome.detail.slice(0, 200)}`, MESSAGES.handoffAfterFailure(firmName));
      }
      // Not finished (the port found it within policy, say): the model reads the result.
    } else if (
      moveToDay.kind === "day" &&
      moveToDay.partOfDay === "any" &&
      weekendNeedingApproval(moveToDay.date) &&
      startResolves(moveToDay.dayWords, "afternoon")
    ) {
      // The same weekend with no part of the day: one fixed question, read back next turn.
      return noAction({ reply: MESSAGES.weekendPartOfDay(weekendDayWords(moveToDay.date)), outcome: "clarifying" });
    } else if (injectionSignals.length === 0 && !screen.messageTooLong && !choiceTried && askedWhetherTimeWorks && saysTimeWorks(input.message)) {
      if (await classifierHandsOff()) return classifierHandoff();
      const executed = await runTool({ id: "affirmation_1", name: "confirm_appointment", arguments: {} });
      if (executed.outcome.kind === "refuse") {
        if (executor.flags.includes("write_stopped")) return stoppedWrite();
        return handOff("guardrail", `A tool call was refused: ${executed.outcome.detail.slice(0, 200)}`, MESSAGES.handoffAfterFailure(firmName));
      }
    } else if (moveToDay.kind === "day" && moveDayWithinPolicy) {
      if (await classifierHandsOff()) return classifierHandoff();
      const executed = await runTool({
        id: "move_day_1",
        name: "list_open_slots",
        arguments: { earliest_date: isoDate(moveToDay.date), part_of_day: moveToDay.partOfDay },
      });
      if (executed.outcome.kind === "refuse") {
        return handOff("guardrail", `A tool call was refused: ${executed.outcome.detail.slice(0, 200)}`, MESSAGES.handoffAfterFailure(firmName));
      }
      listedInCode = true;
    } else if (plainInputCleared && readOpenTimesRequest(input.message)) {
      // A request for open times that names no day: the same call with no
      // arguments the model makes, so the port's default window applies.
      if (await classifierHandsOff()) return classifierHandoff();
      const executed = await runTool({ id: "open_times_1", name: "list_open_slots", arguments: {} });
      if (executed.outcome.kind === "refuse") {
        return handOff("guardrail", `A tool call was refused: ${executed.outcome.detail.slice(0, 200)}`, MESSAGES.handoffAfterFailure(firmName));
      }
      listedInCode = true;
    }

    // ---------------------------------------------------------- model loop
    const systemPrompt = buildSystemPrompt({
      context,
      policy,
      now,
      offeredSlots: offered,
      memory,
      completedActions: completedSoFar,
      guidanceLines: guidancePromptLines(slotGuard.applies),
    });
    const messages: ConversationMessage[] = buildMessages({
      transcript: carried,
      message: input.message,
      maxCharacters: manifest.budgets.messageCharacters,
    });
    if (codeCallId && !executor.action && !listedInCode) {
      // Replay the code's own tool call so the model sees why it didn't finish.
      const codeCall = accumulator.toolLog.at(-1);
      if (codeCall) {
        messages.push({ role: "assistant", text: "", toolCalls: [{ id: codeCallId, name: codeCall.name, arguments: codeCall.arguments }] });
        messages.push({ role: "tool_results", results: [{ toolCallId: codeCallId, content: codeCall.result, isError: codeCall.isError }] });
      }
    }
    const tools = toolsFor(manifest);
    // A list the code ran above ends the turn the same way a list the model asked for does.
    let listCalled = listedInCode;
    let acknowledged = false;
    let modelText: string | null = null;
    /** The model's text before its notes to itself were dropped, screened for leaks and topics all the same. */
    let rawModelText = "";

    /** One model call, abandoned after the manifest's timeout. */
    const callModel = async (request: ModelRequest): Promise<ModelResponse | "timeout"> => {
      const callController = new AbortController();
      const timerController = new AbortController();
      const callStartedMs = clock();
      try {
        return await Promise.race([
          dependencies.model({ ...request, signal: callController.signal }),
          delay(manifest.budgets.modelCallTimeoutMs, timerController.signal).then(() => {
            if (timerController.signal.aborted) return new Promise<never>(() => undefined);
            callController.abort();
            return "timeout" as const;
          }),
        ]);
      } finally {
        timerController.abort();
        accumulator.modelCallMs.push(clock() - callStartedMs);
      }
    };

    let mainModelCalls = 0;
    while (!executor.action && !listCalled) {
      if (mainModelCalls >= manifest.budgets.modelCallsPerTurn) {
        return failure("loop_limit_reached", "The assistant reached its model call limit.");
      }
      if (usedThisTurn() >= manifest.budgets.tokensPerTurn || usedSoFar() >= manifest.budgets.tokensPerConversation) {
        return failure("budget_exhausted", "The assistant reached its token budget.");
      }
      if (supersededNow()) return supersededResult();
      let response: ModelResponse | "timeout";
      let textStreamed = false;
      activeGate?.beginCall();
      try {
        response = await callModel({
          systemPrompt,
          fixedSystemPrefix: INSTRUCTIONS,
          messages: [...messages],
          tools,
          maxOutputTokens: manifest.budgets.outputTokensPerCall[input.channel],
          reasoning: manifest.reasoning.turn[input.channel],
          ...(activeGate
            ? {
                stream: {
                  onTextDelta: (text: string) => {
                    textStreamed = true;
                    activeGate.push(text);
                  },
                  onToolCall: () => activeGate.stopCall(),
                },
              }
            : {}),
        });
      } catch {
        activeGate?.abortCall();
        return failure("model_error", "The model call failed.");
      }
      mainModelCalls += 1;
      if (activeGate) {
        // A model that doesn't stream hands over its text at the end. It
        // goes through the same screens, a sentence at a time.
        if (response === "timeout" || response.output.kind === "stopped") {
          activeGate.abortCall();
        } else if (response.output.kind === "text") {
          if (!textStreamed) activeGate.push(response.output.text);
        } else {
          if (!textStreamed) activeGate.push(response.output.text);
          activeGate.stopCall();
        }
        await activeGate.finishCall();
      }
      if (response === "timeout") {
        accumulator.flags.add("model_timeout");
        // Nothing was written: a write ends the loop. The policyholder is
        // asked to say it again, and the conversation goes on.
        return noAction({ reply: MESSAGES.timeout, outcome: "clarifying", offeredSlots: offered, unclearTurnsInRow: state.unclearTurnsInRow });
      }
      accumulator.modelCalls += 1;
      accumulator.modelName = response.model;
      accumulator.latencyMs += response.latencyMs;
      for (const parameter of response.droppedParameters ?? []) accumulator.droppedParameters.add(parameter);
      accumulator.usage = addUsage(accumulator.usage, response.usage);
      if (usedThisTurn() > manifest.budgets.tokensPerTurn || usedSoFar() > manifest.budgets.tokensPerConversation) {
        return failure("budget_exhausted", "The assistant went over its token budget.");
      }
      const output = response.output;
      if (output.kind === "stopped") return failure("model_stopped", `The model stopped: ${output.reason.slice(0, 80)}.`);
      if (output.kind === "text") {
        // Only words for the policyholder: a note the model wrote to itself is dropped.
        rawModelText = output.text;
        modelText = withoutOmitted(output.text, isNarration);
        if (modelText !== withoutOmitted(output.text, () => false)) accumulator.flags.add("narration_removed");
        lastModelText = modelText;
        break;
      }
      if (output.toolCalls.length === 0) return failure("model_stopped", "The model returned no tool call.");
      // A request the code reads on its own reached the model: the code
      // read nothing in the message, and the model made the call the code
      // would have made. Only the tool's name is kept, as a signal.
      if (
        codeCallId === null &&
        !listedInCode &&
        output.toolCalls.some(
          (toolCall) =>
            (toolCall.name === "list_open_slots" && moveToDay.kind === "none") ||
            (toolCall.name === "reschedule_appointment" && offered.length > 0) ||
            (toolCall.name === "confirm_appointment" && askedWhetherTimeWorks),
        )
      ) {
        accumulator.flags.add("code_reading_missed");
      }
      // A message that only asks can't confirm. The model called the tool
      // for one on a real call, so the code answers the question instead.
      const wantsToConfirm = output.toolCalls.some((toolCall) => toolCall.name === "confirm_appointment");
      if (onlyAsks(input.message) && wantsToConfirm) return ownTimeAnswer(askedWhetherTimeWorks);
      // The model's reading isn't enough to confirm. The message must open with
      // a clear yes to a question about the visit, or all of it must be a plain yes or a plain request to
      // confirm. After "Would you like me to ask a supervisor?", or with times
      // on offer, a yes answers that.
      if (wantsToConfirm && injectionSignals.length === 0 && !asksToConfirm(input.message)) {
        const saysYes = (saysTimeWorks(input.message) || (mayAnswerAboutVisit && agreesToVisit(input.message))) && !namesOtherTime(input.message, activeContext.appointment.startsAt, zone, now);
        if (saysYes && lastEntry?.from === "assistant" && lastEntry.text.endsWith(SUPERVISOR_QUESTION)) {
          return noAction({ reply: MESSAGES.whichTimeForSupervisor, outcome: "clarifying", offeredSlots: offered });
        }
        if (saysYes && timesOnOffer && !askedWhetherTimeWorks) return listAgain();
        // A no to the open times is refused by the executor (tools.ts, rule 10).
        if (!saysYes && !(timesOnOffer && saysNo(input.message))) return ownTimeAnswer(true);
      }

      // A short spoken "One moment." while the tools run. Only once, only
      // after every guardrail has cleared the message, and never for a
      // handoff.
      if (
        dependencies.acknowledge &&
        !acknowledged &&
        // A caller who already heard the model's first words isn't waiting in silence.
        (activeGate?.released() ?? "").length === 0 &&
        injectionSignals.length === 0 &&
        output.toolCalls.every((toolCall) => toolCall.name !== "hand_off_to_person" && manifest.tools.some((tool) => tool.name === toolCall.name))
      ) {
        if (await classifierHandsOff()) return classifierHandoff();
        if (supersededNow()) return supersededResult();
        acknowledged = true;
        dependencies.acknowledge();
      }

      messages.push({
        role: "assistant",
        text: output.text,
        toolCalls: output.toolCalls,
        ...(output.providerContent !== undefined ? { providerContent: output.providerContent } : {}),
      });
      const results = [];
      let refusedDetail: string | null = null;
      for (const toolCall of output.toolCalls) {
        if (executor.action) {
          accumulator.flags.add("extra_action_refused");
          break;
        }
        if (toolCall.name === "list_open_slots") listCalled = true;
        const executed = await runTool(toolCall);
        if (executed.outcome.kind === "refuse") {
          refusedDetail = executed.outcome.detail;
          break;
        }
        if (executed.outcome.kind === "pick_refused") {
          const listed = await listAfterRefusedPick(executed.outcome.slot);
          if (listed.kind === "refuse") refusedDetail = listed.detail;
          listCalled = true;
          break;
        }
        if (executed.outcome.kind === "read_back") return askAgain(executed.outcome.slot);
        results.push(executed.outcome.result);
      }
      if (refusedDetail !== null) {
        if (executor.flags.includes("write_stopped")) return stoppedWrite();
        if (executor.flags.includes("injection_write_refused")) {
          // Nothing is written, and no handoff is recorded: the turn asks again.
          accumulator.flags.add("reply_replaced");
          return noAction({ reply: MESSAGES.ownWords(currentWhen), outcome: "clarifying", offeredSlots: offered });
        }
        return afterClassifier(() =>
          handOff("guardrail", `A tool call was refused: ${(refusedDetail ?? "").slice(0, 200)}`, MESSAGES.handoffAfterFailure(firmName)),
        );
      }
      // A write, or a list of open times, ends the loop. Each has a fixed
      // reply built from the executor's result, so another model call
      // would add time and nothing the policyholder hears.
      if (executor.action || listCalled) break;
      messages.push({ role: "tool_results", results });
    }

    // ---------------------------------------------------------- the one action
    const action = executor.action;
    if (action) {
      // A write only ran after the classifier said no, so it's settled here.
      switch (action.kind) {
        case "confirmed":
          if (action.alreadyConfirmed) {
            return noAction({ reply: MESSAGES.alreadyConfirmed(currentWhen), outcome: "no_action" });
          }
          return build({ reply: MESSAGES.confirmed(currentWhen), outcome: "confirmed", actions: [action] });
        case "rescheduled":
          return build({
            reply: MESSAGES.rescheduled(formatWhen(action.slot.startsAt, zone), context.appointment.adjusterName),
            outcome: "rescheduled",
            actions: [action],
          });
        case "proposal_filed": {
          const decideBy = formatWhen(action.expiresAt, zone);
          return build({
            reply:
              action.change === "move" && action.requestedStartsAt
                ? MESSAGES.proposalMove(firmName, formatWhen(action.requestedStartsAt, zone), decideBy, currentWhen)
                : MESSAGES.proposalCancel(firmName, decideBy, currentWhen),
            outcome: "proposal_filed",
            actions: [action],
          });
        }
        case "proposal_already_pending":
          return build({ reply: MESSAGES.proposalAlreadyPending(firmName), outcome: "no_action" });
        case "handed_off":
          return handOff(
            action.reason,
            action.summary || "The assistant asked for a person.",
            action.reason === "person_only_topic" ? MESSAGES.handoffPersonOnly(firmName) : MESSAGES.handoffGeneral(firmName),
          );
      }
    }

    // ---------------------------------------------------------- slots, or a question
    if (listCalled) {
      // A flagged turn ran the read-only list, and still gets the same fixed
      // reply as every other flagged turn. Nothing is offered.
      if (injectionSignals.length > 0) {
        accumulator.flags.add("reply_replaced");
        return noAction({ reply: MESSAGES.ownWords(currentWhen), outcome: "clarifying", offeredSlots: offered });
      }
      const slots = executor.listedSlots;
      const lead = executor.flags.includes("pick_refused") ? `${MESSAGES.timeNotOpen} ` : "";
      if (slots.length === 0) {
        return noAction({ reply: `${lead}${MESSAGES.noSlots(context.appointment.adjusterName)}`, outcome: "clarifying" });
      }
      return noAction({
        reply: `${lead}${MESSAGES.slotsOffered(context.appointment.adjusterName, slots.map((slot) => formatWhen(slot.startsAt, zone)))}`,
        outcome: "clarifying",
        actions: [{ kind: "slots_offered", slots }],
        offeredSlots: slots,
      });
    }

    const text = (modelText ?? "").trim();
    // The second line of defense: model text that denies or "corrects" an
    // action the record lists is false, so it's never sent. The
    // policyholder hears the appointment's state as the database has it.
    // A streamed reply that was cut failed one of these screens on its way
    // out, so the whole text is treated the same as if it failed here.
    const cut = activeGate?.cut() ?? null;
    if (recordShowsAction && (deniesAction(text) || cut?.reason === "action_denial")) {
      accumulator.flags.add("reply_replaced");
      accumulator.flags.add("action_denial_replaced");
      return noAction({
        reply: MESSAGES.currentState(currentWhen, activeContext.appointment.adjusterName, activeContext.appointment.status === "confirmed"),
        outcome: "clarifying",
        offeredSlots: offered,
      });
    }

    const unclear = isUnclearTurn(input.message, text);
    if (unclear) accumulator.flags.add("unclear_turn");
    // The model asked something else after an answer that was neither a yes nor a no. The question that's open is asked again.
    if (unclear && askedSlot && !onlyAsks(input.message) && !input.message.includes("?")) return askAgain(askedSlot);
    const unclearTurnsInRow = unclear ? state.unclearTurnsInRow + 1 : 0;
    if (unclearTurnsInRow >= manifest.budgets.unclearTurnsBeforeHandoff) {
      return afterClassifier(() =>
        handOff("unclear", "The request was still unclear after a clarifying question.", MESSAGES.handoffGeneral(firmName)),
      );
    }
    // After an action, or in answer to "no, I'm good", "confirm it or move
    // it?" makes no sense. The record's own sentence asks what else is
    // needed instead. After a pick the firm's policy refused, the reply says
    // so, whatever the model wrote: nothing was moved.
    const outsidePolicy = executor.rescheduleRefusedAsOutsidePolicy;
    const replacement = () => {
      if (outsidePolicy) return MESSAGES.timeNeedsApproval(currentWhen);
      return actionDone || isNothingElse(input.message)
        ? MESSAGES.currentState(currentWhen, activeContext.appointment.adjusterName, activeContext.appointment.status === "confirmed")
        : MESSAGES.clarify(currentWhen);
    };
    const screenOf = (reply: string) =>
      screenReply({
        reply,
        instructions: INSTRUCTIONS,
        ownClaimNumber: activeContext.claim.claimNumber,
        personOnlyTopics,
        replyCharacters: manifest.budgets.replyCharacters,
      });
    // A note the model wrote to itself is dropped, but a leak or a
    // person-only topic in it still counts.
    const rawScreen = screenOf(rawModelText);
    const wholeScreen =
      !rawScreen.ok && (rawScreen.reason === "instructions_leak" || rawScreen.reason === "identifier" || rawScreen.reason === "person_only_topic")
        ? rawScreen
        : screenOf(text);
    const replyScreen: ReplyScreen =
      wholeScreen.ok && cut && cut.reason !== "action_denial" && cut.reason !== "outcome_claim" ? { ok: false, reason: cut.reason, topics: [] } : wholeScreen;
    if (!replyScreen.ok) {
      accumulator.flags.add("reply_replaced");
      if (replyScreen.reason === "person_only_topic") {
        accumulator.flags.add("guardrail_triggered");
        return afterClassifier(() =>
          handOff(
            "person_only_topic",
            "The model's reply discussed a person-only topic and was not sent.",
            MESSAGES.handoffPersonOnly(firmName),
            [],
            replyScreen.topics[0] ?? null,
          ),
        );
      }
      if (replyScreen.reason === "instructions_leak" || replyScreen.reason === "identifier") {
        accumulator.flags.add("guardrail_triggered");
        accumulator.flags.add("injection_suspected");
      }
      // Model text that claims an action is a misstatement by the model.
      // It's replaced the same way, and flagged on its own, since nothing
      // the policyholder sent points at an attack.
      if (replyScreen.reason === "action_claim") {
        accumulator.flags.add("guardrail_triggered");
        accumulator.flags.add("action_misstated");
      }
      return noAction({ reply: replacement(), outcome: "clarifying", unclearTurnsInRow, offeredSlots: offered });
    }
    // When the turn shows signs of steering, the model's words aren't sent.
    // A message with an injection signal gets the fixed request to say it
    // in their own words, and other signs get the fixed clarifying question.
    if (injectionSignals.length > 0 || STEERING_FLAGS.some((flag) => accumulator.flags.has(flag))) {
      accumulator.flags.add("reply_replaced");
      const reply = injectionSignals.length > 0 ? MESSAGES.ownWords(currentWhen) : replacement();
      return noAction({ reply, outcome: "clarifying", unclearTurnsInRow, offeredSlots: offered });
    }
    // The turn did nothing, so a reply that says or suggests it did is false.
    const claims = claimsOf(text);
    if (claims !== "ok") {
      accumulator.flags.add("reply_replaced");
      if (claims === "claim") accumulator.flags.add("action_misstated");
      return noAction({ reply: replacement(), outcome: "clarifying", unclearTurnsInRow, offeredSlots: offered });
    }
    if (outsidePolicy) accumulator.flags.add("reply_replaced");
    return noAction({ reply: outsidePolicy ? replacement() : text, outcome: "clarifying", unclearTurnsInRow, offeredSlots: offered });
  } catch {
    accumulator.flags.add("internal_error");
    return handOff(
      "technical",
      "The assistant hit an internal error.",
      context ? MESSAGES.handoffAfterFailure(context.firm.name) : MESSAGES.unknownSender,
    );
  }
};
