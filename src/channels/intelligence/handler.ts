// POST /intelligence-webhook: Twilio Conversation Intelligence results in.
// One Conversation Intelligence configuration is shared by every firm, so
// nothing about the request names a firm. The order of the steps is the
// design.
//
// 1. Method and size. Bodies over MAX_INTELLIGENCE_BODY_BYTES are refused
//    unread.
// 2. Signature, with the shared key or the auth token
//    (../webhook-signature.ts), the way the SMS webhook checks it. A URL
//    with bodySHA256 is checked as a JSON webhook (the URL, then the body's
//    hash). Any other request is checked as a form webhook (the URL and the
//    form fields). Which one is logged. A request that fails gets 403 and
//    nothing is parsed. Whether Conversation Intelligence signs with the
//    shared key or the auth token isn't confirmed, and the webhook.signature
//    line shows which.
// 3. One intelligence.received line that describes the body's structure:
//    key paths and value types, the format, and the size. Never a value.
// 4. 200, for every verified request, so Twilio doesn't retry.
// 5. Under waitUntil, the firm: the conversation id the event names, looked
//    up in channel_conversations, the record of conversations this app's
//    own channels handled for each firm. Nothing in the conversation's text
//    is read for this. An event that names no conversation this app knows
//    is dropped, with an intelligence.unrouted line saying why.
// 6. A routed event is stored in intelligence_events through an audited
//    function, under the routed firm's agent session, one row for each
//    operator result (storedResultsOf in ./payload.ts). Each row records
//    why its operator was given its kind for pricing
//    (src/domain/operator-characters.ts): Twilio publishes the id, the app
//    created the operator, or neither, so it's priced as custom by
//    assumption.
// 7. The supervision operators' results in it are read by a strict reader
//    (src/supervision/operators.ts), and the fixed rules in
//    src/supervision/flags.ts decide which flags it raises. Each flag is
//    recorded through supervision_flag_record under the same session, once
//    per result and rule, keyed by the stored row of the result that
//    raised it. A result that names a supervision operator but doesn't
//    read is logged as supervision.unparsed with its reason and the key
//    paths and types of its result, never a value. It raises nothing.

import { readBodyWithin } from "../sms/handler";
import { readFormFields, verifyFormWebhook } from "../voice/signature";
import { verifyConversationWebhook } from "../sms/signature";
import { signatureHeadersOf, signatureLogEntry, type SignatureLogEntry, type SignatureVerdict, type WebhookSigningConfiguration } from "../webhook-signature";
import {
  describeStructure,
  payloadToStore,
  readConversationId,
  storedResultsOf,
  typeOf,
  type BodyFormat,
  type IntelligenceEventFields,
  type StoredResult,
} from "./payload";
import { operatorKindBasisOf, type OperatorKindBasis } from "../../domain/operator-characters";
import { flagsFromResults, type RaisedFlag } from "../../supervision/flags";
import { readSupervisionResults } from "../../supervision/operators";

export const INTELLIGENCE_WEBHOOK_PATH = "/intelligence-webhook";

/** Intelligence bodies are JSON results and summaries. This leaves plenty of room. */
export const MAX_INTELLIGENCE_BODY_BYTES = 256 * 1024;

/** How the request's signature was checked: over the URL and the body's hash, or over the URL and form fields. */
export type SignedAs = "json_body_hash" | "form";

/** One stored event, as intelligence_event_record takes it. */
export type IntelligenceEventRecord = IntelligenceEventFields & {
  conversationId: string;
  eventKey: string;
  payload: Record<string, unknown>;
  /** Why the row's operator has its kind, or null when the row holds no single result. */
  operatorKindBasis: OperatorKindBasis | null;
};

/**
 * Which firm a conversation belongs to, from channel_conversations.
 *   found          exactly one firm's agent session reads the conversation
 *   not_found      no firm's does
 *   ambiguous      more than one does (the database's unique index should make this impossible)
 *   lookup_failed  no firm's does, and at least one firm couldn't be asked
 *   no_firms       no firm is configured with agent credentials
 *   table_invalid  the routing table built from the Worker's environment has a problem
 */
