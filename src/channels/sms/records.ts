// What the SMS host keeps for the conversation core between deliveries:
// processed inbound events (for idempotency across Worker isolates), the
// conversation state the core asks its host to carry, and a receipt for
// each turn. The Supabase implementation runs every call through an audited
// function under the firm's agent session, so the database checks the
// agent's permissions and scopes every row to its firm.

import type { SupabaseClient } from "@supabase/supabase-js";

import {
  UNMATCHED_HANDOFF_ANSWERS,
  type ChannelConversationAnswer,
  type InboundEventClaim,
  type UnmatchedHandoffAnswer,
} from "../../domain/handoffs";
import { COMPLETED_ACTION_LIMIT, type CompletedAction, type OfferedSlot } from "../../agent/prompt";
import { timesSurelyHeard, type ConversationState, type ReceiptData } from "../../agent/turn";
import { hasSignals, type SignalCounts } from "../../domain/misses";

/** A Twilio conversation a channel handled, as channel_conversation_record takes it. */
export type ChannelConversation = {
  conversationId: string;
  channel: "sms" | "voice";
  /** The sender's or caller's number, so the database can link the policyholder. Never logged. */
  phone: string | null;
  /** The call's CallSid, for a voice conversation. */
  callSid: string | null;
};

/**
 * What recording a conversation answered. "another_firm" means the
 * conversation id is already recorded for a different firm (VL004), which
 * the channels treat as a routing error.
 */
export type ConversationRecordAnswer = ChannelConversationAnswer | "another_firm";

export type ConversationRecords = {
  /** Claims an event before any work. Anything other than "claimed" means stop. */
  claimEvent: (eventId: string) => Promise<InboundEventClaim>;
  completeEvent: (eventId: string, outcome: string) => Promise<void>;
  /** The carried state for this sender, or null when there is none or it expired. */
  loadState: (senderPhone: string) => Promise<ConversationState | null>;
  saveState: (senderPhone: string, state: ConversationState) => Promise<void>;
  /** Records the turn's receipt. Skipped when the turn found no appointment or claim. */
  recordReceipt: (receipt: ReceiptData) => Promise<"recorded" | "skipped">;
  /** Records that this firm's channel handled a Twilio conversation. */
  recordConversation: (conversation: ChannelConversation) => Promise<ConversationRecordAnswer>;
  /**
   * Records a handoff for a number that isn't a policyholder's in the firm,
   * at most once per number per firm per 24 hours.
   */
  recordUnmatchedHandoff: (handoff: { phone: string; channel: "sms" | "voice"; summary: string }) => Promise<UnmatchedHandoffAnswer>;
  /**
   * Opts a number out of automated contact on one channel, after a STOP
   * (contact_opt_out_by_phone). Answers how many policyholders it opted
   * out. Optional so hosts and fakes without it still build.
   */
  recordOptOut?: (input: { phone: string; channel: "sms" | "voice" }) => Promise<number>;
};

/** The shape channel_conversations.conversation_id accepts. */
export const CONVERSATION_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;

/** How long carried state lasts after the last turn. */
export const CONVERSATION_STATE_TTL_MINUTES = 24 * 60;

/** The most turns without an action conversation_state_save accepts. */
export const STORED_TURNS_WITHOUT_ACTION_LIMIT = 100;

/** The most offered slots conversation_state_save accepts. */
export const STORED_OFFERED_SLOT_LIMIT = 9;

/** A completed action as conversation_state_save stores it, in snake case. */
export type StoredCompletedAction =
  | { kind: "confirmed"; at: string; starts_at: string }
  | { kind: "slots_listed"; at: string; starts_ats: string[] }
  | { kind: "rescheduled"; at: string; from_starts_at: string; to_starts_at: string }
  | { kind: "proposal_filed"; at: string; change: "move" | "cancel"; requested_starts_at: string | null; expires_at: string }
  | { kind: "handed_off"; at: string };

