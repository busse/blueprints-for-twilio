// Receipts in D1. prepareReceipt prices a finished conversation under the
// price list version in effect on its end date. meterText runs its INSERT
// with the removal of the saved figures, and recordReceipt runs it alone. The
// database refuses any later change (migrations/0001_receipts.sql), so the
// estimate as recorded is a fact about the day it was made. readReceipts
// reads them back with their usage, so the report can re-estimate them
// under any other version without touching the rows.

import { estimateCost, type ConversationUsage } from "./costs";
import type { ConversationTiming, MeteredConversation } from "./meter";
import { isSuccess, type Outcome } from "./outcomes";
import { priceListVersionAt } from "./prices";

export type StoredReceipt = {
  conversationId: string;
  appointmentId: string | null;
  outcome: Outcome;
  usage: ConversationUsage;
  timing: ConversationTiming;
  /** The estimate made when the conversation ended. */
  recorded: { version: string; totalMicroUsd: number; partial: boolean };
};

type ReceiptRow = {
  conversation_id: string;
  appointment_id: string | null;
  outcome: Outcome;
  started_at: string;
  ended_at: string;
  turns: number;
  model_ms: number;
  model_name: string;
  input_tokens: number | null;
  cache_read_tokens: number | null;
  cache_write_tokens: number | null;
  output_tokens: number | null;
  outbound_segments: number | null;
  inbound_segments: number | null;
  orchestrator_characters: number | null;
  memory_recalls: number | null;
  price_list_version: string;
  estimated_cost_micro_usd: number;
  cost_partial: number;
};

export type FinishedConversation = { conversationId: string; appointmentId: string | null; outcome: Outcome; metered: MeteredConversation };

/** A condition in SQL. The receipt is written only when it holds. */
export type Condition = { sql: string; values: (string | number)[] };

/** Prices one conversation, and prepares the INSERT that writes its receipt. Nothing is written until the statement runs. */
export const prepareReceipt = (database: D1Database, input: FinishedConversation, onlyWhen: Condition = { sql: "true", values: [] }): { receipt: StoredReceipt; statement: D1PreparedStatement } => {
  const { usage, timing } = input.metered;
  const version = priceListVersionAt(new Date(timing.endedAt));
  if (!version) throw new Error(`no price list version is in effect on ${timing.endedAt.slice(0, 10)}`);
  if (isSuccess(input.outcome) && input.appointmentId === null) throw new Error(`a ${input.outcome} conversation counts as a success, so it needs an appointmentId, the id of what it's about`);
  const estimate = estimateCost(usage, version);
  const statement = database
    .prepare(
      `INSERT INTO receipts (conversation_id, appointment_id, channel, outcome, started_at, ended_at, turns, model_ms, model_name,
         input_tokens, cache_read_tokens, cache_write_tokens, output_tokens, outbound_segments, inbound_segments,
         orchestrator_characters, memory_recalls, price_list_version, estimated_cost_micro_usd, cost_partial, cost_lines)
       SELECT ?, ?, 'sms', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${onlyWhen.sql}`,
    )
    .bind(
      input.conversationId, input.appointmentId, input.outcome, timing.startedAt, timing.endedAt, timing.turns, timing.modelMs, usage.modelName,
      usage.inputTokens, usage.cacheReadTokens, usage.cacheWriteTokens, usage.outputTokens, usage.outboundSegments, usage.inboundSegments,
      usage.orchestratorCharacters, usage.memoryRecalls, estimate.version, estimate.totalMicroUsd, estimate.partial ? 1 : 0, JSON.stringify(estimate.lines),
      ...onlyWhen.values,
    );
  const recorded = { version: estimate.version, totalMicroUsd: estimate.totalMicroUsd, partial: estimate.partial };
  return { statement, receipt: { conversationId: input.conversationId, appointmentId: input.appointmentId, outcome: input.outcome, usage, timing, recorded } };
};

/** Prices and writes one conversation's receipt. A conversation id can have one receipt only. */
export const recordReceipt = async (database: D1Database, input: FinishedConversation): Promise<StoredReceipt> => {
  const { receipt, statement } = prepareReceipt(database, input);
  await statement.run();
  return receipt;
};

const fromRow = (row: ReceiptRow): StoredReceipt => ({
  conversationId: row.conversation_id,
  appointmentId: row.appointment_id,
  outcome: row.outcome,
  usage: {
    modelName: row.model_name,
    inputTokens: row.input_tokens,
    cacheReadTokens: row.cache_read_tokens,
    cacheWriteTokens: row.cache_write_tokens,
    outputTokens: row.output_tokens,
    outboundSegments: row.outbound_segments,
    inboundSegments: row.inbound_segments,
    orchestratorCharacters: row.orchestrator_characters,
    memoryRecalls: row.memory_recalls,
  },
  timing: { startedAt: row.started_at, endedAt: row.ended_at, turns: row.turns, modelMs: row.model_ms },
  recorded: { version: row.price_list_version, totalMicroUsd: row.estimated_cost_micro_usd, partial: row.cost_partial === 1 },
});

/** Receipts whose conversations ended from `fromInclusive` up to `toExclusive` (ISO times), oldest first. */
export const readReceipts = async (database: D1Database, period: { fromInclusive: string; toExclusive: string }): Promise<StoredReceipt[]> => {
  const result = await database
    .prepare("SELECT * FROM receipts WHERE ended_at >= ? AND ended_at < ? ORDER BY ended_at, conversation_id")
    .bind(period.fromInclusive, period.toExclusive)
    .all<ReceiptRow>();
  return result.results.map(fromRow);
};
