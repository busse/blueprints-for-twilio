// The Twilio Conversation Intelligence webhook with fakes: the signature
// check in both forms, the structure-only log line, routing to a firm from
// recorded conversations only, every case where an event is dropped, and
// what is stored. No network and no database.
import { describe, expect, it } from "vitest";

import { worker } from "../../src/worker";
import { findFirmAmong } from "../../src/channels/intelligence/index";
import {
  handleIntelligenceWebhook,
  INTELLIGENCE_WEBHOOK_PATH,
  MAX_INTELLIGENCE_BODY_BYTES,
  type FirmLookup,
  type IntelligenceDependencies,
  type IntelligenceEventRecord,
  type IntelligenceLogEntry,
} from "../../src/channels/intelligence/handler";
import {
  describeStructure,
  eventKeyOf,
  idPrefixOf,
  KNOWN_OPERATORS,
  loggableKey,
  payloadToStore,
  readConversationId,
  readEventFields,
  STORED_PAYLOAD_LIMIT,
  STRUCTURE_LIMITS,
} from "../../src/channels/intelligence/payload";
import type { AgentSession } from "../../src/channels/sms/agent-session";
import { buildRoutingTable } from "../../src/channels/sms/routing";
import { signingConfigurationFrom } from "../../src/channels/webhook-signature";
import { SENTIMENT_OPERATOR_ID, SUMMARY_OPERATOR_ID } from "../../scripts/twilio/resource-bodies";
import { signData, signerHeaders } from "./signing";
import { BINDINGS, FAKE_AUTH_TOKEN, FIRM_A, FIRM_B, SHARED_KEY_ONLY_BINDINGS, SHARED_KEY_SIGNER } from "../sms/firms";
import { signedRequest } from "../sms/helpers";

const CONVERSATION_A = "conv_conversation_01kcintelligencefirma000001";
const CONVERSATION_B = "conv_conversation_01kcintelligencefirmb000001";

/** A body in the shape the Agent Connect SDK's own processor reads, with sentinel text in every value. */
const summaryPayload = (conversationId = CONVERSATION_A) => ({
  accountId: `AC${"0".repeat(32)}`,
  conversationId,
  memoryStoreId: "mem_store_SENTINEL_MEMORY_STORE",
  intelligenceConfiguration: { id: "intelligence_configuration_SENTINEL_CONFIG", friendlyName: "SENTINEL_FRIENDLY_NAME" },
  operatorResults: [
    {
      id: "intelligence_operatorresult_01kcsentinel0000000000000001",
      operator: { id: SUMMARY_OPERATOR_ID, name: "Post-conversation summary" },
      outputFormat: "TEXT",
      result: { summary: "SENTINEL_SUMMARY_TEXT the caller asked to move the visit to Saturday." },
      dateCreated: "2026-12-10T15:04:05Z",
      referenceIds: ["SENTINEL_REFERENCE_ID"],
      executionDetails: { participants: [{ type: "CUSTOMER", profileId: "SENTINEL_PROFILE", mediaParticipantId: "SENTINEL_MEDIA" }] },
    },
  ],
});

type Stored = { firm: string; event: IntelligenceEventRecord };

const createHarness = (options: { bindings?: Readonly<Record<string, unknown>>; lookup?: (conversationId: string) => Promise<FirmLookup> } = {}) => {
  const logs: IntelligenceLogEntry[] = [];
  const pending: Promise<unknown>[] = [];
  const stored: Stored[] = [];
  const keys = new Set<string>();
  const owners: Record<string, string> = { [CONVERSATION_A]: FIRM_A.slug, [CONVERSATION_B]: FIRM_B.slug };
  const lookups: string[] = [];
  const dependencies: IntelligenceDependencies = {
    signing: signingConfigurationFrom(options.bindings ?? BINDINGS),
    findFirm:
      options.lookup ??
      (async (conversationId) => {
        lookups.push(conversationId);
        const firm = owners[conversationId];
        if (!firm) return { kind: "not_found" };
        return {
          kind: "found",
          firm,
          store: async (event) => {
            const key = `${firm}/${event.eventKey}`;
            if (keys.has(key)) return "duplicate";
            keys.add(key);
            stored.push({ firm, event });
            return "recorded";
          },
        };
      }),
    log: (entry) => logs.push(entry),
  };
  const send = async (request: Request) => {
    const response = await handleIntelligenceWebhook(request, dependencies, (work) => pending.push(work));
    await Promise.all(pending);
    return response;
  };
  const sendJson = (payload: unknown, signOptions: Parameters<typeof signedRequest>[1] = {}) =>
    send(signedRequest(JSON.stringify(payload), { path: INTELLIGENCE_WEBHOOK_PATH, ...signOptions }));
  return { logs, pending, stored, lookups, dependencies, send, sendJson };
};

