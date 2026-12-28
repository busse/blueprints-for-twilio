// What a receipt cost, from its usage and a price list version. This is the
// pure TypeScript twin of receipt_cost
// (supabase/migrations/20261210120003_audited_functions.sql). The costs
// stack suite runs both on a table of cases and checks they agree.
//
// The method:
//
// 1. Each usage figure becomes one line, in the order of
//    RECEIPT_PRICE_ITEMS.
// 2. Voice seconds become whole minutes, rounded up, for the voice minute
//    and the Conversation Relay minute. Transcription is priced per minute
//    and counted in seconds, so its line's unit quantity is 60.
// 3. Input tokens include the prompt cache's reads and writes, as the
//    provider reports them. The input line prices what's left after the
//    cache lines take theirs. A cache figure that wasn't measured (null) is
//    left in the input line at the input price.
// 4. A line's cost is quantity times price divided by the price's unit
//    quantity, in micro-dollars, rounded half up to a whole micro-dollar.
//    The arithmetic is integer only. The total is the sum of the rounded
//    lines.
// 5. A figure the channel didn't measure (null) costs 0 and makes the
//    receipt partial. So does a figure above 0 with no price line in the
//    version, such as tokens from a model the list doesn't price. A figure
//    of 0 with no price line costs 0 and leaves the receipt complete.

import { findPriceLine, RECEIPT_PRICE_ITEMS, type PriceItem, type PriceListVersion, type ReceiptPriceItem } from "./prices";

/** What a receipt records about the work a turn did. Null means the channel didn't measure it. */
export type ReceiptUsage = {
  modelName: string;
  /** Every input token, the prompt cache's reads and writes included. */
  inputTokens: number;
  /** Input tokens read from the prompt cache. */
  cacheReadInputTokens: number | null;
  /** Input tokens written to the prompt cache. */
  cacheWriteInputTokens: number | null;
  outputTokens: number;
  /** SMS segments sent. */
  outboundSegments: number;
  /** SMS segments received. */
  inboundSegments: number | null;
  voiceSeconds: number;
  /** Characters Conversation Orchestrator ingested. */
  orchestratorCharacters: number | null;
  /** Characters Conversation Memory read and wrote to generate memories. */
  memoryGenerationCharacters: number | null;
  memoryRecalls: number | null;
  /** Seconds of real-time transcription of a call. 0 on a text message. */
  transcriptionSeconds: number | null;
  /** Characters Conversation Intelligence language operators read and wrote for the turn. */
  intelligenceOperatorCharacters: number | null;
};

export const COST_GROUPS = ["model", "messaging", "voice", "conversations"] as const;

export type CostGroup = (typeof COST_GROUPS)[number];

export const COST_GROUP_OF: Readonly<Record<PriceItem, CostGroup>> = {
  model_input_tokens: "model",
  model_cache_read_tokens: "model",
  model_cache_write_tokens: "model",
  model_output_tokens: "model",
  sms_outbound_segment: "messaging",
  sms_inbound_segment: "messaging",
  voice_inbound_local_minute: "voice",
  conversation_relay_minute: "conversations",
  voice_transcription_minute: "conversations",
  orchestrator_ingestion_characters: "conversations",
  memory_generation_characters: "conversations",
  memory_recall: "conversations",
  intelligence_operator_characters: "conversations",
  intelligence_custom_operator_input_characters: "conversations",
  intelligence_custom_operator_output_characters: "conversations",
};

/**
 * priced        the version prices it
 * not_measured  the channel didn't measure it, so the receipt is partial
 * no_price      it's above 0 and the version has no price, so the receipt is partial
 * not_used      it's 0 and the version has no price
 */
export type CostLineStatus = "priced" | "not_measured" | "no_price" | "not_used";

export type CostLine = {
  item: PriceItem;
  group: CostGroup;
  quantity: number | null;
  unitQuantity: number | null;
  priceMicroUsd: number | null;
  costMicroUsd: number;
  status: CostLineStatus;
};

export type ReceiptCost = {
  version: string | null;
  totalMicroUsd: number;
  partial: boolean;
  lines: CostLine[];
};

/** Whole minutes, rounded up. */
export const billedMinutes = (seconds: number): number => Math.floor((seconds + 59) / 60);

/**
 * quantity × price ÷ unit, rounded half up, in integers. BigInt keeps the
 * product exact. The SQL twin is cost_round.
 */
export const roundedLineCost = (quantity: number, priceMicroUsd: number, unitQuantity: number): number => {
  const numerator = BigInt(quantity) * BigInt(priceMicroUsd) * 2n + BigInt(unitQuantity);
  return Number(numerator / (2n * BigInt(unitQuantity)));
};