/**
 * The six keys conversation_state_save accepts. The transcript is not
 * stored. The completed actions and the turns without an action give the
 * SMS channel the same record of its own actions that a voice call keeps
 * in memory, so a reply that denies an earlier action is caught on a later
 * text message too.
 */
export type StoredState = {
  turns: number;
  unclear_turns_in_row: number;
  turns_without_action: number;
  tokens_used: number;
  offered_slots: { slot_id: string; starts_at: string; ends_at: string }[];
  completed_actions: StoredCompletedAction[];
};

const toStoredAction = (action: CompletedAction): StoredCompletedAction => {
  switch (action.kind) {
    case "confirmed":
      return { kind: "confirmed", at: action.at, starts_at: action.startsAt };
    case "slots_listed":
      return { kind: "slots_listed", at: action.at, starts_ats: action.startsAts.slice(0, STORED_OFFERED_SLOT_LIMIT) };
    case "rescheduled":
      return { kind: "rescheduled", at: action.at, from_starts_at: action.fromStartsAt, to_starts_at: action.toStartsAt };
    case "proposal_filed":
      return { kind: "proposal_filed", at: action.at, change: action.change, requested_starts_at: action.requestedStartsAt, expires_at: action.expiresAt };
    case "handed_off":
      return { kind: "handed_off", at: action.at };
  }
};

/**
 * "Should I book it?" is stored as a last list of one time, so the six keys
 * are enough. Once another reply was sent, that entry is dropped, and a
 * later yes doesn't answer it.
 */
const isQuestion = (action: CompletedAction | undefined): action is CompletedAction & { kind: "slots_listed" } => action?.kind === "slots_listed" && action.startsAts.length === 1;

const withoutOldQuestion = (state: ConversationState): readonly CompletedAction[] => {
  const actions = state.completedActions ?? [];
  return state.asked === undefined && isQuestion(actions.at(-1)) ? actions.slice(0, -1) : actions;
};

export const toStoredState = (state: ConversationState): StoredState => ({
  turns: state.turns,
  unclear_turns_in_row: state.unclearTurnsInRow,
  turns_without_action: Math.min(state.turnsWithoutAction ?? 0, STORED_TURNS_WITHOUT_ACTION_LIMIT),
  tokens_used: state.tokensUsed,
  offered_slots: state.offeredSlots
    .slice(0, STORED_OFFERED_SLOT_LIMIT)
    .map((slot) => ({ slot_id: slot.slotId, starts_at: slot.startsAt, ends_at: slot.endsAt })),
  completed_actions: withoutOldQuestion(state).slice(-COMPLETED_ACTION_LIMIT).map(toStoredAction),
});

/** How long after a turn starts its list can't have been read and answered yet. */
export const LIST_UNREAD_MS = 5_000;

/**
 * The state as the sender saw it. Two texts can come before the first
 * one's reply, as "1" and then "2". When the first gets a new list, the
 * second was written about the old one, so a time it seems to pick is read
 * back first (timesSurelyHeard).
 */
