// One receipt per call. The core returns receipt data for every turn. A
// call can have several turns, and the channel records them as one
// receipt at the end, through receipt_record under the agent's session.
// The database prices it (docs/receipts-and-costs.md).
//
// What the receipt holds, and how each figure is built:
//
//   tokens               summed over the call's turns
//   tool calls           summed, held at 100 (the column's CHECK allows 0 to 100)
//   latency_ms           the summed model and classifier latency the core reports
//   outcome              the most consequential outcome of any turn (see below),
//                        or abandoned for a call that ended early with nothing
//                        more than no_action
//   SMS segments         0 both ways, since nothing was texted
//   voice seconds        the call's length as the call object measured it
//   Orchestrator chars   the caller's complete prompts plus everything the
//                        object sent to be spoken, the greeting included
//   Memory generation    null: the Worker can't see it, so the receipt is partial
//   Memory recalls       0: the SDK's memory mode is left at its default
//
//   cache tokens         summed over the turns, or null when any turn's model
//                        didn't report them
//   timing               the classifier, model, and tool milliseconds summed
//                        over the turns, and the longest wait from a caller's
//                        prompt to the first spoken token
//
// The turn count and the interrupts have no place in receipt_record's
// arguments. The channel logs them with the call summary.
//
// The receipt's signals (src/domain/misses.ts) are the turns' signals
// summed, plus turn_too_slow for each turn that passed its time limit and
// call_time_limit when the call reached its length cap. The channel stores
// them beside the receipt with receipt_signals_record.

import type { ReceiptData } from "../../agent/turn";
import { addSignals, hasSignals, type SignalCounts } from "../../domain/misses";
import type { ReceiptOutcome } from "../../domain/outcomes";
import { receiptRecordArguments } from "../sms/records";
import type { CallEnding } from "./spoken-replies";

/** The column's CHECK: tool_calls between 0 and 100. */
export const MAX_RECEIPT_TOOL_CALLS = 100;

const OUTCOME_RANK: Record<ReceiptData["receiptOutcome"], number> = {
  no_action: 0,
  confirmed: 1,
  rescheduled: 2,
  proposal_created: 3,
  handed_to_person: 4,
};

export type CallTotals = {
  turns: number;
  modelCalls: number;
  inputTokens: number;
  outputTokens: number;
  toolCalls: number;
  modelLatencyMs: number;
  /** Summed over the turns. Null once a turn's model didn't report it. */
  cacheReadInputTokens: number | null;
  cacheWriteInputTokens: number | null;
  /** Summed over the turns that asked the classifier, or null when none did. */
  classifierMs: number | null;
  modelMs: number;
  toolMs: number;
  /** Whether any turn reported its timing. Without it the receipt's timing columns stay empty. */
  timed: boolean;
  /** Characters of the caller's complete prompts. */
  promptCharacters: number;
  /** The last turn's model name, since a call uses one configured model. */
  modelName: string | null;
  firmId: string | null;
  appointmentId: string | null;
  claimId: string | null;
  outcome: ReceiptData["receiptOutcome"];
  /** The turns' signals summed. Optional so totals stored before it existed still restore. */
  signals?: SignalCounts;
};

export const emptyCallTotals: CallTotals = {
  turns: 0,
  modelCalls: 0,
  inputTokens: 0,
  outputTokens: 0,
  toolCalls: 0,
  modelLatencyMs: 0,
  cacheReadInputTokens: 0,
  cacheWriteInputTokens: 0,
  classifierMs: null,
  modelMs: 0,
  toolMs: 0,
  timed: false,
  promptCharacters: 0,
  modelName: null,
  firmId: null,
  appointmentId: null,
  claimId: null,
  outcome: "no_action",
};

/**
 * A cache figure summed over turns. A turn whose figure is null (not
 * measured), or missing while it has input tokens, makes the total unknown.
 */
const sumKnown = (total: number | null, turn: number | null | undefined, inputTokens: number): number | null => {
  if (total === null || turn === null) return null;
  if (turn !== undefined) return total + turn;
  return inputTokens === 0 ? total : null;
};

/** Adds one turn's receipt data to the call's totals. */
export const addTurn = (totals: CallTotals, receipt: ReceiptData): CallTotals => ({
  turns: totals.turns + 1,
  modelCalls: totals.modelCalls + receipt.modelCalls,
  inputTokens: totals.inputTokens + receipt.inputTokens,
  outputTokens: totals.outputTokens + receipt.outputTokens,
  toolCalls: totals.toolCalls + receipt.toolCalls,
  modelLatencyMs: totals.modelLatencyMs + receipt.latencyMs,
  cacheReadInputTokens: sumKnown(totals.cacheReadInputTokens, receipt.cacheReadInputTokens, receipt.inputTokens),
  cacheWriteInputTokens: sumKnown(totals.cacheWriteInputTokens, receipt.cacheWriteInputTokens, receipt.inputTokens),
  classifierMs:
    receipt.timing?.classifierMs === null || receipt.timing?.classifierMs === undefined ? totals.classifierMs : (totals.classifierMs ?? 0) + receipt.timing.classifierMs,
  modelMs: totals.modelMs + (receipt.timing?.modelCallMs ?? []).reduce((sum, milliseconds) => sum + milliseconds, 0),
  toolMs: totals.toolMs + (receipt.timing?.toolCallMs ?? []).reduce((sum, call) => sum + call.ms, 0),
  timed: totals.timed || receipt.timing !== undefined,
  promptCharacters: totals.promptCharacters + receipt.inboundCharacters,
  modelName: receipt.modelName,
  firmId: receipt.firmId,
  appointmentId: receipt.appointmentId ?? totals.appointmentId,
  claimId: receipt.claimId ?? totals.claimId,
  outcome: OUTCOME_RANK[receipt.receiptOutcome] > OUTCOME_RANK[totals.outcome] ? receipt.receiptOutcome : totals.outcome,
  ...(hasSignals(totals.signals) || hasSignals(receipt.signals) ? { signals: addSignals(totals.signals ?? {}, receipt.signals ?? {}) } : {}),
});

