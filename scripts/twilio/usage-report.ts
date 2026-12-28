// Compares what Twilio billed with what the app's receipts say, for a
// period of whole days. A local operator tool: it reads the account's
// usage records with the API key from .env, and every firm's receipts from
// the local database with the service role, and prints both side by side.
// It changes nothing in either place, and it never prints a secret.
//
//   npm run usage:report -- --from 2026-12-10 --to 2026-12-10
//   npm run usage:report -- --from 2026-12-01 --to 2026-12-10 --dry-run
//   make usage-report FROM=2026-12-10 TO=2026-12-10
//   npm run usage:report -- --from 2026-12-10 --to 2026-12-11 --store
//
// Twilio's usage records nest. Some categories are parents of others
// (conversation-intelligence holds twilio-authored-language-operators-
// input-output, and totalprice holds everything), so adding up every row
// counts the same spend twice or more. The report adds up leaf categories
// only: a record counts unless another record in the same answer is one of
// its children. Twilio's own totalprice is printed next to that sum as a
// check. Twilio's page says the categories' prices may not add up to
// totalprice, because some costs fall outside any category, so a gap is
// reported, never hidden. A category the report doesn't know is counted as
// a leaf and listed, so a reader can check it.
//
// Receipts are chosen by their UTC day. Usage records are dated by Twilio,
// so a receipt near midnight can land on the other side of the comparison.
// Only receipts a channel recorded count. The seed writes synthetic
// receipts through receipt_write with no recorder, and comparing them with
// a real bill would hide the gap the report is for.
//
// Conversation Intelligence operators run after a conversation ends, so no
// receipt holds their characters. The webhook that delivers each result
// carries them, and intelligence_events keeps them, split into
// Twilio-authored characters and custom input and output characters. The
// report reads them for the same UTC days and prices each part at the list
// price in effect on the day each result arrived.
//
// With --store, the report also reads the usage records one UTC day at a
// time and writes each day's figures by product into usage_reconciliations
// with the service role, replacing that day's rows. That table is the
// reconciliation of record: what Twilio billed, what the receipts
// estimated, what was measured after conversations ended, and the
// difference.

import { createClient } from "@supabase/supabase-js";

import { formatMicroUsd } from "../../src/domain/costs";
import { operatorEventCostOf, partsOfRow } from "../../src/domain/operator-characters";
import { priceListVersionAt, type PriceItem } from "../../src/domain/prices";
import {
  type RunDependencies,
  defaultDependencies,
  environmentPathFrom,
  fallbackSettingsFor,
  isInvokedDirectly,
  loadEnvironment,
  parseArguments,
  reportProblems,
} from "./cli";
import { checkAccountValues, secretValues } from "./configuration";
import { ALLOW_AUTH_TOKEN_FALLBACK_FLAG, apiKeyContext, hasApiKey } from "./credentials";
import { valueOf } from "./env-file";
import { ACCOUNT_SID_KEY } from "./firms";
import { createOutput, type Output } from "./output";
import { USAGE_RECORDS_PAGE_SIZE, listUsageRecords, usageRecordsUrl } from "./twilio-api";

// ------------------------------------------------------------ categories

/**
 * Each known child category and its parent. totalprice is the parent of
 * everything and is handled on its own. Twilio's usage record page
 * (https://www.twilio.com/docs/usage/api/usage-record, read December 10,
 * 2026) lists the category names but doesn't describe how they nest, so
 * these pairs are assumed from the names and from a real account's records
 * on December 10, 2026, where each parent's price equaled its child's.
 */
export const PARENT_CATEGORY: Readonly<Record<string, string>> = {
  "twilio-authored-language-operators-input-output": "conversation-intelligence",
  "voice-intelligence-transcription": "voice-intelligence",
  "calls-inbound": "calls",
  "calls-outbound": "calls",
  "calls-inbound-local": "calls-inbound",
  "calls-inbound-mobile": "calls-inbound",
  "calls-inbound-tollfree": "calls-inbound",
  "conversation-ingestion": "conversation-orchestrator",
  "sms-inbound": "sms",
  "sms-outbound": "sms",
  "sms-inbound-longcode": "sms-inbound",
  "sms-inbound-shortcode": "sms-inbound",
  "sms-outbound-longcode": "sms-outbound",
  "sms-outbound-shortcode": "sms-outbound",
  "phonenumbers-local": "phonenumbers",
  "phonenumbers-mobile": "phonenumbers",
  "phonenumbers-tollfree": "phonenumbers",
};

