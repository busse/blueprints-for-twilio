// The voice channel's production wiring. src/worker.ts sends the voice
// routes here before the web app sees them, and its CallSessionObject class
// builds each call's session from callSessionDependencies.
//
// Bindings this reads (see .env.example and docs/voice-channel.md):
//   SUPABASE_URL, SUPABASE_ANON_KEY
//   TWILIO_ACCOUNT_SID, TWILIO_API_KEY, TWILIO_API_SECRET
//   TWILIO_WEBHOOK_SIGNING_KEY_ID, TWILIO_WEBHOOK_SIGNING_SECRET (the shared key)
//   TWILIO_AUTH_TOKEN (optional when the shared key is set)
//   TWILIO_REQUIRE_SHARED_KEY_SIGNATURE
//   TWILIO_CONVERSATION_CONFIGURATION_ID_<FIRM>, TWILIO_PHONE_NUMBER_<FIRM>
//   AGENT_ACCOUNT_EMAIL_<FIRM>, AGENT_ACCOUNT_PASSWORD_<FIRM>
//   AGENT_MODEL, ANTHROPIC_API_KEY, ANTHROPIC_MODEL
//   TAC_ANALYTICS_DISABLED
//   VOICE_DEBUG_TURNS (optional, local development only)
//   DEMO_LINE, DEMO_LINE_CLOSED, VOICE_MAX_CALL_SECONDS, and the daily caps
//     (demo-line.ts, docs/deploying.md)
//   DEMO_LINE_COUNTER (the demo line's one counter object)
//   OUTBOUND_CALLS_ENABLED (read by the reminders job, src/reminders/)
//   CALL_SESSIONS (the Durable Object namespace)
//
// These are the SMS channel's values, read with the SMS channel's helpers:
// the same routing table, the same agent session, the same model selection.
// It never reads the service-role key.

import { createSupabasePort } from "../../agent/supabase-port";
import { agentCredentialsFor, createAgentSessionCache, type AgentSessionCache } from "../sms/agent-session";
import { selectModels, type SelectedModels } from "../sms/model-selection";
import { createSupabaseRecords, recordReceiptSignals } from "../sms/records";
import { buildRoutingTable, type FirmRoute } from "../sms/routing";
import { createVoiceRuntime } from "./agent-connect";
import { callReceiptArguments } from "./call-receipt";
import { DEFAULT_CALL_TIMINGS, type CallSessionDependencies, type CallTimings, type VoiceLogEntry, type VoiceWorkspace } from "./call-session";
import { handleVoiceWebhook, type CallObject, type VoiceWebhookDependencies } from "./webhook";
import { createSigningConfigurationLogger, signingConfigurationFrom } from "../webhook-signature";
import { buildScenario, demonstrationPersonaOf } from "../../seed/scenario";
import { demoLineSettingsFrom } from "./demo-line";
import { demoLineClientOf } from "./demo-line-counter";

/** One configuration line per isolate, in the Worker's logs. */
const logSigningConfigurationOnce = createSigningConfigurationLogger({ info: (line) => console.log(line), error: (line) => console.error(line) });

export { isVoiceRoute, VOICE_ROUTES } from "./paths";
export { createCallSession, type CallSession } from "./call-session";

type Bindings = Readonly<Record<string, unknown>>;

const text = (bindings: Bindings, key: string): string => {
  const value = bindings[key];
  return typeof value === "string" ? value : "";
};

const ERROR_EVENTS = new Set<VoiceLogEntry["event"]>(["voice.turn_failed", "voice.records_failed", "voice.routing_refused", "voice.call_refused"]);

/** JSON lines in the Worker's logs. Entries never hold what a caller said, a number, or a credential. */
export const logVoiceEntry = (entry: VoiceLogEntry): void => {
  const line = JSON.stringify(entry);
  if (ERROR_EVENTS.has(entry.event)) console.error(line);
  else console.log(line);
};

/** Why a routed firm can't take a call, or null. Reads bindings only. */
export const firmProblemFor = (bindings: Bindings) => (route: FirmRoute): string | null => {
  if (!agentCredentialsFor(bindings, route)) return "agent_credentials_missing";
  if (text(bindings, "TAC_ANALYTICS_DISABLED") !== "true") return "telemetry_not_disabled";
  // The auth token isn't listed: with a shared signing key it isn't needed,
  // and the signature check has already decided whether this call is signed.
  for (const key of ["TWILIO_ACCOUNT_SID", "TWILIO_API_KEY", "TWILIO_API_SECRET", "SUPABASE_URL", "SUPABASE_ANON_KEY"]) {
    if (text(bindings, key).length === 0) return "twilio_or_database_values_missing";
  }
  try {
    selectModels(bindings);
  } catch {
    return "model_configuration";
  }
  return null;
};

