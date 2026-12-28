// What a conversation cost, from its usage and a price list version.
//
// 1. Each usage figure becomes one line, in the order of PRICE_ITEMS.
// 2. Input tokens include the prompt cache's reads and writes, as the meter
//    records them. The input line prices what's left after the cache lines
//    take theirs. A cache figure that wasn't measured (null) stays in the
//    input line, at the input price.
// 3. A line's cost is quantity times price divided by the price's unit
//    quantity, in micro-dollars, rounded half up to a whole micro-dollar, in
//    integer arithmetic. The total is the sum of the rounded lines.
// 4. A figure that wasn't measured (null) costs 0 and makes the receipt
//    partial. So does a figure above 0 that the version has no price for.
//    A figure of 0 with no price costs 0 and leaves the receipt complete.
//    A missing figure is never read as 0: the type has no undefined, and
//    checkUsage refuses one.

import { findPriceLine, PRICE_ITEMS, type PriceItem, type PriceListVersion } from "./prices";

/** What a conversation used. Null means the meter didn't measure it. */
export type ConversationUsage = {
  modelName: string;
  /** Every input token, the prompt cache's reads and writes included. */
  inputTokens: number;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  outputTokens: number;
  outboundSegments: number;
  inboundSegments: number | null;
  /** Characters Twilio Conversation Orchestrator ingested, inbound and outbound. */
  orchestratorCharacters: number | null;
  memoryRecalls: number | null;
};

/**
 * priced        the version prices it
 * not_measured  the meter didn't measure it, so the receipt is partial
 * no_price      it's above 0 and the version has no price, so the receipt is partial
 * not_used      it's 0 and the version has no price
 */
export type LineStatus = "priced" | "not_measured" | "no_price" | "not_used";

export type CostLine = { item: PriceItem; quantity: number | null; priceMicroUsd: number | null; unitQuantity: number | null; costMicroUsd: number; status: LineStatus };

export type Estimate = { version: string; totalMicroUsd: number; partial: boolean; lines: CostLine[] };

const FIGURES = ["inputTokens", "cacheReadTokens", "cacheWriteTokens", "outputTokens", "outboundSegments", "inboundSegments", "orchestratorCharacters", "memoryRecalls"] as const;
const NULLABLE: ReadonlySet<string> = new Set(["cacheReadTokens", "cacheWriteTokens", "inboundSegments", "orchestratorCharacters", "memoryRecalls"]);

/** Throws unless every figure is a whole number of 0 or more, or null where null is allowed. Undefined is never allowed. */
export const checkUsage = (usage: ConversationUsage): void => {
  for (const figure of FIGURES) {
    const value = (usage as Record<string, unknown>)[figure];
    if (value === null && NULLABLE.has(figure)) continue;
    if (!Number.isSafeInteger(value) || (value as number) < 0) throw new Error(`${figure} must be a whole number of 0 or more${NULLABLE.has(figure) ? ", or null when it wasn't measured" : ""}`);
  }
  if ((usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0) > usage.inputTokens) throw new Error("cached input tokens cannot be more than the input tokens");
};

/** quantity × price ÷ unit, rounded half up, in integers. BigInt keeps the product exact. */
export const roundedLineCost = (quantity: number, priceMicroUsd: number, unitQuantity: number): number =>
  Number((BigInt(quantity) * BigInt(priceMicroUsd) * 2n + BigInt(unitQuantity)) / (2n * BigInt(unitQuantity)));

const quantityOf = (usage: ConversationUsage, item: PriceItem): number | null => {
  switch (item) {
    case "model_input_tokens":
      return usage.inputTokens - (usage.cacheReadTokens ?? 0) - (usage.cacheWriteTokens ?? 0);
    case "model_cache_read_tokens":
      return usage.cacheReadTokens;
    case "model_cache_write_tokens":
      return usage.cacheWriteTokens;
    case "model_output_tokens":
      return usage.outputTokens;
    case "sms_outbound_segment":
      return usage.outboundSegments;
    case "sms_inbound_segment":
      return usage.inboundSegments;
    case "orchestrator_ingestion_characters":
      return usage.orchestratorCharacters;
    case "memory_recall":
      return usage.memoryRecalls;
  }
};

/** Prices a conversation's usage under one version. Pure: the same usage and version always give the same estimate. */
export const estimateCost = (usage: ConversationUsage, version: PriceListVersion): Estimate => {
  checkUsage(usage);
  const lines = PRICE_ITEMS.map((item): CostLine => {
    const quantity = quantityOf(usage, item);
    const price = findPriceLine(version, item, usage.modelName);
    const base = { item, quantity, priceMicroUsd: price?.priceMicroUsd ?? null, unitQuantity: price?.unitQuantity ?? null };
    if (quantity === null) return { ...base, costMicroUsd: 0, status: "not_measured" };
    if (!price) return { ...base, costMicroUsd: 0, status: quantity === 0 ? "not_used" : "no_price" };
    return { ...base, costMicroUsd: roundedLineCost(quantity, price.priceMicroUsd, price.unitQuantity), status: "priced" };
  });
  return {
    version: version.version,
    totalMicroUsd: lines.reduce((total, costLine) => total + costLine.costMicroUsd, 0),
    partial: lines.some((costLine) => costLine.status === "not_measured" || costLine.status === "no_price"),
    lines,
  };
};

/** Micro-dollars as US dollars with 6 decimal places. */
export const formatMicroUsd = (microUsd: number): string =>
  `${microUsd < 0 ? "-" : ""}$${Math.floor(Math.abs(microUsd) / 1_000_000).toLocaleString("en-US")}.${String(Math.abs(microUsd) % 1_000_000).padStart(6, "0")}`;

/** A ratio of two integers rounded half up, or null when the denominator is 0. */
export const roundedRatio = (numerator: number, denominator: number): number | null =>
  denominator === 0 ? null : roundedLineCost(numerator, 1, denominator);
