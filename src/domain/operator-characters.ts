// Conversation Intelligence characters and their cost, read from a stored
// webhook payload. This is the pure TypeScript twin of
// intelligence_payload_operator_characters, intelligence_payload_operator_part,
// intelligence_payload_operator_kind, and intelligence_operator_cost
// (supabase/migrations/20261215120001_operator_characters_and_usage_reconciliation.sql
// and supabase/migrations/20261217200002_custom_operator_prices.sql), and
// the costs stack suite checks that the two agree.
//
// Twilio runs language operators after a conversation ends, so their size
// isn't known when the receipt is written. The webhook that delivers the
// results arrives a few seconds later, and each operator result carries
// metadata.system.inputCharacters and outputCharacters. Twilio's "Explore
// language operator results" page
// (https://www.twilio.com/docs/conversations/intelligence/explore-language-operator-results,
// read December 11, 2026) says they correspond to the billable input and
// output units.
//
// Twilio prices the two kinds of operator differently. Twilio-authored
// operators cost one rate on input and output together. Custom operators
// cost one rate on input and a higher one on output. A result doesn't say
// which kind produced it, so the app decides from the operator's id:
//
// - An id Twilio publishes for one of its own operators is Twilio-authored.
// - An id the app created (the TWILIO_SUPERVISION_OPERATOR_* values that
//   make supervision-operators writes) is custom.
// - Any other id, or none, is priced as custom, and the stored row marks it
//   as an assumption.
//
// Pricing needs only the first rule, so the database decides the kind from
// the payload alone. Whether a custom kind is known or assumed is decided
// by the webhook, which can read the Worker's environment, and stored with
// the row (operatorKindBasisOf).

import { roundedLineCost } from "./costs";
import { findPriceLine, priceListVersionAt, type PriceItem, type PriceListVersion } from "./prices";

/** The largest per-result count the reader accepts, matching the SQL twin's nine digits. */
const MAX_COUNT = 999_999_999;

/** The largest total the reader returns, matching the SQL twin's integer column. */
const MAX_TOTAL = 2_147_483_647;

/**
 * Every Twilio-authored language operator id Twilio publishes, from "Use
 * Twilio-authored language operators"
 * (https://www.twilio.com/docs/conversations/intelligence/use-twilio-authored-language-operators),
 * read December 11, 2026: Script Adherence, Next Best Response, Summary,
 * Sentiment, Task Completion, and Hallucination Detection. The SQL twin is
 * intelligence_twilio_authored_operator_ids, and the costs stack suite
 * checks the two lists agree.
 */
export const TWILIO_AUTHORED_OPERATOR_IDS: readonly string[] = [
  "intelligence_operator_01kf34tcyefpyb1t4m0nbd8rxg",
  "intelligence_operator_01kea27sy7ffsafmtsfp17nzx4",
  "intelligence_operator_01kcv35pnkeysaf6z6cqtbpegn",
  "intelligence_operator_01kcrvw16kfa88qvgrfmr7y151",
  "intelligence_operator_04aesmz370ev5vz77jed2vec1k",
  "intelligence_operator_01m4wvhe37ebarkr9wbhy2w3n4",
];

/** How an operator is priced. */
export type OperatorKind = "twilio_authored" | "custom";

/** A stored row's kind: one kind, both kinds in an older multi-result row, or null with no result. */
export type StoredOperatorKind = OperatorKind | "mixed";

/**
 * Why the app gave an operator its kind. The SQL twin is the check on
 * intelligence_events.operator_kind_basis.
 *   twilio_published_id  Twilio publishes the id as one of its own operators
 *   created_by_app       the app created the operator (a TWILIO_SUPERVISION_OPERATOR_* value)
 *   assumed              neither, so it's priced as custom by assumption
 */
export const OPERATOR_KIND_BASES = ["twilio_published_id", "created_by_app", "assumed"] as const;
export type OperatorKindBasis = (typeof OPERATOR_KIND_BASES)[number];

/** The environment variables that hold the ids of the operators the app created. */
export const CREATED_OPERATOR_ID_VARIABLES = [
  "TWILIO_SUPERVISION_OPERATOR_THIRD_PARTY",
  "TWILIO_SUPERVISION_OPERATOR_AVAILABILITY",
  "TWILIO_SUPERVISION_OPERATOR_FOLLOW_THROUGH",
] as const;

/** The operator ids the app created, from the Worker's bindings. Blank and missing values are left out. */
export const createdOperatorIdsOf = (bindings: Readonly<Record<string, unknown>>): ReadonlySet<string> =>
  new Set(
    CREATED_OPERATOR_ID_VARIABLES.flatMap((name) => {
      const value = bindings[name];
      return typeof value === "string" && value.trim().length > 0 ? [value.trim()] : [];
    }),
  );

