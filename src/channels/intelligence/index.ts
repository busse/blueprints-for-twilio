// The Conversation Intelligence webhook's production wiring. src/worker.ts
// sends POST /intelligence-webhook here before the web app sees it, so the
// cookie session, the same-origin check, and the form body limits never
// apply. Its authorization is the Twilio signature, and it has its own body
// limit.
//
// Bindings this reads: the signing values (as the SMS channel), the firms'
// routing keys (TWILIO_PHONE_NUMBER_<FIRM> and
// TWILIO_CONVERSATION_CONFIGURATION_ID_<FIRM>, only to list the firms),
// AGENT_ACCOUNT_EMAIL_<FIRM> and AGENT_ACCOUNT_PASSWORD_<FIRM>, and
// SUPABASE_URL and SUPABASE_ANON_KEY, and the TWILIO_SUPERVISION_OPERATOR_*
// ids, to tell the operators the app created from ones it assumes are
// custom. It never reads the service-role key.
//
// Finding the firm: one Conversation Intelligence configuration is shared by
// every firm, so the firm comes from channel_conversations alone. The
// lookup signs in as each configured firm's agent account (sessions are
// cached per isolate, as the SMS channel's are) and reads that firm's own
// rows for the conversation id, through row-level security. The firm whose
// agent finds it is the firm, and the event is stored under that agent's
// session. A unique index keeps a conversation id in at most one firm.

import { agentCredentialsFor, createAgentSessionCache, type AgentSession, type AgentSessionCache } from "../sms/agent-session";
import { buildRoutingTable, type FirmRoute } from "../sms/routing";
import { createSigningConfigurationLogger, signingConfigurationFrom } from "../webhook-signature";
import {
  handleIntelligenceWebhook,
  type FirmLookup,
  type FlagRecord,
  type IntelligenceDependencies,
  type IntelligenceEventRecord,
  type IntelligenceLogEntry,
} from "./handler";
import { createdOperatorIdsOf } from "../../domain/operator-characters";

export { INTELLIGENCE_WEBHOOK_PATH } from "./handler";

type Bindings = Readonly<Record<string, unknown>>;

const text = (bindings: Bindings, key: string): string => {
  const value = bindings[key];
  return typeof value === "string" ? value : "";
};

/** One configuration line per isolate, in the Worker's logs. */
const logSigningConfigurationOnce = createSigningConfigurationLogger({ info: (line) => console.log(line), error: (line) => console.error(line) });

const ERROR_EVENTS = new Set<IntelligenceLogEntry["event"]>(["intelligence.store_failed", "supervision.flag_failed"]);

/** JSON lines in the Worker's logs. Entries never hold a value from the body, a number, or a credential. */
export const logIntelligenceEntry = (entry: IntelligenceLogEntry): void => {
  const line = JSON.stringify(entry);
  if (ERROR_EVENTS.has(entry.event)) console.error(line);
  else console.log(line);
};

/** Stores one event under the firm's agent session. The database code only on failure, never the arguments. */
export const storeUnder = (session: AgentSession) => async (event: IntelligenceEventRecord): Promise<"recorded" | "duplicate"> => {
  const { data, error } = await session.client.rpc("intelligence_event_record", {
    p_firm_id: session.firmId,
    p_conversation_id: event.conversationId,
    p_event_key: event.eventKey,
    p_operator_name: event.operatorName,
    p_sentiment_label: event.sentimentLabel,
    p_sentiment_score: event.sentimentScore,
    p_summary: event.summary,
    p_payload: event.payload,
    p_operator_kind_basis: event.operatorKindBasis,
  });
  if (error) throw new Error(`intelligence_event_record failed (${error.code ?? "unknown"})`);
  if (data === "recorded" || data === "duplicate") return data;
  throw new Error("intelligence_event_record returned an unknown answer");
};

/**
 * Records one supervision flag under the firm's agent session. The result
 * object holds enums, booleans, and numbers only (src/supervision/flags.ts).
 * The database code only on failure, never the arguments.
 */