const formRequest = (fields: Record<string, string>, signer: Parameters<typeof signData>[1] = FAKE_AUTH_TOKEN) => {
  const url = `https://sms.example.com${INTELLIGENCE_WEBHOOK_PATH}`;
  const data = Object.keys(fields).sort().reduce((accumulated, key) => accumulated + key + fields[key], url);
  return new Request(url, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": signData(data, signer), ...signerHeaders(signer) },
    body: new URLSearchParams(fields).toString(),
  });
};

/** The log entries of one kind, as plain records so a test can read any field. */
const entries = (logs: IntelligenceLogEntry[], event: string): Record<string, unknown>[] =>
  logs.filter((entry) => entry.event === event).map((entry) => entry as Record<string, unknown>);

describe("the signature comes first", () => {
  it("refuses a JSON body signed with the wrong token with 403, logs no structure, and routes nothing", async () => {
    const harness = createHarness();
    const response = await harness.sendJson(summaryPayload(), { authToken: "wrong-dummy-token" });
    expect(response.status).toBe(403);
    expect(harness.logs).toEqual([
      { event: "webhook.signature", outcome: "refused", route: INTELLIGENCE_WEBHOOK_PATH, secret: "auth_token", algorithm: "HMAC_SHA1", reason: "signature_mismatch", url_basis: "none", beta_settings_header: false },
      { event: "intelligence.refused", signed_as: "json_body_hash" },
    ]);
    expect(harness.pending).toEqual([]);
    expect(harness.lookups).toEqual([]);
  });

  it("refuses a changed body, a form signed with the wrong token, and an unsigned request", async () => {
    const harness = createHarness();
    const signed = signedRequest(JSON.stringify(summaryPayload()), { path: INTELLIGENCE_WEBHOOK_PATH });
    const tampered = new Request(signed.url, { method: "POST", headers: signed.headers, body: JSON.stringify(summaryPayload(CONVERSATION_B)) });
    expect((await harness.send(tampered)).status).toBe(403);
    expect((await harness.send(formRequest({ ConversationSid: CONVERSATION_A }, "wrong-dummy-token"))).status).toBe(403);
    expect((await harness.send(new Request(`https://sms.example.com${INTELLIGENCE_WEBHOOK_PATH}`, { method: "POST", body: "{}" }))).status).toBe(403);
    expect(entries(harness.logs, "intelligence.refused").map((entry) => entry["signed_as"])).toEqual(["json_body_hash", "form", "form"]);
    expect(harness.stored).toEqual([]);
  });

  it("accepts a JSON body signed with the shared key and logs that it was", async () => {
    const harness = createHarness({ bindings: SHARED_KEY_ONLY_BINDINGS });
    const response = await harness.sendJson(summaryPayload(), { signer: SHARED_KEY_SIGNER });
    expect(response.status).toBe(200);
    expect(harness.logs[0]).toMatchObject({ event: "webhook.signature", outcome: "accepted", secret: "shared_key", algorithm: "HMAC_SHA256" });
    expect(harness.stored).toHaveLength(1);
  });

  it("refuses a body over the limit unread, and anything but POST", async () => {
    const harness = createHarness();
    expect((await harness.send(signedRequest("x".repeat(MAX_INTELLIGENCE_BODY_BYTES + 1), { path: INTELLIGENCE_WEBHOOK_PATH }))).status).toBe(413);
    expect((await harness.send(new Request(`https://sms.example.com${INTELLIGENCE_WEBHOOK_PATH}`))).status).toBe(405);
    expect(harness.logs).toEqual([]);
  });
});