/** The usage figure each price item reads. */
export const quantityOf = (usage: ReceiptUsage, item: ReceiptPriceItem): number | null => {
  switch (item) {
    case "model_input_tokens":
      return usage.inputTokens - (usage.cacheReadInputTokens ?? 0) - (usage.cacheWriteInputTokens ?? 0);
    case "model_cache_read_tokens":
      return usage.cacheReadInputTokens;
    case "model_cache_write_tokens":
      return usage.cacheWriteInputTokens;
    case "model_output_tokens":
      return usage.outputTokens;
    case "sms_outbound_segment":
      return usage.outboundSegments;
    case "sms_inbound_segment":
      return usage.inboundSegments;
    case "voice_inbound_local_minute":
    case "conversation_relay_minute":
      return billedMinutes(usage.voiceSeconds);
    case "orchestrator_ingestion_characters":
      return usage.orchestratorCharacters;
    case "memory_generation_characters":
      return usage.memoryGenerationCharacters;
    case "memory_recall":
      return usage.memoryRecalls;
    case "voice_transcription_minute":
      return usage.transcriptionSeconds;
    case "intelligence_operator_characters":
      return usage.intelligenceOperatorCharacters;
  }
};

const isCount = (value: number | null): boolean => value === null || (Number.isSafeInteger(value) && value >= 0);

/**
 * Prices a receipt's usage. A null version prices nothing. Throws on a
 * negative or fractional figure, and on cache figures larger than the input.
 */
export const computeReceiptCost = (usage: ReceiptUsage, version: PriceListVersion | null): ReceiptCost => {
  const figures = [
    usage.inputTokens,
    usage.cacheReadInputTokens,
    usage.cacheWriteInputTokens,
    usage.outputTokens,
    usage.outboundSegments,
    usage.inboundSegments,
    usage.voiceSeconds,
    usage.orchestratorCharacters,
    usage.memoryGenerationCharacters,
    usage.memoryRecalls,
    usage.transcriptionSeconds,
    usage.intelligenceOperatorCharacters,
  ];
  if (!figures.every(isCount)) throw new Error("usage figures must be whole numbers of 0 or more");
  if ((usage.cacheReadInputTokens ?? 0) + (usage.cacheWriteInputTokens ?? 0) > usage.inputTokens) {
    throw new Error("cached input tokens cannot be more than the input tokens");
  }

  const lines = RECEIPT_PRICE_ITEMS.map((item): CostLine => {
    const quantity = quantityOf(usage, item);
    const price = version ? findPriceLine(version, item, usage.modelName) : null;
    const priced = { unitQuantity: price?.unitQuantity ?? null, priceMicroUsd: price?.priceMicroUsd ?? null };
    const base = { item, group: COST_GROUP_OF[item], quantity, ...priced };
    if (quantity === null) return { ...base, costMicroUsd: 0, status: "not_measured" };
    if (!price) return { ...base, costMicroUsd: 0, status: quantity === 0 ? "not_used" : "no_price" };
    return { ...base, costMicroUsd: roundedLineCost(quantity, price.priceMicroUsd, price.unitQuantity), status: "priced" };
  });
  return {
    version: version?.version ?? null,
    totalMicroUsd: lines.reduce((total, line) => total + line.costMicroUsd, 0),
    partial: lines.some((line) => line.status === "not_measured" || line.status === "no_price"),
    lines,
  };
};

/** The JSON receipt_cost returns and receipts.cost_breakdown stores. */
export type CostBreakdownJson = {
  version: string | null;
  total_micro_usd: number;
  partial: boolean;
  lines: {
    item: PriceItem;
    group: CostGroup;
    quantity: number | null;
    unit_quantity: number | null;
    price_micro_usd: number | null;
    cost_micro_usd: number;
    status: CostLineStatus;
  }[];
};

export const toCostBreakdownJson = (cost: ReceiptCost): CostBreakdownJson => ({
  version: cost.version,
  total_micro_usd: cost.totalMicroUsd,
  partial: cost.partial,
  lines: cost.lines.map((line) => ({
    item: line.item,
    group: line.group,
    quantity: line.quantity,
    unit_quantity: line.unitQuantity,
    price_micro_usd: line.priceMicroUsd,
    cost_micro_usd: line.costMicroUsd,
    status: line.status,
  })),
});

/** The total for one group, such as "messaging". */
export const groupTotal = (cost: ReceiptCost, group: CostGroup): number =>
  cost.lines.filter((line) => line.group === group).reduce((total, line) => total + line.costMicroUsd, 0);

/** Micro-dollars as US dollars with 6 decimal places, for display. */
export const formatMicroUsd = (microUsd: number): string => {
  const whole = Math.floor(microUsd / 1_000_000);
  const fraction = String(microUsd % 1_000_000).padStart(6, "0");
  return `$${whole.toLocaleString("en-US")}.${fraction}`;
};

/** A ratio of two integers, rounded half up, or null when the denominator is 0. */
export const roundedRatio = (numerator: number, denominator: number): number | null =>
  denominator === 0 ? null : roundedLineCost(numerator, 1, denominator);
