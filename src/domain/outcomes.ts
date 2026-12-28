// Receipt outcomes, saved inspections, and how receipts group into
// conversations. This is the pure TypeScript twin of
// receipt_saves_inspection and cost_report
// (supabase/migrations/20261210120003_audited_functions.sql). The costs
// stack suite computes each firm's report both ways and checks they agree.
//
// A saved inspection is an inspection the assistant kept from being missed.
// A receipt saves one when all of these hold:
//
// 1. The receipt names an appointment, and that appointment is an
//    inspection (never a policy review) that isn't cancelled today.
// 2. The outcome is one of these:
//    confirmed         and the appointment is still confirmed or completed
//    rescheduled       (the assistant moved it within policy)
//    proposal_created  and the latest proposal on the appointment filed no
//                      later than the receipt is a move that was approved
//
// Nothing else saves one: a handoff, a turn with no action (a clarifying
// question on its own), an abandoned call, a proposal that's pending,
// declined, or expired, or a cancellation, even an approved one.
//
// The grouping rule: receipts belong to one conversation when they're in
// the same firm, for the same policyholder (through the receipt's claim), on
// the same channel, and each comes within 24 hours of the one before it.
// The 24 hours match how long the SMS channel carries a conversation's
// state. A conversation saves an inspection when any of its receipts does,
// and its cost is every one of its receipts, the turns that changed nothing
// included. A conversation belongs to the day, in the firm's time zone, of
// its first receipt.

import type { AppointmentKind, AppointmentStatus } from "./appointments";
import { roundedRatio } from "./costs";
import type { ProposalChange, ProposalStatus } from "./proposals";
import { localDateTime } from "./time";

/** The receipt_outcome enum. */
/** The receipt_outcome enum, in its order. */
export const RECEIPT_OUTCOMES = ["confirmed", "rescheduled", "proposal_created", "handed_to_person", "no_action", "abandoned"] as const;

export type ReceiptOutcome = (typeof RECEIPT_OUTCOMES)[number];

/** The gap that starts a new conversation. */
export const CONVERSATION_GAP_HOURS = 24;

export type SavedInspectionInput = {
  outcome: ReceiptOutcome;
  appointment: { kind: AppointmentKind; status: AppointmentStatus } | null;
  /** The latest proposal on the appointment filed no later than the receipt, if any. */
  proposal: { change: ProposalChange; status: ProposalStatus } | null;
};

export const savesInspection = ({ outcome, appointment, proposal }: SavedInspectionInput): boolean => {
  if (!appointment || appointment.kind !== "inspection" || appointment.status === "cancelled") return false;
  switch (outcome) {
    case "confirmed":
      return appointment.status === "confirmed" || appointment.status === "completed";
    case "rescheduled":
      return true;
    case "proposal_created":
      return proposal !== null && proposal.change === "move" && proposal.status === "approved";
    case "handed_to_person":
    case "no_action":
    case "abandoned":
      return false;
  }
};

/** What the grouping reads from a receipt. */
export type GroupableReceipt = {
  id: string;
  firmId: string;
  policyholderId: string;
  channel: "sms" | "voice";
  /** ISO time. */
  createdAt: string;
};

const byTimeThenId = (left: GroupableReceipt, right: GroupableReceipt): number => {
  const difference = Date.parse(left.createdAt) - Date.parse(right.createdAt);
  if (difference !== 0) return difference;
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
};

/** Groups receipts into conversations, each oldest first, in no particular order between conversations. */
export const groupConversations = <Receipt extends GroupableReceipt>(receipts: readonly Receipt[]): Receipt[][] => {
  const streams = new Map<string, Receipt[]>();
  for (const receipt of receipts) {
    const key = `${receipt.firmId}/${receipt.policyholderId}/${receipt.channel}`;
    streams.set(key, [...(streams.get(key) ?? []), receipt]);
  }
  const gapMs = CONVERSATION_GAP_HOURS * 3_600_000;
  const conversations: Receipt[][] = [];
  for (const stream of streams.values()) {
    let current: Receipt[] = [];
    for (const receipt of [...stream].sort(byTimeThenId)) {
      const previous = current[current.length - 1];
      if (previous && Date.parse(receipt.createdAt) - Date.parse(previous.createdAt) > gapMs) {
        conversations.push(current);
        current = [];
      }
      current.push(receipt);
    }
    if (current.length > 0) conversations.push(current);
  }
  return conversations;
};