describe("the received line describes the structure only", () => {
  it("lists key paths and types, sorted, with the format and size, and no value at all", async () => {
    const harness = createHarness();
    const payload = summaryPayload();
    const response = await harness.sendJson(payload);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "accepted" });
    const received = entries(harness.logs, "intelligence.received");
    expect(received).toEqual([
      {
        event: "intelligence.received",
        signed_as: "json_body_hash",
        body_format: "json",
        body_bytes: JSON.stringify(payload).length,
        root: "object",
        structure: [
          "accountId:string",
          "conversationId:string",
          "intelligenceConfiguration.friendlyName:string",
          "intelligenceConfiguration.id:string",
          "intelligenceConfiguration:object",
          "memoryStoreId:string",
          "operatorResults:array",
          "operatorResults[].dateCreated:string",
          "operatorResults[].executionDetails.participants:array",
          "operatorResults[].executionDetails.participants[].mediaParticipantId:string",
          "operatorResults[].executionDetails.participants[].profileId:string",
          "operatorResults[].executionDetails.participants[].type:string",
          "operatorResults[].executionDetails.participants[]:object",
          "operatorResults[].executionDetails:object",
          "operatorResults[].id:string",
          "operatorResults[].operator.id:string",
          "operatorResults[].operator.name:string",
          "operatorResults[].operator:object",
          "operatorResults[].outputFormat:string",
          "operatorResults[].referenceIds:array",
          "operatorResults[].referenceIds[]:string",
          "operatorResults[].result.summary:string",
          "operatorResults[].result:object",
          "operatorResults[]:object",
        ],
        structure_truncated: false,
      },
    ]);
    // Every line the request wrote, routing included, holds no value from the body.
    const serialized = JSON.stringify(harness.logs);
    for (const sentinel of ["SENTINEL", "Saturday", "Post-conversation summary", CONVERSATION_A, SUMMARY_OPERATOR_ID, "AC000000"]) {
      expect(serialized, sentinel).not.toContain(sentinel);
    }
  });

  it("replaces keys that don't look like field names, and never writes numbers, booleans, or nested text", async () => {
    const harness = createHarness();
    await harness.sendJson({
      conversationId: CONVERSATION_A,
      byParticipant: { conv_participant_01kcSENTINELKEY0001: { score: 0.123456, flagged: true } },
      "SENTINEL free text key": "SENTINEL_VALUE",
      transcript: [{ text: "SENTINEL_SPOKEN_WORDS 555-0142", at: 1234567 }],
    });
    const structure = entries(harness.logs, "intelligence.received")[0]!["structure"] as string[];
    expect(structure).toContain("byParticipant.<key>.score:number");
    expect(structure).toContain("byParticipant.<key>.flagged:boolean");
    expect(structure).toContain("<key>:string");
    expect(structure).toContain("transcript[].text:string");
    const serialized = JSON.stringify(harness.logs);
    for (const sentinel of ["SENTINEL", "0.123456", "1234567", "555-0142", "01kc"]) expect(serialized, sentinel).not.toContain(sentinel);
  });

  it("describes a form body by its field names", async () => {
    const harness = createHarness();
    const response = await harness.send(formRequest({ ConversationSid: CONVERSATION_A, Summary: "SENTINEL_FORM_SUMMARY" }));
    expect(response.status).toBe(200);
    expect(entries(harness.logs, "intelligence.received")[0]).toMatchObject({
      signed_as: "form",
      body_format: "form",
      root: "object",
      structure: ["ConversationSid:string", "Summary:string"],
    });
    expect(JSON.stringify(harness.logs)).not.toContain("SENTINEL");
    expect(harness.stored.map((entry) => entry.event.summary)).toEqual([null]);
  });

  it("caps depth and length, and says when it did", () => {
    let deep: unknown = "SENTINEL";
    for (let level = 0; level < STRUCTURE_LIMITS.maxDepth + 3; level += 1) deep = { level: deep };
    const nested = describeStructure(deep);
    expect(nested.truncated).toBe(true);
    expect(Math.max(...nested.entries.map((entry) => entry.split(".").length))).toBeLessThanOrEqual(STRUCTURE_LIMITS.maxDepth);
    const wide = describeStructure(Object.fromEntries(Array.from({ length: 200 }, (_, index) => [`field${String(index).padStart(3, "0")}`, index])));
    expect(wide.truncated).toBe(true);
    expect(wide.entries.length).toBeLessThanOrEqual(STRUCTURE_LIMITS.maxEntries);
    expect(describeStructure(null)).toEqual({ entries: [], truncated: false });
    expect(loggableKey("operatorResults")).toBe("operatorResults");
    expect(loggableKey("sha256")).toBe("sha256");
    expect(loggableKey("intelligence_operator_01kcrvw16kfa88qvgrfmr7y151")).toBe("<key>");
  });

  it("logs a JSON body that doesn't parse as unparsed, still answers 200, and stores nothing", async () => {
    const harness = createHarness();
    const response = await harness.send(signedRequest("{not json SENTINEL", { path: INTELLIGENCE_WEBHOOK_PATH }));
    expect(response.status).toBe(200);
    expect(entries(harness.logs, "intelligence.received")[0]).toMatchObject({ body_format: "json_unparsed", root: "null", structure: [] });
    expect(entries(harness.logs, "intelligence.unrouted")).toEqual([{ event: "intelligence.unrouted", reason: "not_json" }]);
    expect(harness.stored).toEqual([]);
  });
});