/** The category that holds every other one. It is a check, never a product. */
export const TOTAL_CATEGORY = "totalprice";

/** The products the report groups spend into. */
export const PRODUCTS = [
  "intelligence_operators",
  "transcription",
  "conversation_relay",
  "voice_calls",
  "orchestrator",
  "memory",
  "sms",
  "phone_numbers",
  "other",
] as const;

export type Product = (typeof PRODUCTS)[number];

export const PRODUCT_LABEL: Readonly<Record<Product, string>> = {
  intelligence_operators: "Conversation Intelligence language operators",
  transcription: "Real-time transcription of calls",
  conversation_relay: "Conversation Relay",
  voice_calls: "Voice calls",
  orchestrator: "Conversation Orchestrator ingestion",
  memory: "Conversation Memory",
  sms: "SMS",
  phone_numbers: "Phone numbers",
  other: "Other categories",
};

/** The top category of a known family, or the category itself. */
export const rootCategoryOf = (category: string): string => {
  let current = category;
  for (let depth = 0; depth < 10; depth += 1) {
    const parent = PARENT_CATEGORY[current];
    if (parent === undefined) return current;
    current = parent;
  }
  return current;
};

/** The product a category belongs to. */
export const productOfCategory = (category: string): Product => {
  const root = rootCategoryOf(category);
  if (root === "conversation-intelligence") return "intelligence_operators";
  if (root === "voice-intelligence") return "transcription";
  if (root === "conversation-relay") return "conversation_relay";
  if (root === "calls") return "voice_calls";
  if (root === "conversation-orchestrator") return "orchestrator";
  if (root.startsWith("conversation-memory") || root.startsWith("memory")) return "memory";
  if (root === "sms") return "sms";
  if (root === "phonenumbers") return "phone_numbers";
  return "other";
};

/** The price list items that price each product, or none when the price list has no line for it. */
export const PRICE_ITEMS_OF_PRODUCT: Readonly<Record<Product, readonly PriceItem[]>> = {
  intelligence_operators: ["intelligence_operator_characters"],
  transcription: ["voice_transcription_minute"],
  conversation_relay: ["conversation_relay_minute"],
  voice_calls: ["voice_inbound_local_minute"],
  orchestrator: ["orchestrator_ingestion_characters"],
  memory: ["memory_generation_characters", "memory_recall"],
  sms: ["sms_outbound_segment", "sms_inbound_segment"],
  phone_numbers: [],
  other: [],
};

/** The model's price items. The model provider bills them, so they're never in Twilio's usage records. */
export const MODEL_ITEMS: readonly PriceItem[] = ["model_input_tokens", "model_cache_read_tokens", "model_cache_write_tokens", "model_output_tokens"];

// ------------------------------------------------------------ usage records

export type UsageRecord = {
  category: string;
  usage: string;
  usageUnit: string;
  count: string;
  countUnit: string;
  /** The price in micro-dollars, or null when the record carries none. */
  priceMicroUsd: number | null;
};

/** A decimal dollar amount, such as "2.36" or "-0.0050", in whole micro-dollars, rounded half away from zero. */
export const dollarsToMicroUsd = (value: unknown): number | null => {
  const text = typeof value === "number" ? String(value) : typeof value === "string" ? value.trim() : "";
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(text);
  if (!match) return null;
  const [, sign = "", whole = "0", fraction = ""] = match;
  const padded = fraction.padEnd(7, "0");
  const micro = Number(whole) * 1_000_000 + Number(padded.slice(0, 6)) + (Number(padded[6]) >= 5 ? 1 : 0);
  return sign === "-" ? -micro : micro;
};

const textOf = (value: unknown): string => (typeof value === "string" ? value : typeof value === "number" ? String(value) : "");

/** Reads Twilio's records. A record without a category is dropped. */
export const readUsageRecords = (records: readonly Record<string, unknown>[]): UsageRecord[] =>
  records.flatMap((record) => {
    const category = textOf(record.category);
    if (category.length === 0) return [];
    return [
      {
        category,
        usage: textOf(record.usage),
        usageUnit: textOf(record.usage_unit),
        count: textOf(record.count),
        countUnit: textOf(record.count_unit),
        priceMicroUsd: dollarsToMicroUsd(record.price),
      },
    ];
  });

/**
 * The records whose spend counts: every record except totalprice and any
 * record that has a child category among the records. A record for the
 * same category twice (two pages, say) counts once, by its first entry.
 */