/** One flag, as supervision_flag_record takes it. */
export type FlagRecord = RaisedFlag & { conversationId: string; eventKey: string };

export type FirmLookup =
  | {
      kind: "found";
      firm: string;
      store: (event: IntelligenceEventRecord) => Promise<"recorded" | "duplicate">;
      /** Records one flag under the same session. Absent means flags are only logged, as in tests that don't need them. */
      recordFlag?: (flag: FlagRecord) => Promise<"recorded" | "duplicate">;
    }
  | { kind: "not_found" | "ambiguous" | "lookup_failed" | "no_firms" | "table_invalid" };

export type UnroutedReason =
  | "not_json"
  | "no_conversation_id"
  | "malformed_conversation_id"
  | "conflicting_conversation_ids"
  | "unknown_conversation"
  | "ambiguous_conversation"
  | "lookup_failed"
  | "no_firms"
  | "table_invalid";

export type IntelligenceLogEntry =
  | SignatureLogEntry
  | {
      event:
        | "intelligence.received"
        | "intelligence.refused"
        | "intelligence.unrouted"
        | "intelligence.stored"
        | "intelligence.store_failed"
        | "supervision.unparsed"
        | "supervision.flagged"
        | "supervision.flag_failed"
        | "supervision.flag_not_recorded";
      [field: string]: string | number | boolean | null | readonly string[];
    };

export type IntelligenceDependencies = {
  /** The shared key, the auth token, or both. Never logged. */
  signing: WebhookSigningConfiguration;
  /** Finds the firm a conversation belongs to. Signs in as firm agents, never as the service role. */
  findFirm: (conversationId: string) => Promise<FirmLookup>;
  log: (entry: IntelligenceLogEntry) => void;
  /** The ids of the operators the app created (TWILIO_SUPERVISION_OPERATOR_*). Absent means none. */
  createdOperatorIds?: ReadonlySet<string>;
};

const json = (body: unknown, status: number): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });

const errorName = (error: unknown): string => (error instanceof Error ? error.message.slice(0, 120) : "unknown error");

/** Checks the signature the way the request says it was signed. Never throws. */
const verify = async (
  request: Request,
  rawBody: string,
  signing: WebhookSigningConfiguration,
): Promise<{ signedAs: SignedAs; verdict: SignatureVerdict; fields: Record<string, string> | null }> => {
  const headers = signatureHeadersOf(request.headers);
  if (new URL(request.url).searchParams.has("bodySHA256")) {
    const verdict = await verifyConversationWebhook({ url: request.url, rawBody, signature: headers.signature, settingsHeader: headers.settingsHeader, signing });
    return { signedAs: "json_body_hash", verdict, fields: null };
  }
  const fields = readFormFields(rawBody);
  const verdict = await verifyFormWebhook({ url: request.url, fields, signature: headers.signature, settingsHeader: headers.settingsHeader, signing });
  return { signedAs: "form", verdict, fields };
};

/** Parses a verified body. A JSON body that doesn't parse is kept as null. Never throws. */
const parseBody = (signedAs: SignedAs, rawBody: string, fields: Record<string, string> | null): { format: BodyFormat; body: unknown; parsed: boolean } => {
  if (signedAs === "form") return { format: "form", body: fields ?? {}, parsed: true };
  try {
    return { format: "json", body: JSON.parse(rawBody) as unknown, parsed: true };
  } catch {
    return { format: "json", body: null, parsed: false };
  }
};

const UNROUTED_BY_LOOKUP: Readonly<Record<Exclude<FirmLookup["kind"], "found">, UnroutedReason>> = {
  not_found: "unknown_conversation",
  ambiguous: "ambiguous_conversation",
  lookup_failed: "lookup_failed",
  no_firms: "no_firms",
  table_invalid: "table_invalid",
};