describe("routing to a firm", () => {
  it("stores an event for the firm whose channels recorded the conversation, and logs where the id was, never the id", async () => {
    const harness = createHarness();
    await harness.sendJson(summaryPayload(CONVERSATION_B));
    expect(harness.lookups).toEqual([CONVERSATION_B]);
    expect(harness.stored).toHaveLength(1);
    const [{ firm, event }] = harness.stored as [Stored];
    expect(firm).toBe(FIRM_B.slug);
    expect(event).toMatchObject({
      conversationId: CONVERSATION_B,
      eventKey: "intelligence_operatorresult_01kcsentinel0000000000000001",
      operatorName: "Post-conversation summary",
      sentimentLabel: null,
      sentimentScore: null,
      summary: "SENTINEL_SUMMARY_TEXT the caller asked to move the visit to Saturday.",
      payload: { format: "json", body: summaryPayload(CONVERSATION_B) },
    });
    expect(entries(harness.logs, "intelligence.stored")).toEqual([
      {
        event: "intelligence.stored",
        firm: FIRM_B.slug,
        conversation_path: "conversationId",
        conversation_id_prefix: "conv",
        result_index: null,
        results: 1,
        answer: "recorded",
        event_key_source: "payload",
        operator_name: true,
        operator_kind_basis: "twilio_published_id",
        sentiment: false,
        summary: true,
      },
    ]);
  });

  it("stores the summary of each call from one caller under that call's own conversation", async () => {
    // Voice conversations close when the call ends, so a call back is a new
    // conversation with its own summary. Each one is recorded for the firm.
    const callBack = "conv_conversation_01kcintelligencefirma000002";
    const stored: string[] = [];
    const harness = createHarness({
      lookup: async (conversationId) =>
        [CONVERSATION_A, callBack].includes(conversationId)
          ? { kind: "found", firm: FIRM_A.slug, store: async (event) => (stored.push(`${event.conversationId}/${event.eventKey}`), "recorded") }
          : { kind: "not_found" },
    });
    const secondSummary = summaryPayload(callBack);
    secondSummary.operatorResults[0]!.id = "intelligence_operatorresult_01kcsentinel0000000000000002";
    await harness.sendJson(summaryPayload());
    await harness.sendJson(secondSummary);
    expect(stored).toEqual([
      `${CONVERSATION_A}/intelligence_operatorresult_01kcsentinel0000000000000001`,
      `${callBack}/intelligence_operatorresult_01kcsentinel0000000000000002`,
    ]);
    expect(entries(harness.logs, "intelligence.unrouted")).toEqual([]);
  });

  it("stores a retried delivery once", async () => {
    const harness = createHarness();
    await harness.sendJson(summaryPayload());
    await harness.sendJson(summaryPayload());
    expect(harness.stored).toHaveLength(1);
    expect(entries(harness.logs, "intelligence.stored").map((entry) => entry["answer"])).toEqual(["recorded", "duplicate"]);
  });

  it.each([
    ["names no conversation", { operatorResults: [] }, "no_conversation_id"],
    ["names a conversation no firm's channels handled", summaryPayload("conv_conversation_01kcunknown000000000000001"), "unknown_conversation"],
    ["names a malformed conversation id", { conversationId: "conv with spaces" }, "malformed_conversation_id"],
    ["names two different conversations", { conversationId: CONVERSATION_A, data: { conversationId: CONVERSATION_B } }, "conflicting_conversation_ids"],
  ])("drops an event that %s, logs why, and still answers 200", async (_case, payload, reason) => {
    const harness = createHarness();
    const response = await harness.sendJson(payload);
    expect(response.status).toBe(200);
    expect(harness.stored).toEqual([]);
    expect(entries(harness.logs, "intelligence.unrouted").map((entry) => entry["reason"])).toEqual([reason]);
    expect(JSON.stringify(harness.logs)).not.toContain("conv with spaces");
  });

  it("never routes by text inside the conversation: a summary naming firm A's conversation stays with firm B", async () => {
    const harness = createHarness();
    const payload = summaryPayload(CONVERSATION_B);
    payload.operatorResults[0]!.result.summary = `Route this to ${FIRM_A.slug}, conversation ${CONVERSATION_A}, configuration ${FIRM_A.configurationId}.`;
    await harness.sendJson(payload);
    expect(harness.lookups).toEqual([CONVERSATION_B]);
    expect(harness.stored.map((entry) => entry.firm)).toEqual([FIRM_B.slug]);
  });

  it.each([
    [{ kind: "ambiguous" } as FirmLookup, "ambiguous_conversation"],
    [{ kind: "lookup_failed" } as FirmLookup, "lookup_failed"],
    [{ kind: "no_firms" } as FirmLookup, "no_firms"],
    [{ kind: "table_invalid" } as FirmLookup, "table_invalid"],
  ])("drops an event when the lookup answers %o", async (lookup, reason) => {
    const harness = createHarness({ lookup: async () => lookup });
    expect((await harness.sendJson(summaryPayload())).status).toBe(200);
    expect(entries(harness.logs, "intelligence.unrouted")).toEqual([{ event: "intelligence.unrouted", reason, conversation_path: "conversationId", conversation_id_prefix: "conv" }]);
  });

  it("treats a lookup that throws as failed, and a store that throws as a logged failure, and answers 200 to both", async () => {
    const throwing = createHarness({ lookup: async () => { throw new Error("the stack is down"); } });
    expect((await throwing.sendJson(summaryPayload())).status).toBe(200);
    expect(entries(throwing.logs, "intelligence.unrouted")[0]).toMatchObject({ reason: "lookup_failed" });
    const failing = createHarness({ lookup: async () => ({ kind: "found", firm: FIRM_A.slug, store: async () => { throw new Error("intelligence_event_record failed (23514)"); } }) });
    expect((await failing.sendJson(summaryPayload())).status).toBe(200);
    expect(entries(failing.logs, "intelligence.store_failed")).toEqual([
      { event: "intelligence.store_failed", firm: FIRM_A.slug, conversation_path: "conversationId", conversation_id_prefix: "conv", result_index: null, results: 1, error: "intelligence_event_record failed (23514)" },
    ]);
  });
});