export const leafRecords = (records: readonly UsageRecord[]): UsageRecord[] => {
  const present = new Set(records.map((record) => record.category));
  const parentsPresent = new Set(
    [...present].flatMap((category) => {
      const ancestors: string[] = [];
      let current = PARENT_CATEGORY[category];
      while (current !== undefined && ancestors.length < 10) {
        ancestors.push(current);
        current = PARENT_CATEGORY[current];
      }
      return ancestors;
    }),
  );
  const seen = new Set<string>();
  return records.filter((record) => {
    if (record.category === TOTAL_CATEGORY || parentsPresent.has(record.category) || seen.has(record.category)) return false;
    seen.add(record.category);
    return true;
  });
};

/** Whether the report knows a category, as a parent, a child, or the total. */
export const isKnownCategory = (category: string): boolean =>
  category === TOTAL_CATEGORY ||
  category === "conversation-relay" ||
  category in PARENT_CATEGORY ||
  Object.values(PARENT_CATEGORY).includes(category);

export type ProductSpend = { product: Product; microUsd: number; records: UsageRecord[] };

export type UsageSummary = {
  byProduct: ProductSpend[];
  leafTotalMicroUsd: number;
  /** What totalprice says, or null when the answer had none. */
  twilioTotalMicroUsd: number | null;
  /** Leaf categories the report doesn't know, counted under "Other categories". */
  unknownCategories: string[];
  /** What adding up every row, totalprice included, would have said. */
  naiveTotalMicroUsd: number;
};

export const summarizeUsage = (records: readonly UsageRecord[]): UsageSummary => {
  const leaves = leafRecords(records);
  const byProduct = PRODUCTS.flatMap((product) => {
    const matching = leaves.filter((record) => productOfCategory(record.category) === product);
    const microUsd = matching.reduce((total, record) => total + (record.priceMicroUsd ?? 0), 0);
    return matching.length === 0 ? [] : [{ product, microUsd, records: matching }];
  });
  const total = records.find((record) => record.category === TOTAL_CATEGORY);
  return {
    byProduct,
    leafTotalMicroUsd: byProduct.reduce((sum, entry) => sum + entry.microUsd, 0),
    twilioTotalMicroUsd: total?.priceMicroUsd ?? null,
    unknownCategories: leaves.map((record) => record.category).filter((category) => !isKnownCategory(category)),
    naiveTotalMicroUsd: records.reduce((sum, record) => sum + (record.priceMicroUsd ?? 0), 0),
  };
};

// ------------------------------------------------------------ receipts

/** One receipt as the report reads it: its total and its cost breakdown. */
export type ReceiptCostRow = {
  estimated_cost_micro_usd: number;
  cost_partial: boolean;
  price_list_version: string | null;
  cost_breakdown: unknown;
  /** Who recorded it. Null for a receipt the seed wrote, which the report leaves out. */
  recorded_by?: string | null;
};

type BreakdownLine = { item: string; cost_micro_usd: number; status: string };

const linesOf = (breakdown: unknown): BreakdownLine[] => {
  const lines = typeof breakdown === "object" && breakdown !== null && "lines" in breakdown ? (breakdown as { lines: unknown }).lines : [];
  return Array.isArray(lines)
    ? lines.flatMap((line: unknown) =>
        typeof line === "object" &&
        line !== null &&
        typeof (line as BreakdownLine).item === "string" &&
        typeof (line as BreakdownLine).cost_micro_usd === "number" &&
        typeof (line as BreakdownLine).status === "string"
          ? [line as BreakdownLine]
          : [],
      )
    : [];
};

/** How the receipts treat a product: priced on some receipt, listed but never measured, or not in the price list. */
export type Coverage = "priced" | "not_measured" | "no_price_line";

export type ReceiptSummary = {
  receipts: number;
  /** Seeded receipts in the period, left out of every figure here. */
  seededReceiptsLeftOut: number;
  partialReceipts: number;
  totalMicroUsd: number;
  modelMicroUsd: number;
  /** The receipts' cost of Twilio products only, which the usage records can be compared with. */
  twilioMicroUsd: number;
  byProduct: Record<Product, { microUsd: number; coverage: Coverage }>;
  versions: string[];
};