/** The kind an operator id is priced as. */
export const operatorKindOfId = (operatorId: string | null): OperatorKind =>
  operatorId !== null && TWILIO_AUTHORED_OPERATOR_IDS.includes(operatorId) ? "twilio_authored" : "custom";

/** Why an operator id has its kind, given the ids the app created. */
export const operatorKindBasisOf = (operatorId: string | null, createdIds: ReadonlySet<string>): OperatorKindBasis => {
  if (operatorKindOfId(operatorId) === "twilio_authored") return "twilio_published_id";
  return operatorId !== null && createdIds.has(operatorId) ? "created_by_app" : "assumed";
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const at = (root: unknown, path: readonly string[]): unknown => {
  let current: unknown = root;
  for (const key of path) {
    if (!isRecord(current)) return undefined;
    current = current[key];
  }
  return current;
};

const countOf = (value: unknown): number | null =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= MAX_COUNT ? value : null;

/** The operator results of a stored payload (`{ format, body }`), at the top of the body or under data. */
const storedResultsOf = (storedPayload: unknown): unknown[] => {
  const candidates = [at(storedPayload, ["body", "operatorResults"]), at(storedPayload, ["body", "data", "operatorResults"])];
  return candidates.find((candidate): candidate is unknown[] => Array.isArray(candidate)) ?? [];
};

/** The operator id a result names, or null. */
export const operatorIdOfResult = (result: unknown): string | null => {
  const id = at(result, ["operator", "id"]);
  return typeof id === "string" && id.length > 0 ? id : null;
};

type CountedResult = { kind: OperatorKind; input: number; output: number };

/** Every result's kind and counts, or null when there's no result or any count is missing. */
const countedResultsOf = (storedPayload: unknown): CountedResult[] | null => {
  const results = storedResultsOf(storedPayload);
  if (results.length === 0) return null;
  const counted: CountedResult[] = [];
  for (const result of results) {
    const input = countOf(at(result, ["metadata", "system", "inputCharacters"]));
    const output = countOf(at(result, ["metadata", "system", "outputCharacters"]));
    if (input === null || output === null) return null;
    counted.push({ kind: operatorKindOfId(operatorIdOfResult(result)), input, output });
  }
  return counted;
};

const capped = (total: number): number | null => (total > MAX_TOTAL ? null : total);

/**
 * The characters every operator result in a stored payload read and wrote,
 * input plus output, from the payload as intelligence_events stores it
 * (`{ format, body }`). Null when it holds no operator result, or when any
 * result lacks either count as a whole number.
 */
export const operatorCharactersOf = (storedPayload: unknown): number | null => {
  const counted = countedResultsOf(storedPayload);
  return counted === null ? null : capped(counted.reduce((total, result) => total + result.input + result.output, 0));
};

/** The characters of a stored payload split the way Twilio prices them. */
export type OperatorCharacterParts = {
  /** Input plus output of Twilio-authored operators. */
  twilioAuthored: number;
  /** Input of custom operators. */
  customInput: number;
  /** Output of custom operators. */
  customOutput: number;
};

export const OPERATOR_PARTS = ["twilio_authored", "custom_input", "custom_output"] as const;
export type OperatorPart = (typeof OPERATOR_PARTS)[number];

/**
 * One part of the characters. Null when operatorCharactersOf can't read the
 * counts, or when the part is too large for the column. The SQL twin is
 * intelligence_payload_operator_part.
 */
export const operatorPartOf = (storedPayload: unknown, part: OperatorPart): number | null => {
  const counted = countedResultsOf(storedPayload);
  if (counted === null) return null;
  const total = counted.reduce((sum, result) => {
    if (part === "twilio_authored") return result.kind === "twilio_authored" ? sum + result.input + result.output : sum;
    if (result.kind !== "custom") return sum;
    return sum + (part === "custom_input" ? result.input : result.output);
  }, 0);
  return capped(total);
};

/** All three parts, or null when the payload's characters can't be read. */
export const operatorCharacterPartsOf = (storedPayload: unknown): OperatorCharacterParts | null => {
  const twilioAuthored = operatorPartOf(storedPayload, "twilio_authored");
  const customInput = operatorPartOf(storedPayload, "custom_input");
  const customOutput = operatorPartOf(storedPayload, "custom_output");
  if (twilioAuthored === null || customInput === null || customOutput === null) return null;
  return { twilioAuthored, customInput, customOutput };
};

/** The kind of every result in a stored payload. Null with no result. The SQL twin is intelligence_payload_operator_kind. */
export const operatorKindOf = (storedPayload: unknown): StoredOperatorKind | null => {
  const kinds = new Set(storedResultsOf(storedPayload).map((result) => operatorKindOfId(operatorIdOfResult(result))));
  if (kinds.size === 0) return null;
  if (kinds.size > 1) return "mixed";
  return [...kinds][0] ?? null;
};

// ------------------------------------------------------------ cost

/** The price item each part is priced by. */
export const PRICE_ITEM_OF_PART: Readonly<Record<OperatorPart, PriceItem>> = {
  twilio_authored: "intelligence_operator_characters",
  custom_input: "intelligence_custom_operator_input_characters",
  custom_output: "intelligence_custom_operator_output_characters",
};

const partQuantity = (parts: OperatorCharacterParts, part: OperatorPart): number =>
  part === "twilio_authored" ? parts.twilioAuthored : part === "custom_input" ? parts.customInput : parts.customOutput;

/**
 * What one result's characters cost under a version: each part at its own
 * price, rounded half up on its own. A part above 0 with no price line in
 * the version costs 0 and makes the result unpriced. Versions before
 * 2026-12-12 have no custom operator price.
 */
export type OperatorEventCost = { costMicroUsd: number; unpriced: boolean };

export const operatorEventCostOf = (parts: OperatorCharacterParts, version: PriceListVersion | null): OperatorEventCost =>
  OPERATOR_PARTS.reduce<OperatorEventCost>(
    (cost, part) => {
      const quantity = partQuantity(parts, part);
      if (quantity === 0) return cost;
      const line = version ? findPriceLine(version, PRICE_ITEM_OF_PART[part], null) : null;
      if (!line) return { ...cost, unpriced: true };
      return { ...cost, costMicroUsd: cost.costMicroUsd + roundedLineCost(quantity, line.priceMicroUsd, line.unitQuantity) };
    },
    { costMicroUsd: 0, unpriced: false },
  );

/** One stored result, as the operator cost reads it. */
export type OperatorCostRow = {
  received_at: string;
  conversation_id: string;
  operator_characters: number | null;
  twilio_authored_characters: number | null;
  custom_input_characters: number | null;
  custom_output_characters: number | null;
  operator_kind: StoredOperatorKind | null;
  operator_kind_basis: OperatorKindBasis | null;
};

/** The JSON intelligence_operator_cost returns. */
export type OperatorCostJson = {
  events: number;
  measured_events: number;
  unmeasured_events: number;
  unpriced_events: number;
  measured_conversations: number;
  characters: number;
  twilio_authored_characters: number;
  custom_input_characters: number;
  custom_output_characters: number;
  /** Results priced as custom because the app didn't create their operator. */
  assumed_custom_events: number;
  cost_micro_usd: number;
};

/** The parts a row stores, or null when it's unmeasured. */
export const partsOfRow = (row: OperatorCostRow): OperatorCharacterParts | null =>
  row.operator_characters === null || row.twilio_authored_characters === null || row.custom_input_characters === null || row.custom_output_characters === null
    ? null
    : { twilioAuthored: row.twilio_authored_characters, customInput: row.custom_input_characters, customOutput: row.custom_output_characters };

/**
 * The operator cost of the rows already chosen for a range, each priced by
 * the version in effect on the UTC day it arrived. The SQL twin is
 * intelligence_operator_cost without its date range and access check.
 */
export const summarizeOperatorCost = (rows: readonly OperatorCostRow[], versionAt: (at: Date) => PriceListVersion | null = priceListVersionAt): OperatorCostJson => {
  const summary: OperatorCostJson = {
    events: 0,
    measured_events: 0,
    unmeasured_events: 0,
    unpriced_events: 0,
    measured_conversations: 0,
    characters: 0,
    twilio_authored_characters: 0,
    custom_input_characters: 0,
    custom_output_characters: 0,
    assumed_custom_events: 0,
    cost_micro_usd: 0,
  };
  const conversations = new Set<string>();
  for (const row of rows) {
    summary.events += 1;
    if ((row.operator_kind === "custom" || row.operator_kind === "mixed") && row.operator_kind_basis !== "created_by_app") summary.assumed_custom_events += 1;
    const parts = partsOfRow(row);
    if (parts === null) {
      summary.unmeasured_events += 1;
      continue;
    }
    summary.measured_events += 1;
    conversations.add(row.conversation_id);
    summary.characters += row.operator_characters ?? 0;
    summary.twilio_authored_characters += parts.twilioAuthored;
    summary.custom_input_characters += parts.customInput;
    summary.custom_output_characters += parts.customOutput;
    const cost = operatorEventCostOf(parts, versionAt(new Date(row.received_at)));
    summary.cost_micro_usd += cost.costMicroUsd;
    if (cost.unpriced) summary.unpriced_events += 1;
  }
  summary.measured_conversations = conversations.size;
  return summary;
};