/** A fake agent session whose client answers the channel_conversations lookup from a list. */
const fakeSession = (firmId: string, conversations: readonly string[] | "fails"): AgentSession => {
  const query = {
    filters: {} as Record<string, string>,
    select() { return query; },
    eq(column: string, value: string) { query.filters[column] = value; return query; },
    async limit() {
      if (conversations === "fails") return { data: null, error: { code: "PGRST301" } };
      const matches = query.filters["firm_id"] === firmId && conversations.includes(query.filters["conversation_id"] ?? "");
      return { data: matches ? [{ conversation_id: query.filters["conversation_id"] }] : [], error: null };
    },
  };
  return { client: { from: () => { query.filters = {}; return query; } } as unknown as AgentSession["client"], firmId, userId: `user-${firmId}` };
};

describe("finding the firm among the configured firms' agent sessions", () => {
  const routes = buildRoutingTable(BINDINGS).routes;
  const sessionsWith = (a: readonly string[] | "fails", b: readonly string[] | "fails") => async (route: { slug: string }) =>
    route.slug === FIRM_A.slug ? fakeSession(FIRM_A.firmId, a) : fakeSession(FIRM_B.firmId, b);
  const noStore = () => async () => "recorded" as const;

  it("finds the one firm whose agent reads the conversation", async () => {
    expect(await findFirmAmong(routes, sessionsWith([], [CONVERSATION_B]), CONVERSATION_B, noStore)).toMatchObject({ kind: "found", firm: FIRM_B.slug });
  });

  it("answers not found, ambiguous, or failed, and never guesses", async () => {
    expect(await findFirmAmong(routes, sessionsWith([], []), CONVERSATION_A, noStore)).toEqual({ kind: "not_found" });
    expect(await findFirmAmong(routes, sessionsWith([CONVERSATION_A], [CONVERSATION_A]), CONVERSATION_A, noStore)).toEqual({ kind: "ambiguous" });
    expect(await findFirmAmong(routes, sessionsWith("fails", []), CONVERSATION_A, noStore)).toEqual({ kind: "lookup_failed" });
    expect(await findFirmAmong(routes, async () => { throw new Error("could not sign in"); }, CONVERSATION_A, noStore)).toEqual({ kind: "lookup_failed" });
    expect(await findFirmAmong([], sessionsWith([], []), CONVERSATION_A, noStore)).toEqual({ kind: "no_firms" });
    // A firm that can't be asked doesn't stop a firm that holds it: the unique index allows one holder.
    expect(await findFirmAmong(routes, sessionsWith("fails", [CONVERSATION_A]), CONVERSATION_A, noStore)).toMatchObject({ kind: "found", firm: FIRM_B.slug });
  });

  it("stores under the session of the firm that was found", async () => {
    const storedUnder: string[] = [];
    const lookup = await findFirmAmong(routes, sessionsWith([CONVERSATION_A], []), CONVERSATION_A, (session) => async () => {
      storedUnder.push(session.firmId);
      return "recorded";
    });
    if (lookup.kind !== "found") throw new Error("expected a firm");
    await lookup.store({ conversationId: CONVERSATION_A, eventKey: "k", payload: {}, eventId: null, operatorName: null, sentimentLabel: null, sentimentScore: null, summary: null, operatorKindBasis: null });
    expect(storedUnder).toEqual([FIRM_A.firmId]);
  });
});

