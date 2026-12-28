// The read model for the cost report. The report is computed by cost_report
// in the database, on the signed-in user's client, so row-level security
// scopes every receipt it reads to the user's own firm, and the function
// itself refuses anyone but the firm's admins and supervisors.

import type { SupabaseClient } from "@supabase/supabase-js";

import type { FirmProfile } from "../env";
import { roundedRatio } from "../domain/costs";
import { RECEIPT_OUTCOMES, localDay, type OutcomeTotals, type ReceiptOutcome } from "../domain/outcomes";

export type PriceListVersionUsed = {
  version: string;
  effectiveFrom: string;
  readOnFirst: string;
  readOnLast: string;
};

export type CostReport = {
  from: string;
  to: string;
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
  /** Fully loaded: the cost of every conversation in the range, divided by the inspections saved. */
  fullyLoadedCostPerSavedInspectionMicroUsd: number | null;
  priceListVersions: PriceListVersionUsed[];
  /**
   * Conversation Intelligence operators measured after conversations
   * ended, from intelligence_operator_cost. loadCostReport adds it. It's
   * absent from a report built by toCostReport alone.
   */
  afterEnd?: AfterEndCost;
};

/**
 * What the receipts can't know when they're written: the characters
 * Conversation Intelligence operators read and wrote, which Twilio reports
 * in the webhook that delivers each result, a few seconds after the
 * conversation ends. Chosen by the day each result arrived, in the firm's
 * time zone.
 */
export type AfterEndCost = {
  /** Results received in the range. */
  events: number;
  /** Results whose characters were read from the payload. */
  measuredEvents: number;
  /** Results with no readable characters, such as seeded ones. They cost 0 here. */
  unmeasuredEvents: number;
  measuredConversations: number;
  characters: number;
  costMicroUsd: number;
  /** The receipts' estimate plus this cost. */
  totalWithAfterEndMicroUsd: number;
  /** The same, divided by the conversations, or null when there are none. */
  costPerConversationWithAfterEndMicroUsd: number | null;
};

type AfterEndJson = {
  events: number;
  measured_events: number;
  unmeasured_events: number;
  measured_conversations: number;
  characters: number;
  cost_micro_usd: number;
};

/** Joins intelligence_operator_cost's JSON to the receipts' report. */
export const toAfterEndCost = (report: Pick<CostReport, "totalCostMicroUsd" | "conversations">, json: AfterEndJson): AfterEndCost => {
  const totalWithAfterEndMicroUsd = report.totalCostMicroUsd + json.cost_micro_usd;
  return {
    events: json.events,
    measuredEvents: json.measured_events,
    unmeasuredEvents: json.unmeasured_events,
    measuredConversations: json.measured_conversations,
    characters: json.characters,
    costMicroUsd: json.cost_micro_usd,
    totalWithAfterEndMicroUsd,
    costPerConversationWithAfterEndMicroUsd: roundedRatio(totalWithAfterEndMicroUsd, report.conversations),
  };
};

export type ReportRange = { from: string; to: string };

/** The longest range the report covers, matching cost_report's limit. */
export const MAX_RANGE_DAYS = 367;

/** The default range: the 30 days ending today, in the firm's time zone. */
export const DEFAULT_RANGE_DAYS = 30;

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