/** What the report reads from each receipt. */
export type ReportReceipt = GroupableReceipt & {
  appointmentId: string | null;
  outcome: ReceiptOutcome;
  costMicroUsd: number;
  partial: boolean;
  priceListVersion: string | null;
  savesInspection: boolean;
};

export type OutcomeTotals = { receipts: number; costMicroUsd: number };

export type CostSummary = {
  conversations: number;
  receipts: number;
  totalCostMicroUsd: number;
  partialReceipts: number;
  byOutcome: Record<ReceiptOutcome, OutcomeTotals>;
  savingConversations: number;
  savingCostMicroUsd: number;
  savingPartialReceipts: number;
  savedInspections: number;
  costPerConversationMicroUsd: number | null;
  /** The cost of the conversations that saved an inspection, divided by the inspections saved. */
  costPerSavedInspectionMicroUsd: number | null;
  /** Fully loaded: the cost of every conversation in the period, divided by the inspections saved. */
  fullyLoadedCostPerSavedInspectionMicroUsd: number | null;
  /** Versions that priced the receipts, sorted. */
  priceListVersions: string[];
};

/** `YYYY-MM-DD` in the time zone. */
export const localDay = (iso: string, timeZone: string): string => {
  const local = localDateTime(new Date(iso), timeZone);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${local.year}-${pad(local.month)}-${pad(local.day)}`;
};

/**
 * Totals for the conversations that started between `from` and `to`
 * (inclusive dates in the firm's time zone). Pass every receipt the firm
 * has, so a conversation that started before `from` isn't split.
 */
export const summarizeCosts = (
  receipts: readonly ReportReceipt[],
  range: { from: string; to: string; timeZone: string },
): CostSummary => {
  const conversations = groupConversations(receipts).filter((conversation) => {
    const started = localDay(conversation[0]!.createdAt, range.timeZone);
    return started >= range.from && started <= range.to;
  });
  const included = conversations.flat();
  const saving = conversations.filter((conversation) => conversation.some((receipt) => receipt.savesInspection));
  const sum = (items: readonly ReportReceipt[]) => items.reduce((total, receipt) => total + receipt.costMicroUsd, 0);
  const byOutcome = Object.fromEntries(
    RECEIPT_OUTCOMES.map((outcome) => {
      const matching = included.filter((receipt) => receipt.outcome === outcome);
      return [outcome, { receipts: matching.length, costMicroUsd: sum(matching) }];
    }),
  ) as Record<ReceiptOutcome, OutcomeTotals>;
  const savedInspections = new Set(
    included.filter((receipt) => receipt.savesInspection && receipt.appointmentId).map((receipt) => receipt.appointmentId),
  ).size;
  const totalCostMicroUsd = sum(included);
  const savingCostMicroUsd = sum(saving.flat());
  return {
    conversations: conversations.length,
    receipts: included.length,
    totalCostMicroUsd,
    partialReceipts: included.filter((receipt) => receipt.partial).length,
    byOutcome,
    savingConversations: saving.length,
    savingCostMicroUsd,
    savingPartialReceipts: saving.flat().filter((receipt) => receipt.partial).length,
    savedInspections,
    costPerConversationMicroUsd: roundedRatio(totalCostMicroUsd, conversations.length),
    costPerSavedInspectionMicroUsd: roundedRatio(savingCostMicroUsd, savedInspections),
    fullyLoadedCostPerSavedInspectionMicroUsd: roundedRatio(totalCostMicroUsd, savedInspections),
    priceListVersions: [...new Set(included.flatMap((receipt) => (receipt.priceListVersion ? [receipt.priceListVersion] : [])))].sort(),
  };
};
