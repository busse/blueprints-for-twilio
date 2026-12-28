// Reading a Twilio Conversation Intelligence webhook body. Everything here
// is pure, defensive, and never throws: any input, of any shape, gives an
// answer.
//
// The shape, as real deliveries showed it on December 11, 2026 (a scrubbed
// copy is test/fixtures/intelligence/custom-operators-webhook.json): a JSON
// object with accountId, conversationId, intelligenceConfiguration (id,
// ruleId, version, displayName), and operatorResults. One delivery can carry
// several results, one for each operator a rule ran. Each result has an id,
// an operator object (id, displayName, version, parameters), outputFormat,
// result, dateCreated, referenceIds, metadata.system (latencyMs,
// resolvedModel, inputTruncated, inputCharacters, outputCharacters), and
// executionDetails (trigger, channels, participants, communications,
// resolvedContext). The operator's name is displayName. The body has no
// event id of its own. The reader still tries a few other places for each
// field, keeps a value only when it's well formed, and reports which place
// matched in a fixed vocabulary.
//
// Two rules keep conversation text out of the Worker's logs:
// - describeStructure reports key paths and value types only, never a
//   value, and replaces any key that doesn't look like a field name.
// - The conversation id is reported by where it was found and its type
//   prefix (conv, for example), never its value.

import { CONVERSATION_ID_PATTERN } from "../sms/records";
import { operatorIdOfResult } from "../../domain/operator-characters";

// ------------------------------------------------------------ structure

export const STRUCTURE_LIMITS = {
  /** How deep the walk goes below the root. Deeper values are reported as truncated. */
  maxDepth: 6,
  /** Most key paths in one log entry. */
  maxEntries: 80,
  /** Most keys read from one object. */
  maxKeysPerObject: 40,
  /** Most elements read from one array. */
  maxArrayElements: 20,
} as const;

export type ValueType = "null" | "array" | "object" | "string" | "number" | "boolean" | "other";

export const typeOf = (value: unknown): ValueType => {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  switch (typeof value) {
    case "object":
      return "object";
    case "string":
      return "string";
    case "number":
      return "number";
    case "boolean":
      return "boolean";
    default:
      return "other";
  }
};

/**
 * A key as it may appear in the log. A field name (letters and
 * underscores, with at most 3 digits at the end) is kept. Anything else,
 * such as an id or text used as a key, is written as <key>.
 */
export const loggableKey = (key: string): string => (/^[A-Za-z][A-Za-z_]{0,39}[0-9]{0,3}$/.test(key) ? key : "<key>");

