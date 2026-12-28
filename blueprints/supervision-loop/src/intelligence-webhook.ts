// POST /intelligence-webhook: Twilio Conversation Intelligence operator
// results in, flags out. One Conversation Intelligence configuration can be
// shared by every firm, so nothing about the request names a firm. The order
// of the steps is the design.
//
// 1. Method and size. A body over MAX_BODY_BYTES is refused unread.
// 2. The signature (./signature.ts). A request that fails gets 403 and
//    nothing is parsed.
// 3. 200 for every verified request, so Twilio doesn't retry. The rest runs
//    under waitUntil.
// 4. The firm: the conversation id the body names, looked up in each firm's
//    channel_conversations under that firm's own agent session. Nothing in
//    the conversation's text is read for this.
// 5. The strict reader (./operators.ts) reads the results, and the fixed rule
//    (./flags.ts) decides which flags they raise. Each flag is recorded under
//    the firm's agent session, once per delivery and rule. A result that names
//    one of the operators but doesn't read raises nothing, and is logged with
//    its reason and its key paths and types, never a value.

import { flagsFromResults } from "./flags";
import { operatorResultsOf, readSupervisionResults } from "./operators";
import { verifyTwilioSignature, type SigningConfiguration } from "./signature";

export const INTELLIGENCE_WEBHOOK_PATH = "/intelligence-webhook";
export const MAX_BODY_BYTES = 256 * 1024;

export type FlagToRecord = ReturnType<typeof flagsFromResults>[number] & { conversationId: string; eventKey: string };

export type FirmLookup =
  | { kind: "found"; firm: string; recordFlag: (flag: FlagToRecord) => Promise<"recorded" | "duplicate"> }
  | { kind: "not_found" | "ambiguous" | "lookup_failed" };

export type LogEntry = { event: string; [field: string]: string | number | boolean | null | readonly string[] };

export type WebhookDependencies = {
  signing: SigningConfiguration;
  /** Finds the firm a conversation belongs to. Signs in as firm agents, never as the service role. */
  findFirm: (conversationId: string) => Promise<FirmLookup>;
  log: (entry: LogEntry) => void;
};

const json = (body: unknown, status: number): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The key paths and value types of a result, for the log. Holds no value, and a key that isn't a field name is written as <key>. */
export const describeStructure = (root: unknown, path = "", depth = 0): string[] => {
  const type = root === null ? "null" : Array.isArray(root) ? "array" : typeof root;
  const here = path === "" ? [] : [`${path}:${type}`];
  if (depth >= 4 || !(Array.isArray(root) || isRecord(root))) return here;
  const children = Array.isArray(root)
    ? root.slice(0, 10).flatMap((element) => describeStructure(element, `${path}[]`, depth + 1))
    : Object.keys(root).sort().slice(0, 20).flatMap((key) => describeStructure(root[key], `${path}${path ? "." : ""}${/^[A-Za-z_]{1,40}$/.test(key) ? key : "<key>"}`, depth + 1));
  return [...new Set([...here, ...children])].slice(0, 40);
};

/** conversationId at the top level, as the Rule Execution page shows, or under data. Both must agree when both are present. */
export const readConversationId = (body: unknown): string | null => {
  const top = isRecord(body) ? body["conversationId"] : undefined;
  const nested = isRecord(body) && isRecord(body["data"]) ? body["data"]["conversationId"] : undefined;
  const found = [top, nested].filter((value): value is string => typeof value === "string");
  const [first] = found;
  if (!first || found.some((value) => value !== first)) return null;
  return /^[A-Za-z0-9_.:-]{1,128}$/.test(first) ? first : null;
};

/**
 * The idempotency key: sha256 of the raw body. A real delivery carried no
 * event id of its own, only an id on each result, and one delivery carries
 * every result a rule produced, so the flags are recorded once per delivery.
 */
export const eventKeyOf = async (rawBody: string): Promise<string> => {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(rawBody)));
  return `sha256:${Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("").slice(0, 64)}`;
};

/** Routes one verified body and records its flags. Never throws. Exported for tests. */
export const raiseFlags = async (dependencies: WebhookDependencies, body: unknown, rawBody: string): Promise<{ status: string; recorded: number }> => {
  const { log } = dependencies;
  const conversationId = readConversationId(body);
  if (conversationId === null) {
    log({ event: "intelligence.unrouted", reason: "no_conversation_id" });
    return { status: "unrouted", recorded: 0 };
  }
  let lookup: FirmLookup;
  try {
    lookup = await dependencies.findFirm(conversationId);
  } catch {
    lookup = { kind: "lookup_failed" };
  }
  if (lookup.kind !== "found") {
    log({ event: "intelligence.unrouted", reason: lookup.kind });
    return { status: "unrouted", recorded: 0 };
  }
  const reading = readSupervisionResults(body);
  for (const entry of reading.unparsed) {
    const result = operatorResultsOf(body).find((candidate) => isRecord(candidate) && isRecord(candidate["operator"]) && (candidate["operator"]["displayName"] === entry.operatorName || candidate["operator"]["name"] === entry.operatorName));
    log({ event: "supervision.unparsed", firm: lookup.firm, operator_name: entry.operatorName, reason: entry.reason, structure: describeStructure(isRecord(result) ? result["result"] : null) });
  }
  const eventKey = await eventKeyOf(rawBody);
  let recorded = 0;
  for (const flag of flagsFromResults(reading.results)) {
    try {
      const answer = await lookup.recordFlag({ ...flag, conversationId, eventKey });
      if (answer === "recorded") recorded += 1;
      log({ event: "supervision.flagged", firm: lookup.firm, rule: flag.rule, severity: flag.severity, answer });
    } catch (error) {
      log({ event: "supervision.flag_failed", firm: lookup.firm, rule: flag.rule, error: error instanceof Error ? error.message.slice(0, 120) : "unknown" });
    }
  }
  return { status: "routed", recorded };
};

/** The body as text, or null as soon as it passes the limit, so an oversized body is never held whole. */
const readWithin = async (request: Request, limit: number): Promise<string | null> => {
  const reader = request.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
    total += chunk.value.byteLength;
    if (total > limit) {
      await reader.cancel();
      return null;
    }
    chunks.push(chunk.value);
  }
  const bytes = new Uint8Array(total);
  chunks.reduce((offset, part) => (bytes.set(part, offset), offset + part.byteLength), 0);
  return new TextDecoder().decode(bytes);
};

export const handleIntelligenceWebhook = async (
  request: Request,
  dependencies: WebhookDependencies,
  waitUntil: (work: Promise<unknown>) => void,
): Promise<Response> => {
  if (request.method !== "POST") return json({ error: "method not allowed" }, 405);
  const rawBody = await readWithin(request, MAX_BODY_BYTES);
  if (rawBody === null) return json({ error: "request body too large" }, 413);

  const verdict = await verifyTwilioSignature(dependencies.signing, { url: request.url, rawBody, headers: request.headers });
  dependencies.log({ event: "webhook.signature", outcome: verdict.accepted ? "accepted" : "refused", secret: verdict.secret, reason: verdict.reason });
  if (!verdict.accepted) return json({ error: "forbidden" }, 403);

  let body: unknown;
  try {
    body = JSON.parse(rawBody) as unknown;
  } catch {
    dependencies.log({ event: "intelligence.unrouted", reason: "not_json" });
    return json({ status: "accepted" }, 200);
  }
  waitUntil(raiseFlags(dependencies, body, rawBody));
  return json({ status: "accepted" }, 200);
};