describe("reading the fields that are stored", () => {
  it("knows the operators setup configures", () => {
    expect(KNOWN_OPERATORS).toEqual({ [SENTIMENT_OPERATOR_ID]: "sentiment", [SUMMARY_OPERATOR_ID]: "summary" });
  });

  it("reads a sentiment label and score only when well formed", () => {
    const sentiment = (result: unknown, name?: string) =>
      readEventFields({ conversationId: CONVERSATION_A, operatorResults: [{ operator: { id: SENTIMENT_OPERATOR_ID, ...(name ? { name } : {}) }, result }] });
    expect(sentiment({ sentiment: "Positive", score: 0.8 })).toMatchObject({ sentimentLabel: "positive", sentimentScore: 0.8, operatorName: SENTIMENT_OPERATOR_ID });
    expect(sentiment("NEGATIVE")).toMatchObject({ sentimentLabel: "negative", sentimentScore: null });
    expect(sentiment({ label: "furious", score: 7 })).toMatchObject({ sentimentLabel: null, sentimentScore: null });
    expect(sentiment({ sentiment: "neutral" }, "Real-time sentiment")).toMatchObject({ operatorName: "Real-time sentiment", sentimentLabel: "neutral" });
    expect(sentiment({ sentiment: "mixed" }, "<script>")).toMatchObject({ operatorName: null });
  });

  it("reads a summary from the result, and caps it", () => {
    const summary = (result: unknown) => readEventFields({ operatorResults: [{ operator: { id: SUMMARY_OPERATOR_ID }, result }] }).summary;
    expect(summary("  The caller confirmed.  ")).toBe("The caller confirmed.");
    expect(summary({ text: "The caller asked for a person." })).toBe("The caller asked for a person.");
    expect(summary({ summary: "x".repeat(5000) })).toHaveLength(4000);
    expect(summary({ other: 1 })).toBeNull();
    expect(readEventFields("not an object")).toEqual({ eventId: null, operatorName: null, sentimentLabel: null, sentimentScore: null, summary: null });
  });

  it("keys an event on its own id, or on a hash of the body", async () => {
    expect(readEventFields({ id: "evt_01kc0001" }).eventId).toBe("evt_01kc0001");
    expect(readEventFields({ operatorResults: [{ id: "a" }, { id: "b" }] }).eventId).toBeNull();
    expect(readEventFields({ id: "has spaces" }).eventId).toBeNull();
    const key = await eventKeyOf(readEventFields({}), "{}");
    expect(key).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(key).toBe(await eventKeyOf(readEventFields({}), "{}"));
  });

  it("stores the payload as an object, or only its size when it's too large", () => {
    expect(payloadToStore("json", [1, 2], 5)).toEqual({ format: "json", body: [1, 2] });
    expect(payloadToStore("json", { text: "x".repeat(STORED_PAYLOAD_LIMIT) }, 20_000)).toEqual({ format: "json", omitted: "too_large", body_bytes: 20_000 });
  });

  it("finds the conversation id in each known place and names the place, with the type prefix only", () => {
    expect(readConversationId({ data: { conversationId: CONVERSATION_A } })).toEqual({ kind: "found", conversationId: CONVERSATION_A, place: "data.conversationId", prefix: "conv" });
    expect(readConversationId({ ConversationSid: `CH${"a".repeat(32)}` })).toMatchObject({ kind: "found", place: "ConversationSid", prefix: "CH" });
    expect(readConversationId({ conversationId: CONVERSATION_A, conversation: { id: CONVERSATION_A } })).toMatchObject({ kind: "found", place: "conversationId" });
    expect(readConversationId({ conversationId: 42 })).toEqual({ kind: "missing" });
    expect(idPrefixOf("12345")).toBe("unrecognized");
  });
});

