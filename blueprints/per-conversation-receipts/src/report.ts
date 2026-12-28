// Cost per outcome, totaled from receipts. The report reads receipts and
// writes nothing. By default it uses each receipt's estimate as recorded.
// Given a price list version, it re-estimates every receipt's stored usage
// under that version, which answers "what would these conversations cost at
// today's prices" without rewriting a single receipt.
//
// Two figures for cost per saved appointment, each rounded half up to a
// micro-dollar:
// - from the conversations that saved one: their cost over the distinct
//   appointments they saved
// - fully loaded: the cost of every conversation in the period over the same
//   count, so the conversations that saved nothing are paid for too

import { estimateCost, roundedRatio } from "./costs";
import { OUTCOMES, savesAppointment, type Outcome } from "./meter";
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
  savedAppointments: number;
  costOfSavingConversationsMicroUsd: number;
  costPerSavedAppointmentMicroUsd: number | null;
  fullyLoadedCostPerSavedAppointmentMicroUsd: number | null;
  /** The versions behind the figures. */
  versions: string[];
};

export const costReport = (receipts: readonly StoredReceipt[], reprice?: PriceListVersion): CostReport => {
  const priced = receipts.map((receipt) => {
    const estimate = reprice ? estimateCost(receipt.usage, reprice) : receipt.recorded;
    return { receipt, totalMicroUsd: estimate.totalMicroUsd, partial: estimate.partial, version: estimate.version };
  });
  const saving = priced.filter(({ receipt }) => savesAppointment(receipt.outcome));
  const savedAppointments = new Set(saving.map(({ receipt }) => receipt.appointmentId)).size;
  const sum = (entries: typeof priced) => entries.reduce((total, entry) => total + entry.totalMicroUsd, 0);
  const totalMicroUsd = sum(priced);
  const costOfSavingConversationsMicroUsd = sum(saving);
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
    savedAppointments,
    costOfSavingConversationsMicroUsd,
    costPerSavedAppointmentMicroUsd: roundedRatio(costOfSavingConversationsMicroUsd, savedAppointments),
    fullyLoadedCostPerSavedAppointmentMicroUsd: roundedRatio(totalMicroUsd, savedAppointments),
    versions: [...new Set(priced.map((entry) => entry.version))].sort(),
  };
};