export const stateAsSeen = (state: ConversationState, messageCreatedAt: string | null): ConversationState => {
  const listedAt = (state.completedActions ?? []).filter((action) => action.kind === "slots_listed").at(-1)?.at;
  if (messageCreatedAt === null || listedAt === undefined || state.offeredSlots.length === 0) return state;
  return Date.parse(messageCreatedAt) < Date.parse(listedAt) + LIST_UNREAD_MS ? timesSurelyHeard(state, state.offeredSlots.length, 0) : state;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const count = (value: unknown): number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : 0;

const INSTANT_PATTERN = /^\d{4}-\d{2}-\d{2}T[0-9:.]{5,15}(Z|[+-]\d{2}:\d{2})$/;

const instant = (value: unknown): string | null => (typeof value === "string" && INSTANT_PATTERN.test(value) ? value : null);

/** One stored action read back, or null when it's malformed. */
const fromStoredAction = (value: unknown): CompletedAction | null => {
  if (!isRecord(value)) return null;
  const at = instant(value["at"]);
  if (at === null) return null;
  switch (value["kind"]) {
    case "confirmed": {
      const startsAt = instant(value["starts_at"]);
      return startsAt === null ? null : { kind: "confirmed", at, startsAt };
    }
    case "slots_listed": {
      const listed = value["starts_ats"];
      if (!Array.isArray(listed)) return null;
      const startsAts = listed.map(instant);
      return startsAts.every((startsAt): startsAt is string => startsAt !== null) ? { kind: "slots_listed", at, startsAts } : null;
    }
    case "rescheduled": {
      const fromStartsAt = instant(value["from_starts_at"]);
      const toStartsAt = instant(value["to_starts_at"]);
      return fromStartsAt === null || toStartsAt === null ? null : { kind: "rescheduled", at, fromStartsAt, toStartsAt };
    }
    case "proposal_filed": {
      const change = value["change"];
      const expiresAt = instant(value["expires_at"]);
      const requested = value["requested_starts_at"];
      const requestedStartsAt = requested === null ? null : instant(requested);
      if ((change !== "move" && change !== "cancel") || expiresAt === null || (requested !== null && requestedStartsAt === null)) return null;
      return { kind: "proposal_filed", at, change, requestedStartsAt, expiresAt };
    }
    case "handed_off":
      return { kind: "handed_off", at };
    default:
      return null;
  }
};

/** Reads stored state back defensively. Anything malformed is dropped. */
export const fromStoredState = (value: unknown): ConversationState | null => {
  if (!isRecord(value)) return null;
  const slots = Array.isArray(value["offered_slots"]) ? value["offered_slots"] : [];
  const offeredSlots: OfferedSlot[] = slots.flatMap((slot) =>
    isRecord(slot) &&
    typeof slot["slot_id"] === "string" &&
    /^slot-[1-9]$/.test(slot["slot_id"]) &&
    typeof slot["starts_at"] === "string" &&
    typeof slot["ends_at"] === "string"
      ? [{ slotId: slot["slot_id"], startsAt: slot["starts_at"], endsAt: slot["ends_at"] }]
      : [],
  );
  const storedActions = Array.isArray(value["completed_actions"]) ? value["completed_actions"] : [];
  const completedActions = storedActions
    .map(fromStoredAction)
    .filter((action): action is CompletedAction => action !== null)
    .slice(-COMPLETED_ACTION_LIMIT);
  const last = completedActions.at(-1);
  const asked = isQuestion(last) ? offeredSlots.find((slot) => Date.parse(slot.startsAt) === Date.parse(last.startsAts[0] ?? ""))?.startsAt : undefined;
  return {
    appointmentId: typeof value["appointment_id"] === "string" ? value["appointment_id"] : null,
    turns: count(value["turns"]),
    unclearTurnsInRow: count(value["unclear_turns_in_row"]),
    turnsWithoutAction: Math.min(count(value["turns_without_action"]), STORED_TURNS_WITHOUT_ACTION_LIMIT),
    tokensUsed: count(value["tokens_used"]),
    offeredSlots,
    transcript: [],
    ...(asked !== undefined ? { asked } : {}),
    completedActions,
  };
};

/** The column's CHECK: model_calls between 0 and 100. */
export const MAX_RECEIPT_MODEL_CALLS = 100;

const sumOf = (values: readonly number[]): number => values.reduce((total, value) => total + Math.max(0, value), 0);

/**
 * The usage the SMS channel can measure for one turn, as receipt_record
 * takes it. The database prices it. Null marks a figure the channel can't
 * measure, which makes the receipt's cost partial.
 *
 * Measured, from what the Worker sees:
 * - model tokens, as the provider reported them, with the prompt cache's
 *   reads and writes when the provider reported them (null when it didn't,
 *   and 0 for a turn with no model tokens)
 * - SMS segments out and in, estimated from the text (GSM-7 or UCS-2)
 * - Conversation Orchestrator ingestion, as the characters of the message
 *   and of the reply sent
 * - Conversation Memory recalls, which are 0, because the channel leaves
 *   the SDK's memory mode at its default, which recalls nothing
 * - voice seconds and transcription seconds, which are 0 on this channel
 * - the turn's timing: model calls, the classifier's time, the summed
 *   model and tool call times (time to first token is a voice figure, so
 *   it's null here)
 *
 * Not measured:
 * - Conversation Memory generation. The firm's Conversation Configuration
 *   names a memory store, and the Worker can't see how many characters
 *   Twilio reads to generate memories from the conversation.
 * - Conversation Intelligence language operator characters. The summary
 *   runs once a conversation ends, after its receipts are written, and its
 *   webhook carries no character count the Worker could attribute to them
 *   (docs/receipts-and-costs.md).
 */
export const receiptRecordArguments = (receipt: ReceiptData) => ({
  p_appointment_id: receipt.appointmentId,
  p_claim_id: receipt.claimId,
  p_channel: receipt.channel,
  p_model_name: receipt.modelName.slice(0, 80),
  p_input_tokens: receipt.inputTokens,
  p_output_tokens: receipt.outputTokens,
  p_message_segments: receipt.messageSegments,
  p_latency_ms: Math.round(receipt.latencyMs),
  p_tool_calls: receipt.toolCalls,
  p_outcome: receipt.receiptOutcome,
  p_inbound_message_segments: receipt.inboundSegments,
  p_voice_seconds: 0,
  p_orchestrator_characters: receipt.inboundCharacters + receipt.replyCharacters,
  p_memory_generation_characters: null,
  p_memory_recalls: 0,
  p_cache_read_input_tokens: receipt.cacheReadInputTokens ?? (receipt.inputTokens === 0 ? 0 : null),
  p_cache_write_input_tokens: receipt.cacheWriteInputTokens ?? (receipt.inputTokens === 0 ? 0 : null),
  p_transcription_seconds: 0,
  p_intelligence_operator_characters: null,
  p_model_calls: Math.min(receipt.modelCalls, MAX_RECEIPT_MODEL_CALLS),
  p_classifier_ms: receipt.timing && receipt.timing.classifierMs !== null ? Math.round(Math.max(0, receipt.timing.classifierMs)) : null,
  p_model_ms: receipt.timing ? Math.round(sumOf(receipt.timing.modelCallMs)) : null,
  p_tool_ms: receipt.timing ? Math.round(sumOf(receipt.timing.toolCallMs.map((call) => call.ms))) : null,
  p_first_token_ms: null,
});

/**
 * Stores a receipt's signal names and counts beside it, through
 * receipt_signals_record under the agent's session. Nothing is called for
 * a receipt without signals, which is most of them. The voice channel uses
 * the same call for a call's receipt.
 *
 * It never throws. The receipt is already written, and a channel that saw
 * an error here would treat the turn as failed and could run it again, so
 * a failure is logged with the database code and the receipt keeps no
 * signals.
 */
export const recordReceiptSignals = async (
  client: SupabaseClient,
  receiptId: unknown,
  signals: SignalCounts | undefined,
  logError: (line: string) => void,
): Promise<"recorded" | "none" | "failed"> => {
  if (!hasSignals(signals)) return "none";
  if (typeof receiptId !== "string") {
    logError(JSON.stringify({ event: "receipt_signals.failed", error: "receipt_record returned no receipt id" }));
    return "failed";
  }
  try {
    const { error } = await client.rpc("receipt_signals_record", { p_receipt_id: receiptId, p_signals: signals });
    if (!error) return "recorded";
    logError(JSON.stringify({ event: "receipt_signals.failed", error: error.code ?? "unknown" }));
  } catch {
    logError(JSON.stringify({ event: "receipt_signals.failed", error: "the call did not complete" }));
  }
  return "failed";
};

const claimOf = (value: unknown): InboundEventClaim => {
  if (value === "claimed" || value === "duplicate" || value === "in_progress") return value;
  throw new Error("inbound_event_claim returned an unknown answer");
};

/** Errors carry the database code only, never the arguments. */
const failed = (operation: string, error: { code?: string } | null): Error =>
  new Error(`${operation} failed (${error?.code ?? "unknown"})`);

export const createSupabaseRecords = (options: {
  client: SupabaseClient;
  firmId: string;
  /** Where a failed signal write is logged, as one JSON line. The wiring module passes the Worker's error log. */
  logError?: (line: string) => void;
}): ConversationRecords => {
  const { client, firmId } = options;
  const logError = options.logError ?? (() => undefined);
  return {
    claimEvent: async (eventId) => {
      const { data, error } = await client.rpc("inbound_event_claim", { p_firm_id: firmId, p_event_id: eventId, p_channel: "sms" });
      if (error) throw failed("inbound_event_claim", error);
      return claimOf(data);
    },
    completeEvent: async (eventId, outcome) => {
      const { error } = await client.rpc("inbound_event_complete", { p_firm_id: firmId, p_event_id: eventId, p_outcome: outcome });
      if (error) throw failed("inbound_event_complete", error);
    },
    loadState: async (senderPhone) => {
      const { data, error } = await client.rpc("conversation_state_load", { p_firm_id: firmId, p_phone: senderPhone });
      if (error) throw failed("conversation_state_load", error);
      return fromStoredState(data);
    },
    saveState: async (senderPhone, state) => {
      const { error } = await client.rpc("conversation_state_save", {
        p_firm_id: firmId,
        p_phone: senderPhone,
        p_appointment_id: state.appointmentId,
        p_state: toStoredState(state),
        p_ttl_minutes: CONVERSATION_STATE_TTL_MINUTES,
      });
      if (error) throw failed("conversation_state_save", error);
    },
    recordReceipt: async (receipt) => {
      if (receipt.firmId !== firmId) throw new Error("the receipt belongs to another firm");
      if (receipt.appointmentId === null && receipt.claimId === null) return "skipped";
      const { data, error } = await client.rpc("receipt_record", receiptRecordArguments(receipt));
      if (error) throw failed("receipt_record", error);
      await recordReceiptSignals(client, data, receipt.signals, logError);
      return "recorded";
    },
    recordConversation: async (conversation) => {
      if (!CONVERSATION_ID_PATTERN.test(conversation.conversationId)) throw new Error("the conversation id is malformed");
      const { data, error } = await client.rpc("channel_conversation_record", {
        p_firm_id: firmId,
        p_conversation_id: conversation.conversationId,
        p_channel: conversation.channel,
        p_phone: conversation.phone,
        p_call_sid: conversation.callSid,
      });
      if (error?.code === "VL004") return "another_firm";
      if (error) throw failed("channel_conversation_record", error);
      if (data === "recorded" || data === "seen") return data;
      throw new Error("channel_conversation_record returned an unknown answer");
    },
    recordUnmatchedHandoff: async (handoff) => {
      const { data, error } = await client.rpc("handoff_record_unmatched", {
        p_firm_id: firmId,
        p_phone: handoff.phone,
        p_channel: handoff.channel,
        p_summary: handoff.summary,
      });
      if (error) throw failed("handoff_record_unmatched", error);
      const answer = UNMATCHED_HANDOFF_ANSWERS.find((candidate) => candidate === data);
      if (!answer) throw new Error("handoff_record_unmatched returned an unknown answer");
      return answer;
    },
    recordOptOut: async (input) => {
      const { data, error } = await client.rpc("contact_opt_out_by_phone", { p_firm_id: firmId, p_phone: input.phone, p_channel: input.channel });
      if (error) throw failed("contact_opt_out_by_phone", error);
      return Number(data);
    },
  };
};