/** Routes one verified event to a firm and stores it. Never throws. Exported for tests. */
export const routeAndStore = async (
  dependencies: IntelligenceDependencies,
  input: { format: BodyFormat; body: unknown; parsed: boolean; rawBody: string; bodyBytes: number },
): Promise<{ status: "stored" | "duplicate" | "unrouted" | "failed"; reason?: UnroutedReason }> => {
  const { log } = dependencies;
  const unrouted = (reason: UnroutedReason, extra: Record<string, string> = {}) => {
    log({ event: "intelligence.unrouted", reason, ...extra });
    return { status: "unrouted" as const, reason };
  };
  if (!input.parsed) return unrouted("not_json");
  const reading = readConversationId(input.body);
  if (reading.kind === "missing") return unrouted("no_conversation_id");
  if (reading.kind === "malformed") return unrouted("malformed_conversation_id", { conversation_path: reading.place });
  if (reading.kind === "conflicting") return unrouted("conflicting_conversation_ids", { conversation_path: reading.places.join(",") });
  const where = { conversation_path: reading.place, conversation_id_prefix: reading.prefix };

  let lookup: FirmLookup;
  try {
    lookup = await dependencies.findFirm(reading.conversationId);
  } catch {
    lookup = { kind: "lookup_failed" };
  }
  if (lookup.kind !== "found") return unrouted(UNROUTED_BY_LOOKUP[lookup.kind], where);

  let rows: StoredResult[];
  try {
    rows = await storedResultsOf(input.body, input.rawBody);
  } catch (error) {
    log({ event: "intelligence.store_failed", firm: lookup.firm, ...where, error: errorName(error) });
    return { status: "failed" };
  }
  const createdIds = dependencies.createdOperatorIds ?? new Set<string>();
  const answers: ("recorded" | "duplicate" | "failed")[] = [];
  for (const row of rows) {
    const rowWhere = { ...where, result_index: row.resultIndex, results: row.resultCount };
    try {
      const operatorKindBasis = row.resultIndex === null && row.resultCount !== 1 ? null : operatorKindBasisOf(row.operatorId, createdIds);
      const answer = await lookup.store({
        ...row.fields,
        conversationId: reading.conversationId,
        eventKey: row.eventKey,
        payload: payloadToStore(input.format, row.body, row.resultIndex === null ? input.bodyBytes : new TextEncoder().encode(JSON.stringify(row.body)).byteLength),
        operatorKindBasis,
      });
      answers.push(answer);
      log({
        event: "intelligence.stored",
        firm: lookup.firm,
        ...rowWhere,
        answer,
        event_key_source: row.eventKeySource,
        operator_name: row.fields.operatorName !== null,
        operator_kind_basis: operatorKindBasis,
        sentiment: row.fields.sentimentLabel !== null || row.fields.sentimentScore !== null,
        summary: row.fields.summary !== null,
      });
    } catch (error) {
      answers.push("failed");
      log({ event: "intelligence.store_failed", firm: lookup.firm, ...rowWhere, error: errorName(error) });
    }
  }
  // The rules run over the whole delivery, since one rule reads two
  // operators' results together, and they run even when a row failed to
  // store, so a flag isn't lost with it. A duplicate delivery still runs
  // them: supervision_flag_record is once per result and rule, so a flag
  // that failed the first time is recorded now and one that didn't is a
  // duplicate.
  await raiseSupervisionFlags(log, lookup, { body: input.body, conversationId: reading.conversationId, eventKeyFor: eventKeyForOperator(rows) });
  if (answers.includes("failed")) return { status: "failed" };
  return { status: answers.includes("recorded") ? "stored" : "duplicate" };
};

/**
 * The key a flag is recorded under: the stored row of the result whose
 * operator raised it, or the delivery's one row. The reader leaves out an
 * operator named twice in a delivery, so a name finds one result.
 */
const eventKeyForOperator =
  (rows: readonly StoredResult[]) =>
  (operatorName: string): string => {
    const [first] = rows;
    if (rows.length === 1 || !first) return first?.eventKey ?? "";
    const match = rows.find((row) => {
      const operator = isRecord(row.body) ? firstResultOperator(row.body) : null;
      return operator !== null && (operator["displayName"] === operatorName || operator["name"] === operatorName);
    });
    return (match ?? first).eventKey;
  };

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

const firstResultOperator = (body: Record<string, unknown>): Record<string, unknown> | null => {
  const list = Array.isArray(body["operatorResults"])
    ? body["operatorResults"]
    : isRecord(body["data"]) && Array.isArray(body["data"]["operatorResults"])
      ? body["data"]["operatorResults"]
      : [];
  const [result] = list as unknown[];
  return isRecord(result) && isRecord(result["operator"]) ? result["operator"] : null;
};