/** The Worker side. Building it does no I/O and reads no secret beyond the signing secrets it checks with. */
/** The agent session for a routed firm, from the per-isolate cache. */
const sessionFor = async (bindings: Bindings, route: FirmRoute) => {
  const supabaseUrl = text(bindings, "SUPABASE_URL");
  const anonKey = text(bindings, "SUPABASE_ANON_KEY");
  if (!supabaseUrl || !anonKey) throw new Error("SUPABASE_URL and SUPABASE_ANON_KEY are required");
  const credentials = agentCredentialsFor(bindings, route);
  if (!credentials) throw new Error(`the agent credentials for ${route.slug} are not configured`);
  sessions ??= createAgentSessionCache({ supabaseUrl, anonKey });
  return sessions.sessionFor(route, credentials);
};

/** The database code of a refused call, never its arguments. */
const refusedCall = (name: string, error: { code?: string } | null): Error => new Error(`${name} failed (${error?.code ?? "unknown"})`);

/**
 * The routed firm's demonstration persona's number, from the same seed plan
 * the database is seeded and reset from, or null when the plan has no such
 * firm.
 */
export const demonstrationPhoneFor = (route: FirmRoute): string | null => {
  personaPhones ??= new Map(
    buildScenario().firms.map((firm) => {
      try {
        return [firm.slug, demonstrationPersonaOf(firm).policyholder.phone] as const;
      } catch {
        return [firm.slug, null] as const;
      }
    }),
  );
  return personaPhones.get(route.slug) ?? null;
};

/** Each firm's demonstration persona's number, built once per isolate. */
let personaPhones: Map<string, string | null> | null = null;

/** The call timings, with the longest call from VOICE_MAX_CALL_SECONDS. */
export const callTimingsFrom = (bindings: Bindings): CallTimings => ({
  ...DEFAULT_CALL_TIMINGS,
  maxCallMs: demoLineSettingsFrom(bindings).maxCallSeconds * 1000,
});

export const voiceWebhookDependencies = (
  bindings: Bindings,
  callObjects: DurableObjectNamespace | undefined,
  demoLineObjects?: DurableObjectNamespace,
): VoiceWebhookDependencies => ({
  demoLine: {
    settings: demoLineSettingsFrom(bindings),
    counter: demoLineClientOf(demoLineObjects),
    personaPhone: demonstrationPhoneFor,
  },
  signing: signingConfigurationFrom(bindings),
  accountSid: text(bindings, "TWILIO_ACCOUNT_SID"),
  routingTable: buildRoutingTable(bindings),
  firmProblem: firmProblemFor(bindings),
  callObject: (callSid): CallObject | null => {
    if (!callObjects) return null;
    const stub = callObjects.get(callObjects.idFromName(callSid));
    return { fetch: (request) => stub.fetch(request) };
  },
  log: logVoiceEntry,
  outbound: {
    recordOutcome: async (route, input) => {
      const session = await sessionFor(bindings, route);
      const { data, error } = await session.client.rpc("reminder_call_outcome", {
        p_reminder_id: input.reminderId,
        p_call_sid: input.callSid,
        p_outcome: input.outcome,
      });
      if (error) throw refusedCall("reminder_call_outcome", error);
      return String(data);
    },
    firmName: async (route) => {
      const session = await sessionFor(bindings, route);
      const firm = await session.client.from("firms").select("name").eq("id", session.firmId).single();
      if (firm.error || !firm.data) throw new Error("the firm could not be read");
      return (firm.data as { name: string }).name;
    },
  },
});

export const handleVoiceRequest = (
  request: Request,
  bindings: Bindings,
  callObjects: DurableObjectNamespace | undefined,
  demoLineObjects?: DurableObjectNamespace,
): Promise<Response> => {
  const dependencies = voiceWebhookDependencies(bindings, callObjects, demoLineObjects);
  logSigningConfigurationOnce(dependencies.signing);
  return handleVoiceWebhook(request, dependencies);
};

// Per-isolate caches, shared by the calls an isolate holds.
let sessions: AgentSessionCache | null = null;
let models: SelectedModels | null = null;