export const summarizeReceipts = (allRows: readonly ReceiptCostRow[]): ReceiptSummary => {
  const rows = allRows.filter((row) => row.recorded_by !== null);
  const lines = rows.flatMap((row) => linesOf(row.cost_breakdown));
  const costOf = (items: readonly PriceItem[]) => lines.filter((line) => items.includes(line.item as PriceItem)).reduce((total, line) => total + line.cost_micro_usd, 0);
  const coverageOf = (items: readonly PriceItem[]): Coverage => {
    if (items.length === 0) return "no_price_line";
    const matching = lines.filter((line) => items.includes(line.item as PriceItem));
    if (matching.some((line) => line.status === "priced")) return "priced";
    return matching.length > 0 && matching.every((line) => line.status === "not_measured") ? "not_measured" : "no_price_line";
  };
  const byProduct = Object.fromEntries(
    PRODUCTS.map((product) => [product, { microUsd: costOf(PRICE_ITEMS_OF_PRODUCT[product]), coverage: coverageOf(PRICE_ITEMS_OF_PRODUCT[product]) }]),
  ) as Record<Product, { microUsd: number; coverage: Coverage }>;
  const totalMicroUsd = rows.reduce((total, row) => total + row.estimated_cost_micro_usd, 0);
  const modelMicroUsd = costOf(MODEL_ITEMS);
  return {
    receipts: rows.length,
    seededReceiptsLeftOut: allRows.length - rows.length,
    partialReceipts: rows.filter((row) => row.cost_partial).length,
    totalMicroUsd,
    modelMicroUsd,
    twilioMicroUsd: totalMicroUsd - modelMicroUsd,
    byProduct,
    versions: [...new Set(rows.flatMap((row) => (row.price_list_version ? [row.price_list_version] : [])))].sort(),
  };
};

// ------------------------------------------------------------ measured after the end

/** One Conversation Intelligence result as the report reads it. */
export type OperatorResultRow = {
  received_at: string;
  /** Null when the payload carried no readable counts, as on a seeded result. */
  operator_characters: number | null;
  /** Input plus output of Twilio-authored operators. Null exactly when operator_characters is. */
  twilio_authored_characters: number | null;
  /** Input of custom operators, which include any operator Twilio doesn't publish as its own. */
  custom_input_characters: number | null;
  /** Output of custom operators. */
  custom_output_characters: number | null;
};

export type AfterEndSummary = {
  results: number;
  measuredResults: number;
  /** Measured results with characters the price list in effect that day has no price for. */
  unpricedResults: number;
  characters: number;
  costMicroUsd: number;
};

/**
 * Prices the measured results, each at the operator prices in effect on the
 * UTC day it arrived: Twilio-authored characters at their one rate, and
 * custom input and output characters at theirs
 * (operatorEventCostOf in src/domain/operator-characters.ts). Characters
 * with no price line in that version cost 0, and the result counts as
 * unpriced.
 */
export const summarizeAfterEnd = (rows: readonly OperatorResultRow[]): AfterEndSummary =>
  rows.reduce<AfterEndSummary>(
    (summary, row) => {
      const parts = partsOfRow({ ...row, conversation_id: "", operator_kind: null, operator_kind_basis: null });
      if (parts === null) return { ...summary, results: summary.results + 1 };
      const cost = operatorEventCostOf(parts, priceListVersionAt(new Date(row.received_at)));
      return {
        results: summary.results + 1,
        measuredResults: summary.measuredResults + 1,
        unpricedResults: summary.unpricedResults + (cost.unpriced ? 1 : 0),
        characters: summary.characters + (row.operator_characters ?? 0),
        costMicroUsd: summary.costMicroUsd + cost.costMicroUsd,
      };
    },
    { results: 0, measuredResults: 0, unpricedResults: 0, characters: 0, costMicroUsd: 0 },
  );

// ------------------------------------------------------------ reconciliation rows

/** One usage_reconciliations row. */
export type ReconciliationRow = {
  usage_day: string;
  product: Product;
  billed_micro_usd: number;
  receipts_micro_usd: number;
  after_end_micro_usd: number;
  usage_quantity: string;
};

const quantityText = (records: readonly UsageRecord[]): string =>
  records
    .map((record) => `${record.category}: ${[record.usage, record.usageUnit].filter(Boolean).join(" ")}`)
    .join("; ")
    .slice(0, 200);

/**
 * A day's rows: one for each product with spend in the usage records or a
 * cost on the receipts. The operators measured after the end belong to
 * intelligence_operators.
 */