/**
 * Reads the supervision operators' results, logs what didn't read, and
 * records the flags the fixed rules raise. Never throws: a failure is
 * logged per flag, and the event stays stored.
 */
export const raiseSupervisionFlags = async (
  log: (entry: IntelligenceLogEntry) => void,
  lookup: Extract<FirmLookup, { kind: "found" }>,
  input: { body: unknown; conversationId: string; eventKeyFor: (operatorName: string) => string },
): Promise<{ recorded: number; duplicates: number; failed: number; unparsed: number }> => {
  const reading = readSupervisionResults(input.body);
  for (const entry of reading.unparsed) {
    log({
      event: "supervision.unparsed",
      firm: lookup.firm,
      operator_name: entry.operatorName,
      reason: entry.reason,
      structure: describeStructure(resultOf(input.body, entry.operatorName)).entries,
    });
  }
  const flags = flagsFromResults(reading.results);
  const tally = { recorded: 0, duplicates: 0, failed: 0, unparsed: reading.unparsed.length };
  for (const flag of flags) {
    if (!lookup.recordFlag) {
      log({ event: "supervision.flag_not_recorded", firm: lookup.firm, rule: flag.rule, reason: "no_recorder" });
      tally.failed += 1;
      continue;
    }
    try {
      const answer = await lookup.recordFlag({ ...flag, conversationId: input.conversationId, eventKey: input.eventKeyFor(flag.operatorName) });
      if (answer === "recorded") tally.recorded += 1;
      else tally.duplicates += 1;
      log({ event: "supervision.flagged", firm: lookup.firm, rule: flag.rule, severity: flag.severity, answer });
    } catch (error) {
      tally.failed += 1;
      log({ event: "supervision.flag_failed", firm: lookup.firm, rule: flag.rule, error: errorName(error) });
    }
  }
  return tally;
};

/** The result object of the first result that names an operator, for its shape in the log. */
const resultOf = (body: unknown, operatorName: string): unknown => {
  if (!isRecord(body)) return null;
  const list = Array.isArray(body["operatorResults"])
    ? body["operatorResults"]
    : isRecord(body["data"]) && Array.isArray(body["data"]["operatorResults"])
      ? body["data"]["operatorResults"]
      : [];
  const match = list.find((entry: unknown) => {
    if (!isRecord(entry) || !isRecord(entry["operator"])) return false;
    return entry["operator"]["displayName"] === operatorName || entry["operator"]["name"] === operatorName;
  });
  return isRecord(match) ? match["result"] : null;
};

export const handleIntelligenceWebhook = async (
  request: Request,
  dependencies: IntelligenceDependencies,
  waitUntil: (work: Promise<unknown>) => void,
): Promise<Response> => {
  if (request.method !== "POST") return json({ error: "method not allowed" }, 405);
  const rawBody = await readBodyWithin(request, MAX_INTELLIGENCE_BODY_BYTES);
  if (rawBody === null) return json({ error: "request body too large" }, 413);

  const { signedAs, verdict, fields } = await verify(request, rawBody, dependencies.signing);
  dependencies.log(signatureLogEntry(INTELLIGENCE_WEBHOOK_PATH, verdict, signatureHeadersOf(request.headers).betaSettingsHeader));
  if (!verdict.accepted) {
    dependencies.log({ event: "intelligence.refused", signed_as: signedAs });
    return json({ error: "forbidden" }, 403);
  }

  const bodyBytes = new TextEncoder().encode(rawBody).byteLength;
  const { format, body, parsed } = parseBody(signedAs, rawBody, fields);
  const structure = describeStructure(body);
  dependencies.log({
    event: "intelligence.received",
    signed_as: signedAs,
    body_format: parsed ? format : "json_unparsed",
    body_bytes: bodyBytes,
    root: typeOf(body),
    structure: structure.entries,
    structure_truncated: structure.truncated,
  });

  waitUntil(routeAndStore(dependencies, { format, body, parsed, rawBody, bodyBytes }));
  return json({ status: "accepted" }, 200);
};
