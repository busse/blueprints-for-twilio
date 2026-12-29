// Cost per outcome, totaled from receipts. The report reads receipts and
// writes nothing. By default it uses each receipt's estimate as recorded.
// Given a price list version, it re-estimates every receipt's stored usage
// under that version, which answers "what would these conversations cost at
// today's prices" without rewriting a single receipt.
//
// A success is an outcome that src/outcomes.ts counts as one. For the piano
// tuner, it's a saved appointment. Two figures for cost per success, each
// rounded half up to a micro-dollar:
// - from the successful conversations: their cost over the distinct
//   appointments they saved
// - fully loaded: the cost of every conversation in the period over the same
//   count, so the conversations that didn't succeed are paid for too

import { estimateCost, roundedRatio } from "./costs";
import { OUTCOMES, isSuccess, type Outcome } from "./outcomes";
import type { PriceListVersion } from "./prices";
import type { StoredReceipt } from "./receipts";

export type OutcomeTotal = { conversations: number; totalMicroUsd: number };

export type CostReport = {
  /** "as recorded", or the version every receipt was re-estimated under. */
  basis: string;
  conversations: number;
  totalMicroUsd: number;
  /** Receipts with a figure that wasn't measured or wasn't priced. A total that includes one is incomplete, and can be too low, or too high when a cache figure is missing. */
  partialConversations: number;
  byOutcome: Record<Outcome, OutcomeTotal>;
  /** Distinct appointments with a successful conversation, so two about one appointment count once. */
  successes: number;
  costOfSuccessfulConversationsMicroUsd: number;
  costPerSuccessMicroUsd: number | null;
  fullyLoadedCostPerSuccessMicroUsd: number | null;
  /** The versions behind the figures. */
  versions: string[];
};

export const costReport = (receipts: readonly StoredReceipt[], reprice?: PriceListVersion): CostReport => {
  const priced = receipts.map((receipt) => {
    const estimate = reprice ? estimateCost(receipt.usage, reprice) : receipt.recorded;
    return { receipt, totalMicroUsd: estimate.totalMicroUsd, partial: estimate.partial, version: estimate.version };
  });
  const successful = priced.filter(({ receipt }) => isSuccess(receipt.outcome));
  const successes = new Set(successful.map(({ receipt }) => receipt.appointmentId)).size;
  const sum = (entries: typeof priced) => entries.reduce((total, entry) => total + entry.totalMicroUsd, 0);
  const totalMicroUsd = sum(priced);
  const costOfSuccessfulConversationsMicroUsd = sum(successful);
  return {
    basis: reprice ? reprice.version : "as recorded",
    conversations: priced.length,
    totalMicroUsd,
    partialConversations: priced.filter((entry) => entry.partial).length,
    byOutcome: Object.fromEntries(
      OUTCOMES.map((outcome) => {
        const matching = priced.filter(({ receipt }) => receipt.outcome === outcome);
        return [outcome, { conversations: matching.length, totalMicroUsd: sum(matching) }];
      }),
    ) as Record<Outcome, OutcomeTotal>,
    successes,
    costOfSuccessfulConversationsMicroUsd,
    costPerSuccessMicroUsd: roundedRatio(costOfSuccessfulConversationsMicroUsd, successes),
    fullyLoadedCostPerSuccessMicroUsd: roundedRatio(totalMicroUsd, successes),
    versions: [...new Set(priced.map((entry) => entry.version))].sort(),
  };
};