export type PayloadStructure = {
  /** Sorted, distinct `path:type` entries, such as data.operatorResults[].result:object. */
  entries: string[];
  /** True when a limit cut the walk short. */
  truncated: boolean;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The key paths and value types of a parsed body. Holds no value. */
export const describeStructure = (root: unknown): PayloadStructure => {
  const entries = new Set<string>();
  let truncated = false;
  const walk = (value: unknown, path: string, depth: number): void => {
    const type = typeOf(value);
    if (path.length > 0) entries.add(`${path}:${type}`);
    if (type !== "object" && type !== "array") return;
    if (depth >= STRUCTURE_LIMITS.maxDepth) {
      truncated = true;
      return;
    }
    if (Array.isArray(value)) {
      if (value.length > STRUCTURE_LIMITS.maxArrayElements) truncated = true;
      for (const element of value.slice(0, STRUCTURE_LIMITS.maxArrayElements)) walk(element, `${path}[]`, depth + 1);
      return;
    }
    if (!isRecord(value)) return;
    const keys = Object.keys(value).sort();
    if (keys.length > STRUCTURE_LIMITS.maxKeysPerObject) truncated = true;
    for (const key of keys.slice(0, STRUCTURE_LIMITS.maxKeysPerObject)) {
      const name = loggableKey(key);
      walk(value[key], path.length > 0 ? `${path}.${name}` : name, depth + 1);
    }
  };
  walk(root, "", 0);
  const sorted = [...entries].sort();
  if (sorted.length > STRUCTURE_LIMITS.maxEntries) truncated = true;
  return { entries: sorted.slice(0, STRUCTURE_LIMITS.maxEntries), truncated };
};

// ------------------------------------------------------------ fields

/** Reads a value at a dotted path of plain object keys, or undefined. */
const at = (root: unknown, path: readonly string[]): unknown => {
  let current: unknown = root;
  for (const key of path) {
    if (!isRecord(current)) return undefined;
    current = current[key];
  }
  return current;
};

/**
 * Where a conversation id may be, in the order tried. The names are the
 * fixed vocabulary the log uses. The first two are the SDK's own shape
 * (top level) and the Conversation Orchestrator webhook's shape (under
 * data). The form names are Twilio's usual form-field spellings.
 */
export const CONVERSATION_ID_PLACES = [
  { name: "conversationId", path: ["conversationId"] },
  { name: "data.conversationId", path: ["data", "conversationId"] },
  { name: "conversation.id", path: ["conversation", "id"] },
  { name: "data.conversation.id", path: ["data", "conversation", "id"] },
  { name: "conversation_id", path: ["conversation_id"] },
  { name: "ConversationId", path: ["ConversationId"] },
  { name: "ConversationSid", path: ["ConversationSid"] },
] as const;

export type ConversationIdPlace = (typeof CONVERSATION_ID_PLACES)[number]["name"];

export type ConversationIdReading =
  | { kind: "found"; conversationId: string; place: ConversationIdPlace; prefix: string }
  | { kind: "missing" }
  | { kind: "malformed"; place: ConversationIdPlace }
  | { kind: "conflicting"; places: ConversationIdPlace[] };

/**
 * The type prefix of an id, for the log: the letters before the first
 * underscore (conv in conv_...), or the two capitals of a Twilio SID (CH in
 * CH...). Never more of the id.
 */
export const idPrefixOf = (id: string): string => {
  const underscored = /^([a-z]{1,12})_/.exec(id);
  if (underscored?.[1]) return underscored[1];
  if (/^[A-Z]{2}[0-9a-f]{32}$/.test(id)) return id.slice(0, 2);
  return "unrecognized";
};

/** Finds the conversation id the event names, from the places above only. */
export const readConversationId = (payload: unknown): ConversationIdReading => {
  const found = CONVERSATION_ID_PLACES.flatMap((place) => {
    const value = at(payload, place.path);
    return typeof value === "string" && value.length > 0 ? [{ place: place.name, value }] : [];
  });
  const [first] = found;
  if (!first) return { kind: "missing" };
  if (new Set(found.map((entry) => entry.value)).size > 1) return { kind: "conflicting", places: found.map((entry) => entry.place) };
  if (!CONVERSATION_ID_PATTERN.test(first.value)) return { kind: "malformed", place: first.place };
  return { kind: "found", conversationId: first.value, place: first.place, prefix: idPrefixOf(first.value) };
};

/**
 * The operator ids setup configures (scripts/twilio/resource-bodies.ts).
 * test/channels/intelligence.test.ts checks the two lists agree. Both are
 * Twilio-authored operators whose ids Twilio publishes on "Use
 * Twilio-authored language operators"
 * (https://www.twilio.com/docs/conversations/intelligence/use-twilio-authored-language-operators),
 * read December 11, 2026.
 */
export const KNOWN_OPERATORS: Readonly<Record<string, "sentiment" | "summary">> = {
  intelligence_operator_01kcrvw16kfa88qvgrfmr7y151: "sentiment",
  intelligence_operator_01kcv35pnkeysaf6z6cqtbpegn: "summary",
};

export const SENTIMENT_LABELS = ["positive", "negative", "neutral", "mixed"] as const;
export type SentimentLabel = (typeof SENTIMENT_LABELS)[number];

/** What intelligence_events keeps of one delivery, besides the payload. */
export type IntelligenceEventFields = {
  /** The event id the payload carries, or null when it carries none. */
  eventId: string | null;
  operatorName: string | null;
  sentimentLabel: SentimentLabel | null;
  sentimentScore: number | null;
  summary: string | null;
};

const EVENT_KEY_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;
const OPERATOR_NAME_PATTERN = /^[A-Za-z0-9 _.:()-]{1,120}$/;
export const SUMMARY_LIMIT = 4000;

const text = (value: unknown): string | null => (typeof value === "string" && value.trim().length > 0 ? value.trim() : null);

const firstText = (root: unknown, paths: readonly (readonly string[])[]): string | null => {
  for (const path of paths) {
    const value = text(at(root, path));
    if (value !== null) return value;
  }
  return null;
};

const operatorResultsOf = (payload: unknown): Record<string, unknown>[] => {
  for (const path of [["operatorResults"], ["data", "operatorResults"]]) {
    const value = at(payload, path);
    if (Array.isArray(value)) return value.filter(isRecord);
  }
  return [];
};

const labelOf = (value: unknown): SentimentLabel | null => {
  if (typeof value !== "string") return null;
  const lowered = value.trim().toLowerCase();
  return (SENTIMENT_LABELS as readonly string[]).includes(lowered) ? (lowered as SentimentLabel) : null;
};

const scoreOf = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value >= -1 && value <= 1 ? value : null;

/** Reads the few fields intelligence_events keeps, each only when present and well formed. */
export const readEventFields = (payload: unknown): IntelligenceEventFields => {
  const results = operatorResultsOf(payload);
  const [result] = results;
  const operator = result && isRecord(result["operator"]) ? result["operator"] : null;
  const operatorId = text(operator?.["id"]);
  const operatorName =
    text(operator?.["displayName"]) ??
    text(operator?.["name"]) ??
    operatorId ??
    firstText(payload, [["operatorName"], ["rule", "displayName"], ["ruleName"], ["data", "operatorName"]]);
  const kind = (operatorId ? KNOWN_OPERATORS[operatorId] : undefined) ?? (operatorName && /summar/i.test(operatorName) ? "summary" : operatorName && /sentiment/i.test(operatorName) ? "sentiment" : null);

  const output = result?.["result"];
  const summary =
    kind === "summary"
      ? (text(output) ?? firstText(output, [["summary"], ["text"], ["content"]]))
      : firstText(payload, [["summary"], ["data", "summary"]]) ?? firstText(output, [["summary"]]);

  const sentimentLabel =
    labelOf(isRecord(output) ? (output["sentiment"] ?? output["label"]) : kind === "sentiment" ? output : null) ??
    labelOf(at(payload, ["sentiment"]));
  const sentimentScore = isRecord(output) ? (scoreOf(output["score"]) ?? scoreOf(output["sentimentScore"])) : null;

  const candidateIds = [
    text(at(payload, ["id"])),
    text(at(payload, ["eventId"])),
    text(at(payload, ["event_id"])),
    text(at(payload, ["data", "id"])),
    results.length === 1 ? text(result?.["id"]) : null,
  ];
  const eventId = candidateIds.find((candidate): candidate is string => candidate !== null && EVENT_KEY_PATTERN.test(candidate)) ?? null;

  return {
    eventId,
    operatorName: operatorName !== null && OPERATOR_NAME_PATTERN.test(operatorName) ? operatorName : null,
    sentimentLabel,
    sentimentScore,
    summary: summary === null ? null : summary.slice(0, SUMMARY_LIMIT),
  };
};

/** The largest serialized body stored as is. Above it, the stored payload says only that it was too large. */
export const STORED_PAYLOAD_LIMIT = 16 * 1024;

export type BodyFormat = "json" | "form";

/** The payload as intelligence_events stores it: always an object, capped in size. */
export const payloadToStore = (format: BodyFormat, body: unknown, bodyBytes: number): Record<string, unknown> => {
  const serialized = JSON.stringify(body ?? null) ?? "null";
  if (serialized.length > STORED_PAYLOAD_LIMIT) return { format, omitted: "too_large", body_bytes: bodyBytes };
  return { format, body: body ?? null };
};

/** The idempotency key: the payload's own event id, or sha256:<hex> of the raw body. */
export const eventKeyOf = async (fields: IntelligenceEventFields, rawBody: string): Promise<string> => {
  if (fields.eventId !== null) return fields.eventId;
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(rawBody)));
  return `sha256:${Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
};

// ------------------------------------------------------------ one row for each result

/** Where a delivery keeps its results, so each row can keep the same shape. */
const resultsPlaceOf = (payload: unknown): "top" | "data" | null => {
  if (Array.isArray(at(payload, ["operatorResults"]))) return "top";
  if (Array.isArray(at(payload, ["data", "operatorResults"]))) return "data";
  return null;
};

/** The delivery with only one of its results, in the place it had them. */
const withOnlyResult = (payload: Record<string, unknown>, place: "top" | "data", result: unknown): Record<string, unknown> => {
  if (place === "top") return { ...payload, operatorResults: [result] };
  const data = isRecord(payload["data"]) ? payload["data"] : {};
  return { ...payload, data: { ...data, operatorResults: [result] } };
};

/** One row to store from a delivery. */
export type StoredResult = {
  fields: IntelligenceEventFields;
  eventKey: string;
  /**
   * Where the key came from, for the log: an id the payload carries (its
   * own, or its one result's), each result's own id, or a hash of the body.
   */
  eventKeySource: "payload" | "result" | "body_hash";
  /** The body this row stores: the delivery, or the delivery with only this row's result. */
  body: unknown;
  /** The operator id the row's one result names, or null. */
  operatorId: string | null;
  /** The result's position in the delivery, or null when the row holds the whole delivery. */
  resultIndex: number | null;
  /** How many results the delivery carried. */
  resultCount: number;
};

/**
 * The rows a delivery is stored as: one for each operator result, so every
 * result's operator, characters, and kind are stored and read on their own.
 * A real delivery carried three results at once. A delivery with one result
 * or none is one row with the whole body, keyed as before: the payload's
 * own event id, the result's id, or a hash of the body.
 *
 * With several results, each row is keyed by its result's id. When a
 * result has no usable id, or two results share one, every row of the
 * delivery is keyed by the delivery's key and the result's position
 * (sha256:<hex>:2, for example), so a retried delivery still stores
 * nothing new.
 */
export const storedResultsOf = async (payload: unknown, rawBody: string): Promise<StoredResult[]> => {
  const place = resultsPlaceOf(payload);
  const results = operatorResultsOf(payload);
  const wholeFields = readEventFields(payload);
  const deliveryKey = await eventKeyOf(wholeFields, rawBody);
  if (place === null || results.length <= 1 || !isRecord(payload)) {
    const [only] = results;
    return [
      {
        fields: wholeFields,
        eventKey: deliveryKey,
        eventKeySource: wholeFields.eventId === null ? "body_hash" : "payload",
        body: payload,
        operatorId: results.length === 1 ? operatorIdOfResult(only) : null,
        resultIndex: null,
        resultCount: results.length,
      },
    ];
  }
  const resultIds = results.map((result) => text(result["id"]));
  const idsUsable =
    resultIds.every((id): id is string => id !== null && EVENT_KEY_PATTERN.test(id)) && new Set(resultIds).size === resultIds.length;
  const hashKey = await eventKeyOf({ ...wholeFields, eventId: null }, rawBody);
  const positionalBase = `${deliveryKey}:${results.length - 1}`.length <= 128 ? deliveryKey : hashKey;
  return results.map((result, index) => {
    const body = withOnlyResult(payload, place, result);
    const fields = readEventFields(body);
    const resultId = resultIds[index] ?? null;
    return {
      fields: { ...fields, eventId: idsUsable ? resultId : null },
      eventKey: idsUsable && resultId !== null ? resultId : `${positionalBase}:${index}`,
      eventKeySource: idsUsable ? "result" : wholeFields.eventId === null || positionalBase === hashKey ? "body_hash" : "payload",
      body,
      operatorId: operatorIdOfResult(result),
      resultIndex: index,
      resultCount: results.length,
    };
  });
};