const isCalendarDate = (value: string): boolean => {
  if (!DATE_PATTERN.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
};

const shiftDays = (day: string, days: number): string =>
  new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

const daysBetween = (from: string, to: string): number => (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000;

/**
 * Reads the range from the query string. Missing values fall back to the
 * default range. Errors use no contractions.
 */
export const readReportRange = (
  query: { from?: string | undefined; to?: string | undefined },
  now: Date,
  timeZone: string,
): { ok: true; range: ReportRange } | { ok: false; error: string; range: ReportRange } => {
  const today = localDay(now.toISOString(), timeZone);
  const to = query.to?.trim() || today;
  const from = query.from?.trim() || shiftDays(to, -(DEFAULT_RANGE_DAYS - 1));
  const fallback = { from: shiftDays(today, -(DEFAULT_RANGE_DAYS - 1)), to: today };
  if (!isCalendarDate(from) || !isCalendarDate(to)) {
    return { ok: false, error: "Enter both dates as YYYY-MM-DD. The report below shows the last 30 days.", range: fallback };
  }
  if (daysBetween(from, to) < 0) {
    return { ok: false, error: "The start date is after the end date. Choose a start date on or before the end date.", range: fallback };
  }
  if (daysBetween(from, to) + 1 > MAX_RANGE_DAYS) {
    return { ok: false, error: `The range covers more than ${MAX_RANGE_DAYS} days. Choose a shorter range.`, range: fallback };
  }
  return { ok: true, range: { from, to } };
};

type ReportJson = {
  from: string;
  to: string;
  conversations: number;
  receipts: number;
  total_cost_micro_usd: number;
  partial_receipts: number;
  by_outcome: Record<string, { receipts: number; cost_micro_usd: number }>;
  saving_conversations: number;
  saving_cost_micro_usd: number;
  saving_partial_receipts: number;
  saved_inspections: number;
  cost_per_conversation_micro_usd: number | null;
  cost_per_saved_inspection_micro_usd: number | null;
  fully_loaded_cost_per_saved_inspection_micro_usd: number | null;
  price_list_versions: { version: string; effective_from: string; read_on_first: string; read_on_last: string }[];
};

/** Turns cost_report's JSON into the page's shape. */
export const toCostReport = (json: ReportJson): CostReport => ({
  from: json.from,
  to: json.to,
  conversations: json.conversations,
  receipts: json.receipts,
  totalCostMicroUsd: json.total_cost_micro_usd,
  partialReceipts: json.partial_receipts,
  byOutcome: Object.fromEntries(
    RECEIPT_OUTCOMES.map((outcome) => [
      outcome,
      { receipts: json.by_outcome[outcome]?.receipts ?? 0, costMicroUsd: json.by_outcome[outcome]?.cost_micro_usd ?? 0 },
    ]),
  ) as Record<ReceiptOutcome, OutcomeTotals>,
  savingConversations: json.saving_conversations,
  savingCostMicroUsd: json.saving_cost_micro_usd,
  savingPartialReceipts: json.saving_partial_receipts,
  savedInspections: json.saved_inspections,
  costPerConversationMicroUsd: json.cost_per_conversation_micro_usd,
  costPerSavedInspectionMicroUsd: json.cost_per_saved_inspection_micro_usd,
  fullyLoadedCostPerSavedInspectionMicroUsd: json.fully_loaded_cost_per_saved_inspection_micro_usd,
  priceListVersions: json.price_list_versions.map((version) => ({
    version: version.version,
    effectiveFrom: version.effective_from,
    readOnFirst: version.read_on_first,
    readOnLast: version.read_on_last,
  })),
});

/** The report for the signed-in user's firm, or "forbidden" when the database refuses the caller. */
export const loadCostReport = async (
  database: SupabaseClient,
  profile: FirmProfile,
  range: ReportRange,
): Promise<CostReport | "forbidden"> => {
  const { data, error } = await database.rpc("cost_report", {
    p_firm_id: profile.firm.id,
    p_from: range.from,
    p_to: range.to,
  });
  if (error?.code === "42501") return "forbidden";
  if (error) throw new Error(`read cost report: ${error.message}`);
  const report = toCostReport(data as ReportJson);
  const afterEnd = await database.rpc("intelligence_operator_cost", {
    p_firm_id: profile.firm.id,
    p_from: range.from,
    p_to: range.to,
  });
  if (afterEnd.error?.code === "42501") return "forbidden";
  if (afterEnd.error) throw new Error(`read operator cost: ${afterEnd.error.message}`);
  return { ...report, afterEnd: toAfterEndCost(report, afterEnd.data as AfterEndJson) };
};