export const reconciliationRows = (
  day: string,
  usage: UsageSummary,
  receipts: ReceiptSummary,
  afterEnd: AfterEndSummary | null,
): ReconciliationRow[] =>
  PRODUCTS.flatMap((product) => {
    const billed = usage.byProduct.find((entry) => entry.product === product);
    const receiptMicroUsd = receipts.byProduct[product].microUsd;
    const afterEndMicroUsd = product === "intelligence_operators" ? (afterEnd?.costMicroUsd ?? 0) : 0;
    if (!billed && receiptMicroUsd === 0 && afterEndMicroUsd === 0) return [];
    return [
      {
        usage_day: day,
        product,
        billed_micro_usd: billed?.microUsd ?? 0,
        receipts_micro_usd: receiptMicroUsd,
        after_end_micro_usd: afterEndMicroUsd,
        usage_quantity: billed ? quantityText(billed.records) : "",
      },
    ];
  });

// ------------------------------------------------------------ the report

const COVERAGE_NOTE: Readonly<Record<Coverage, string>> = {
  priced: "",
  not_measured: "the price list has a line for it, but no receipt in the period measured it",
  no_price_line: "the price list has no line for it",
};

/** The products with usage-record spend that the receipts leave out, in part or whole, with the reason. */
export const uncoveredProducts = (
  usage: UsageSummary,
  receipts: ReceiptSummary,
  afterEnd: AfterEndSummary | null = null,
): { product: Product; billedMicroUsd: number; receiptMicroUsd: number; reason: string }[] =>
  usage.byProduct.flatMap((entry) => {
    if (entry.product === "intelligence_operators" && afterEnd !== null && afterEnd.measuredResults > 0) return [];
    const coverage = receipts.receipts === 0 ? (PRICE_ITEMS_OF_PRODUCT[entry.product].length === 0 ? "no_price_line" : "not_measured") : receipts.byProduct[entry.product].coverage;
    if (coverage === "priced" || entry.microUsd <= 0) return [];
    return [{ product: entry.product, billedMicroUsd: entry.microUsd, receiptMicroUsd: receipts.byProduct[entry.product].microUsd, reason: COVERAGE_NOTE[coverage] }];
  });

const signedMoney = (microUsd: number): string => (microUsd < 0 ? `-${formatMicroUsd(-microUsd)}` : formatMicroUsd(microUsd));

const padded = (label: string, width: number): string => (label.length >= width ? `${label} ` : label.padEnd(width));