/** Adds one turn that passed its time limit to the call's signals. */
export const addSlowTurn = (totals: CallTotals): CallTotals => ({
  ...totals,
  signals: addSignals(totals.signals ?? {}, { turn_too_slow: 1 }),
});

/** The call's signals, with call_time_limit when the call reached its length cap. */
export const callSignals = (totals: CallTotals, ending: CallEnding | null): SignalCounts =>
  addSignals(totals.signals ?? {}, ending === "time_limit" ? { call_time_limit: 1 } : {});

const TURN_OUTCOME: Record<ReceiptData["receiptOutcome"], ReceiptData["outcome"]> = {
  no_action: "no_action",
  confirmed: "confirmed",
  rescheduled: "rescheduled",
  proposal_created: "proposal_filed",
  handed_to_person: "handed_off",
};

/** A call's receipt. Its outcome can also be abandoned, which no single turn records. */
export type CallReceipt = Omit<ReceiptData, "receiptOutcome"> & { receiptOutcome: ReceiptOutcome };

/**
 * The outcome a call's receipt records. A call that ended early
 * ("abandoned") records abandoned when no turn did more than no_action.
 * A call that confirmed, moved, proposed, or handed off before it ended
 * keeps that outcome, since it happened, and the log still says the call
 * was abandoned. Abandoned never counts as a saved inspection.
 */
export const callOutcome = (outcome: ReceiptData["receiptOutcome"], ending: CallEnding | null): ReceiptOutcome =>
  ending === "abandoned" && outcome === "no_action" ? "abandoned" : outcome;

/**
 * The call's one receipt, or null when no turn ran. `spokenCharacters` is
 * every character the object sent to be spoken, the greeting included.
 */
export const callReceipt = (
  totals: CallTotals,
  spokenCharacters: number,
  firstTokenMs: number | null = null,
  ending: CallEnding | null = null,
): CallReceipt | null => {
  if (totals.turns === 0 || totals.firmId === null || totals.modelName === null) return null;
  return {
    firmId: totals.firmId,
    appointmentId: totals.appointmentId,
    claimId: totals.claimId,
    channel: "voice",
    modelName: totals.modelName,
    modelCalls: totals.modelCalls,
    inputTokens: totals.inputTokens,
    outputTokens: totals.outputTokens,
    latencyMs: totals.modelLatencyMs,
    toolCalls: Math.min(totals.toolCalls, MAX_RECEIPT_TOOL_CALLS),
    toolNames: [],
    outcome: TURN_OUTCOME[totals.outcome],
    receiptOutcome: callOutcome(totals.outcome, ending),
    messageSegments: 0,
    inboundSegments: 0,
    inboundCharacters: totals.promptCharacters,
    replyCharacters: spokenCharacters,
    ...(totals.cacheReadInputTokens !== null ? { cacheReadInputTokens: totals.cacheReadInputTokens } : {}),
    ...(totals.cacheWriteInputTokens !== null ? { cacheWriteInputTokens: totals.cacheWriteInputTokens } : {}),
    ...(totals.timed ? { timing: { classifierMs: totals.classifierMs, modelCallMs: [totals.modelMs], toolCallMs: [{ name: "all", ms: totals.toolMs }], totalMs: totals.modelMs + totals.toolMs } } : {}),
    ...(firstTokenMs !== null ? { firstTokenMs } : {}),
    ...(hasSignals(callSignals(totals, ending)) ? { signals: callSignals(totals, ending) } : {}),
  };
};

/** The call's length in whole seconds, rounded up. */
export const voiceSecondsOf = (startedAtMs: number, endedAtMs: number): number =>
  Math.max(0, Math.ceil((endedAtMs - startedAtMs) / 1000));

/**
 * receipt_record's arguments for a call. They're the SMS channel's
 * arguments for the same receipt data (tokens, outcome, Orchestrator
 * characters, Memory generation null, Memory recalls 0, inbound segments
 * from the data, which are 0 here), with the call's voice seconds.
 */
export const callReceiptArguments = (receipt: CallReceipt, voiceSeconds: number) => ({
  ...receiptRecordArguments({ ...receipt, receiptOutcome: "no_action" }),
  p_outcome: receipt.receiptOutcome,
  p_voice_seconds: voiceSeconds,
  p_transcription_seconds: voiceSeconds,
  p_first_token_ms: receipt.firstTokenMs !== undefined ? Math.round(Math.max(0, receipt.firstTokenMs)) : null,
});