export const flagUnder = (session: AgentSession) => async (flag: FlagRecord): Promise<"recorded" | "duplicate"> => {
  const { data, error } = await session.client.rpc("supervision_flag_record", {
    p_firm_id: session.firmId,
    p_conversation_id: flag.conversationId,
    p_event_key: flag.eventKey,
    p_rule: flag.rule,
    p_operator_name: flag.operatorName,
    p_operator_result: flag.operatorResult,
    p_severity: flag.severity,
  });
  if (error) throw new Error(`supervision_flag_record failed (${error.code ?? "unknown"})`);
  if (data === "recorded" || data === "duplicate") return data;
  throw new Error("supervision_flag_record returned an unknown answer");
};

/** Whether this firm's agent session reads the conversation in channel_conversations. */
const holdsConversation = async (session: AgentSession, conversationId: string): Promise<boolean> => {
  const { data, error } = await session.client
    .from("channel_conversations")
    .select("conversation_id")
    .eq("firm_id", session.firmId)
    .eq("conversation_id", conversationId)
    .limit(1);
  if (error) throw new Error(`channel_conversations could not be read (${error.code ?? "unknown"})`);
  return (data ?? []).length > 0;
};

/**
 * Finds the firm by asking every configured firm's agent session. Pure
 * over its arguments, so the tests can pass in-memory sessions.
 */
export const findFirmAmong = async (
  routes: readonly FirmRoute[],
  sessionFor: (route: FirmRoute) => Promise<AgentSession>,
  conversationId: string,
  storeFor: (session: AgentSession) => (event: IntelligenceEventRecord) => Promise<"recorded" | "duplicate"> = storeUnder,
  flagFor: (session: AgentSession) => (flag: FlagRecord) => Promise<"recorded" | "duplicate"> = flagUnder,
): Promise<FirmLookup> => {
  if (routes.length === 0) return { kind: "no_firms" };
  const answers = await Promise.allSettled(
    routes.map(async (route) => {
      const session = await sessionFor(route);
      return { route, session, holds: await holdsConversation(session, conversationId) };
    }),
  );
  const holders = answers.flatMap((answer) => (answer.status === "fulfilled" && answer.value.holds ? [answer.value] : []));
  const failures = answers.filter((answer) => answer.status === "rejected").length;
  if (holders.length > 1) return { kind: "ambiguous" };
  const [holder] = holders;
  if (holder) return { kind: "found", firm: holder.route.slug, store: storeFor(holder.session), recordFlag: flagFor(holder.session) };
  return { kind: failures > 0 ? "lookup_failed" : "not_found" };
};

let sessions: AgentSessionCache | null = null;

/** The production dependencies. Building them does no I/O and reads no secret beyond the signing values. */
export const intelligenceDependencies = (bindings: Bindings): IntelligenceDependencies => ({
  signing: signingConfigurationFrom(bindings),
  findFirm: async (conversationId) => {
    const table = buildRoutingTable(bindings);
    if (table.problems.length > 0) return { kind: "table_invalid" };
    const supabaseUrl = text(bindings, "SUPABASE_URL");
    const anonKey = text(bindings, "SUPABASE_ANON_KEY");
    if (!supabaseUrl || !anonKey) return { kind: "lookup_failed" };
    sessions ??= createAgentSessionCache({ supabaseUrl, anonKey });
    const cache = sessions;
    const routes = table.routes.filter((route) => agentCredentialsFor(bindings, route) !== null);
    return findFirmAmong(routes, (route) => {
      const credentials = agentCredentialsFor(bindings, route);
      if (!credentials) throw new Error("the agent credentials are not configured");
      return cache.sessionFor(route, credentials);
    }, conversationId);
  },
  log: logIntelligenceEntry,
  createdOperatorIds: createdOperatorIdsOf(bindings),
});

export const handleIntelligenceRequest = (request: Request, bindings: Bindings, executionContext: ExecutionContext): Promise<Response> => {
  const dependencies = intelligenceDependencies(bindings);
  logSigningConfigurationOnce(dependencies.signing);
  return handleIntelligenceWebhook(request, dependencies, (work) => executionContext.waitUntil(work));
};