export const printReport = (
  output: Output,
  period: { from: string; to: string },
  usage: UsageSummary,
  receipts: ReceiptSummary | null,
  afterEnd: AfterEndSummary | null = null,
): void => {
  const width = 48;
  output.plain(`Usage report from ${period.from} to ${period.to}. Every amount is in US dollars.`);
  output.plain("");
  output.plain("Spend by product, from Twilio's usage records (leaf categories only):");
  for (const entry of usage.byProduct) {
    output.plain(`  ${padded(PRODUCT_LABEL[entry.product], width)}${signedMoney(entry.microUsd)}`);
    for (const record of entry.records) {
      const usageText = record.usage && `${record.usage} ${record.usageUnit}`.trim();
      const countText = record.count && `${record.count} ${record.countUnit}`.trim();
      const quantity = [usageText, countText === usageText ? "" : countText].filter(Boolean).join(", ");
      output.plain(`      ${record.category}${quantity ? `: ${quantity}` : ""}`);
    }
  }
  output.plain(`  ${padded("Total", width)}${signedMoney(usage.leafTotalMicroUsd)}`);
  if (usage.twilioTotalMicroUsd === null) {
    output.plain("  The records had no totalprice row to check the total against.");
  } else if (usage.twilioTotalMicroUsd === usage.leafTotalMicroUsd) {
    output.plain(`  Twilio's own total (totalprice) is ${signedMoney(usage.twilioTotalMicroUsd)}, the same.`);
  } else {
    output.warn(
      `Twilio's own total (totalprice) is ${signedMoney(usage.twilioTotalMicroUsd)}, ${signedMoney(usage.twilioTotalMicroUsd - usage.leafTotalMicroUsd)} more than the leaf categories. ` +
        "Twilio says some costs fall outside any category, and a category the report does not know may also be a parent of another, so check the categories above.",
    );
  }
  output.plain(`  Adding up every row instead would have said ${signedMoney(usage.naiveTotalMicroUsd)}, because parent categories repeat their children.`);
  if (usage.unknownCategories.length > 0) {
    output.warn(`The report does not know these categories, so it counted each as a leaf: ${usage.unknownCategories.join(", ")}. If one is a parent of another, the total counts it twice.`);
  }
  output.plain("");

  if (receipts === null) {
    output.plain("The local database wasn't read, so there's no receipt total to compare. Start the local stack and run the report through npm run usage:report.");
    return;
  }
  output.plain(`The receipts the channels recorded for the same UTC days, every firm (${receipts.receipts} receipts, ${receipts.partialReceipts} with partial usage):`);
  for (const product of PRODUCTS) {
    const entry = receipts.byProduct[product];
    if (entry.microUsd > 0) output.plain(`  ${padded(PRODUCT_LABEL[product], width)}${signedMoney(entry.microUsd)}`);
  }
  output.plain(`  ${padded("Twilio products", width)}${signedMoney(receipts.twilioMicroUsd)}`);
  output.plain(`  ${padded("Model tokens (billed by the model provider)", width)}${signedMoney(receipts.modelMicroUsd)}`);
  output.plain(`  ${padded("Total", width)}${signedMoney(receipts.totalMicroUsd)}`);
  if (receipts.versions.length > 0) output.plain(`  Priced by price list ${receipts.versions.length === 1 ? "version" : "versions"} ${receipts.versions.join(", ")}.`);
  if (receipts.seededReceiptsLeftOut > 0) {
    output.plain(`  ${receipts.seededReceiptsLeftOut} seeded receipts in the same days are left out, since the seed wrote them with synthetic usage.`);
  }
  output.plain("");

  if (afterEnd !== null) {
    output.plain(
      `Conversation Intelligence operators measured after conversations ended (${afterEnd.measuredResults} of ${afterEnd.results} results had counts): ` +
        `${afterEnd.characters.toLocaleString("en-US")} characters, ${signedMoney(afterEnd.costMicroUsd)}`,
    );
    if (afterEnd.unpricedResults > 0) {
      output.plain(`  ${afterEnd.unpricedResults} results had characters the price list in effect that day has no price for, so they cost 0 here.`);
    }
    output.plain("");
  }

  const estimated = receipts.twilioMicroUsd + (afterEnd?.costMicroUsd ?? 0);
  const difference = usage.leafTotalMicroUsd - estimated;
  const comparedWith = afterEnd === null ? "the receipts' Twilio products" : "the receipts' Twilio products and the operators measured after the end";
  const share = usage.leafTotalMicroUsd > 0 ? Math.round((estimated * 100) / usage.leafTotalMicroUsd) : null;
  output.plain(
    `Difference: the usage records are ${signedMoney(difference)} ${difference >= 0 ? "more" : "less"} than ${comparedWith}` +
      (share === null ? "." : afterEnd === null ? `, so the receipts account for ${share}% of what Twilio billed.` : `, so together they account for ${share}% of what Twilio billed.`),
  );
  const uncovered = uncoveredProducts(usage, receipts, afterEnd);
  if (uncovered.length === 0) {
    output.plain("Every product with spend in the usage records is priced on at least one receipt.");
    return;
  }
  output.plain("Products the receipts don't cover:");
  for (const entry of uncovered) {
    output.plain(`  - ${PRODUCT_LABEL[entry.product]}, ${signedMoney(entry.billedMicroUsd)} in the usage records: ${entry.reason}`);
  }
};

// ------------------------------------------------------------ running it

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