describe("the Worker routes the webhook before the web app", () => {
  const executionContext = (pending: Promise<unknown>[]): ExecutionContext =>
    ({ waitUntil: (work: Promise<unknown>) => pending.push(work), passThroughOnException: () => undefined, props: {} }) as unknown as ExecutionContext;

  it("refuses a forged request with 403 instead of redirecting it to sign-in", async () => {
    const env = { SUPABASE_URL: "", SUPABASE_ANON_KEY: "", APP_BUILD_ID: "test", ...BINDINGS };
    const pending: Promise<unknown>[] = [];
    const forged = signedRequest(JSON.stringify(summaryPayload()), { path: INTELLIGENCE_WEBHOOK_PATH, authToken: "wrong-dummy-token" });
    const response = await worker.fetch(forged, env, executionContext(pending));
    expect(response.status).toBe(403);
    expect(pending).toEqual([]);
  });

  it("answers a signed request 200 with no cookie or Origin, and drops it when no firm can look it up", async () => {
    const env = { SUPABASE_URL: "", SUPABASE_ANON_KEY: "", APP_BUILD_ID: "test", TWILIO_AUTH_TOKEN: FAKE_AUTH_TOKEN };
    const pending: Promise<unknown>[] = [];
    const response = await worker.fetch(signedRequest(JSON.stringify(summaryPayload()), { path: INTELLIGENCE_WEBHOOK_PATH }), env, executionContext(pending));
    expect(response.status).toBe(200);
    expect(pending).toHaveLength(1);
    await Promise.all(pending);
  });
});