/** Signs in as the routed firm's agent account and reads the firm's name through it. */
const openFirm = (bindings: Bindings) => async (route: FirmRoute): Promise<VoiceWorkspace> => {
  const session = await sessionFor(bindings, route);
  const firm = await session.client.from("firms").select("name").eq("id", session.firmId).single();
  if (firm.error || !firm.data) throw new Error("the firm could not be read");
  return {
    firmId: session.firmId,
    firmName: (firm.data as { name: string }).name,
    port: createSupabasePort({ client: session.client, firmId: session.firmId }),
    records: createSupabaseRecords({ client: session.client, firmId: session.firmId, logError: (line) => console.error(line) }),
    recordCallReceipt: async (receipt, voiceSeconds, outbound) => {
      if (receipt.firmId !== session.firmId) throw new Error("the receipt belongs to another firm");
      if (receipt.appointmentId === null && receipt.claimId === null) return "skipped";
      const { data, error } = await session.client.rpc("receipt_record", callReceiptArguments(receipt, voiceSeconds));
      // The database code only, never the arguments.
      if (error) throw refusedCall("receipt_record", error);
      if (outbound) {
        // A reminder call's receipt names its reminder and says it went out.
        const marked = await session.client.rpc("receipt_direction_record", { p_receipt_id: data, p_reminder_id: outbound.reminderId });
        if (marked.error) throw refusedCall("receipt_direction_record", marked.error);
      }
      // Signal names and counts only, beside the receipt (src/domain/misses.ts).
      await recordReceiptSignals(session.client, data, receipt.signals, (line) => console.error(line));
      return "recorded";
    },
    optOut: async (phone) => {
      const { data, error } = await session.client.rpc("contact_opt_out_by_phone", { p_firm_id: session.firmId, p_phone: phone, p_channel: "voice" });
      if (error) throw refusedCall("contact_opt_out_by_phone", error);
      return Number(data);
    },
    reminders: {
      answered: async (reminderId, callSid) => {
        const { data, error } = await session.client.rpc("reminder_call_answered", { p_reminder_id: reminderId, p_call_sid: callSid });
        if (error) throw refusedCall("reminder_call_answered", error);
        const answer = data as { phone: string; full_name: string };
        return { phone: answer.phone, fullName: answer.full_name };
      },
      outcome: async (reminderId, callSid, outcome) => {
        const { data, error } = await session.client.rpc("reminder_call_outcome", { p_reminder_id: reminderId, p_call_sid: callSid, p_outcome: outcome });
        if (error) throw refusedCall("reminder_call_outcome", error);
        return String(data);
      },
      // Refused (VL009) until this call recorded the outcome "answered".
      visit: async (reminderId, callSid) => {
        const { data, error } = await session.client.rpc("reminder_visit", { p_reminder_id: reminderId, p_call_sid: callSid });
        if (error) throw refusedCall("reminder_visit", error);
        if (data === null) return null;
        const visit = data as { starts_at: string; adjuster_name: string; time_zone: string };
        return { startsAt: visit.starts_at, adjusterName: visit.adjuster_name, timeZone: visit.time_zone };
      },
    },
  };
};

/** One call's dependencies. Building them does no I/O. */
export const callSessionDependencies = (bindings: Bindings): CallSessionDependencies => ({
  accountSid: text(bindings, "TWILIO_ACCOUNT_SID"),
  routingTable: buildRoutingTable(bindings),
  openFirm: openFirm(bindings),
  createRuntime: (route, publicHost) =>
    createVoiceRuntime(route, publicHost, {
      accountSid: text(bindings, "TWILIO_ACCOUNT_SID"),
      authToken: text(bindings, "TWILIO_AUTH_TOKEN"),
      apiKey: text(bindings, "TWILIO_API_KEY"),
      apiSecret: text(bindings, "TWILIO_API_SECRET"),
      analyticsDisabled: text(bindings, "TAC_ANALYTICS_DISABLED"),
    }),
  models: () => {
    models ??= selectModels(bindings);
    return models;
  },
  clock: () => new Date(),
  log: logVoiceEntry,
  timings: callTimingsFrom(bindings),
  sharedCaller: demoLineSettingsFrom(bindings).enabled,
  // For local development only: per-turn tool names, outcome, flags, and
  // timing in the logs, never what anyone said. Off unless set to "true".
  debugTurns: text(bindings, "VOICE_DEBUG_TURNS") === "true",
});