const isCalendarDate = (value: string): boolean => {
  if (!DATE_PATTERN.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
};

export const checkPeriod = (from: string | undefined, to: string | undefined): string[] => {
  if (from === undefined || to === undefined) return ["Pass --from YYYY-MM-DD and --to YYYY-MM-DD (through make, FROM= and TO=)."];
  if (!isCalendarDate(from) || !isCalendarDate(to)) return ["Write both dates as YYYY-MM-DD, such as 2026-12-10."];
  if (from > to) return ["The start date is after the end date. Choose a start date on or before the end date."];
  return [];
};

/** Reads receipts created on the UTC days from `from` to `to`, both inclusive. */
export type ReceiptReader = (fromInclusive: string, toExclusive: string) => Promise<ReceiptCostRow[]>;

/** Reads Conversation Intelligence results received on the same UTC days. */
export type OperatorReader = (fromInclusive: string, toExclusive: string) => Promise<OperatorResultRow[]>;

/** Replaces the stored rows for each day the rows name. */
export type ReconciliationWriter = (rows: readonly ReconciliationRow[]) => Promise<void>;

export type LocalDatabase = { readReceipts: ReceiptReader; readOperatorResults: OperatorReader; storeReconciliation: ReconciliationWriter };

/** The local database through the service role, from SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY, or null when they aren't set. */
export const localDatabase = (environment: NodeJS.ProcessEnv): LocalDatabase | null => {
  const url = environment["SUPABASE_URL"];
  const serviceRoleKey = environment["SUPABASE_SERVICE_ROLE_KEY"];
  if (!url || !serviceRoleKey) return null;
  const client = createClient(url, serviceRoleKey, { auth: { persistSession: false, autoRefreshToken: false } });
  const pageSize = 1000;
  const readAll = async <Row>(table: string, columns: string, timeColumn: string, fromInclusive: string, toExclusive: string, what: string): Promise<Row[]> => {
    const rows: Row[] = [];
    for (let offset = 0; ; offset += pageSize) {
      const { data, error } = await client
        .from(table)
        .select(columns)
        .gte(timeColumn, fromInclusive)
        .lt(timeColumn, toExclusive)
        .order("id")
        .range(offset, offset + pageSize - 1);
      if (error) throw new Error(`Reading ${what} from the local database failed (${error.code ?? "unknown"}).`);
      rows.push(...((data ?? []) as Row[]));
      if ((data ?? []).length < pageSize) return rows;
    }
  };
  return {
    readReceipts: (fromInclusive, toExclusive) =>
      readAll<ReceiptCostRow>("receipts", "estimated_cost_micro_usd, cost_partial, price_list_version, cost_breakdown, recorded_by", "created_at", fromInclusive, toExclusive, "receipts"),
    readOperatorResults: (fromInclusive, toExclusive) =>
      readAll<OperatorResultRow>(
        "intelligence_events",
        "received_at, operator_characters, twilio_authored_characters, custom_input_characters, custom_output_characters",
        "received_at", fromInclusive, toExclusive, "Conversation Intelligence results"),
    storeReconciliation: async (rows) => {
      const days = [...new Set(rows.map((row) => row.usage_day))];
      if (days.length === 0) return;
      const removed = await client.from("usage_reconciliations").delete().in("usage_day", days);
      if (removed.error) throw new Error(`Replacing stored reconciliation days failed (${removed.error.code ?? "unknown"}).`);
      if (rows.length === 0) return;
      const inserted = await client.from("usage_reconciliations").insert([...rows]);
      if (inserted.error) throw new Error(`Storing the reconciliation failed (${inserted.error.code ?? "unknown"}).`);
    },
  };
};

/** The receipts reader alone, as earlier callers used it. */
export const localReceiptReader = (environment: NodeJS.ProcessEnv): ReceiptReader | null => localDatabase(environment)?.readReceipts ?? null;

export type UsageReportOptions = { from: string; to: string; dryRun: boolean; store?: boolean; allowAuthTokenFallback?: boolean };

/** The most days one --store run reads, one usage records request each. */
export const MAX_STORED_DAYS = 31;

/** Every day from `from` to `to`, both inclusive. */
export const daysOf = (from: string, to: string): string[] => {
  const days: string[] = [];
  for (let day = from; day <= to && days.length <= MAX_STORED_DAYS; day = nextDayOf(day)) days.push(day);
  return days;
};

const nextDayOf = (day: string): string => new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

const nextDay = nextDayOf;

export type UsageReportDependencies = RunDependencies & {
  readReceipts: ReceiptReader | null;
  readOperatorResults?: OperatorReader | null;
  storeReconciliation?: ReconciliationWriter | null;
};

/** Runs the report and returns the process exit code. */
export const runUsageReport = async (
  options: UsageReportOptions,
  dependencies: UsageReportDependencies,
): Promise<number> => {
  const bootstrapOutput = createOutput(dependencies.write, []);
  const values = loadEnvironment(dependencies, bootstrapOutput);
  if (values === null) return 1;
  const output = createOutput(dependencies.write, secretValues(values));
  const problems = [
    ...checkPeriod(options.from, options.to),
    ...checkAccountValues(values),
    ...(hasApiKey(values) ? [] : ["No API key is set. The report reads usage records with the API key only. Run make setup-twilio first, or set an API key you created in the Twilio Console."]),
    ...(options.store === true && !dependencies.storeReconciliation
      ? ["--store writes to the local database, and SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY aren't set. Start the local stack and run the report through npm run usage:report."]
      : []),
    ...(options.store === true && checkPeriod(options.from, options.to).length === 0 && daysOf(options.from, options.to).length > MAX_STORED_DAYS
      ? [`--store reads one day at a time and covers at most ${MAX_STORED_DAYS} days. Choose a shorter period.`]
      : []),
  ];
  if (problems.length > 0) {
    reportProblems(output, problems);
    return 1;
  }
  const accountSid = valueOf(values, ACCOUNT_SID_KEY);
  const fromInclusive = `${options.from}T00:00:00.000Z`;
  const toExclusive = `${nextDay(options.to)}T00:00:00.000Z`;

  if (options.dryRun) {
    const steps = options.store === true ? 3 : 2;
    output.plain("Plan (dry run, no Twilio API calls and no database reads):");
    output.step(1, steps, `GET ${usageRecordsUrl(accountSid, options.from, options.to)} with the API key, then each next_page_uri, ${USAGE_RECORDS_PAGE_SIZE} records a page`);
    output.step(
      2,
      steps,
      dependencies.readReceipts === null
        ? "Skip the receipts: SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY aren't set, so the local database can't be read"
        : `Read every firm's receipts and Conversation Intelligence results from ${fromInclusive} up to ${toExclusive} from the local database, with the service role`,
    );
    if (options.store === true) {
      const days = daysOf(options.from, options.to);
      output.step(3, steps, `Read the usage records for each of ${days.length} UTC days, and replace those days' rows in usage_reconciliations`);
    }
    return 0;
  }

  const context = apiKeyContext(dependencies.http, values, fallbackSettingsFor(output, options.allowAuthTokenFallback === true));
  try {
    const usage = summarizeUsage(readUsageRecords(await listUsageRecords(context, accountSid, options.from, options.to)));
    const receipts = dependencies.readReceipts === null ? null : summarizeReceipts(await dependencies.readReceipts(fromInclusive, toExclusive));
    const readOperatorResults = dependencies.readOperatorResults ?? null;
    const afterEnd = readOperatorResults === null ? null : summarizeAfterEnd(await readOperatorResults(fromInclusive, toExclusive));
    printReport(output, options, usage, receipts, afterEnd);
    const store = dependencies.storeReconciliation ?? null;
    if (options.store === true && store !== null && dependencies.readReceipts !== null) {
      const rows: ReconciliationRow[] = [];
      const days = daysOf(options.from, options.to);
      for (const day of days) {
        const dayFrom = `${day}T00:00:00.000Z`;
        const dayTo = `${nextDay(day)}T00:00:00.000Z`;
        const dayUsage = summarizeUsage(readUsageRecords(await listUsageRecords(context, accountSid, day, day)));
        const dayReceipts = summarizeReceipts(await dependencies.readReceipts(dayFrom, dayTo));
        const dayAfterEnd = readOperatorResults === null ? null : summarizeAfterEnd(await readOperatorResults(dayFrom, dayTo));
        rows.push(...reconciliationRows(day, dayUsage, dayReceipts, dayAfterEnd));
      }
      await store(rows);
      output.plain("");
      output.plain(`Stored ${rows.length} reconciliation rows for ${days.length} UTC ${days.length === 1 ? "day" : "days"} in usage_reconciliations.`);
    }
    return 0;
  } catch (failure) {
    output.error(failure instanceof Error ? failure.message : "The report stopped on an unknown error.");
    return 1;
  }
};

export const main = async (argumentList: readonly string[]): Promise<number> => {
  const parsed = parseArguments(argumentList, ["--dry-run", "--store", ALLOW_AUTH_TOKEN_FALLBACK_FLAG], ["--from", "--to", "--env-file"]);
  const dependencies = defaultDependencies(environmentPathFrom(argumentList));
  const from = parsed.options.get("--from");
  const to = parsed.options.get("--to");
  const problems = [...parsed.problems, ...checkPeriod(from, to)];
  if (problems.length > 0) {
    reportProblems(createOutput(dependencies.write, []), problems);
    return 1;
  }
  const database = localDatabase(process.env);
  return runUsageReport(
    {
      from: from ?? "",
      to: to ?? "",
      dryRun: parsed.flags.has("--dry-run"),
      store: parsed.flags.has("--store"),
      allowAuthTokenFallback: parsed.flags.has(ALLOW_AUTH_TOKEN_FALLBACK_FLAG),
    },
    {
      ...dependencies,
      readReceipts: database?.readReceipts ?? null,
      readOperatorResults: database?.readOperatorResults ?? null,
      storeReconciliation: database?.storeReconciliation ?? null,
    },
  );
};

if (isInvokedDirectly(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
