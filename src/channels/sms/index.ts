// The SMS channel's production wiring. src/worker.ts sends POST /webhook
// here before the web app sees it, so the cookie session, the same-origin
// check, and the form body limits in src/index.tsx never apply to it. This
// module has its own body limit and its own authorization: the Twilio
// signature.
//
// Bindings this reads (see .env.example and docs/sms-channel.md):
//   SUPABASE_URL, SUPABASE_ANON_KEY
//   TWILIO_ACCOUNT_SID, TWILIO_API_KEY, TWILIO_API_SECRET
//   TWILIO_WEBHOOK_SIGNING_KEY_ID, TWILIO_WEBHOOK_SIGNING_SECRET (the shared key)
//   TWILIO_AUTH_TOKEN (optional when the shared key is set)
//   TWILIO_REQUIRE_SHARED_KEY_SIGNATURE
//   TWILIO_CONVERSATION_CONFIGURATION_ID_<FIRM>, TWILIO_PHONE_NUMBER_<FIRM>
//   AGENT_ACCOUNT_EMAIL_<FIRM>, AGENT_ACCOUNT_PASSWORD_<FIRM>
//   AGENT_MODEL, ANTHROPIC_API_KEY, ANTHROPIC_MODEL
//   TAC_ANALYTICS_DISABLED
//
// It never reads the service-role key. Everything past the signature and
// routing checks is built on first use, so a request that fails those
// checks builds nothing.

import { createSupabasePort } from "../../agent/supabase-port";
import { agentCredentialsFor, createAgentSessionCache, type AgentSessionCache } from "./agent-session";
import { createAgentConnectChannels, type FirmChannelFactory } from "./agent-connect";
import { handleSmsWebhook, type LogEntry, type SmsDependencies } from "./handler";
import { selectModels, type SelectedModels } from "./model-selection";
import { createSupabaseRecords } from "./records";
import { buildRoutingTable } from "./routing";
import { demoLineSettingsFrom } from "../voice/demo-line";
import { createSigningConfigurationLogger, signingConfigurationFrom } from "../webhook-signature";

/** One configuration line per isolate, in the Worker's logs. */
const logSigningConfigurationOnce = createSigningConfigurationLogger({ info: (line) => console.log(line), error: (line) => console.error(line) });

export { SMS_WEBHOOK_PATH } from "./handler";

type Bindings = Readonly<Record<string, unknown>>;

const text = (bindings: Bindings, key: string): string => {
  const value = bindings[key];
  return typeof value === "string" ? value : "";
};

/** JSON lines in the Worker's logs. Entries never hold message text or credentials. */
export const logEntry = (entry: LogEntry): void => {
  const line = JSON.stringify(entry);
  if (
    entry.event === "sms.turn_failed" ||
    entry.event === "sms.routing_refused" ||
    entry.event === "sms.configuration_error" ||
    entry.event === "sms.records_failed"
  ) {
    console.error(line);
  } else {
    console.log(line);
  }
};

// Per-isolate caches, built on first use and reused by later webhooks.
let sessions: AgentSessionCache | null = null;
let channels: FirmChannelFactory | null = null;
let models: SelectedModels | null = null;

/** The production dependencies. Building them does no I/O and reads no secret. */
export const productionDependencies = (bindings: Bindings): SmsDependencies => ({
  signing: signingConfigurationFrom(bindings),
  routingTable: buildRoutingTable(bindings),
  openFirm: async (route) => {
    const supabaseUrl = text(bindings, "SUPABASE_URL");
    const anonKey = text(bindings, "SUPABASE_ANON_KEY");
    if (!supabaseUrl || !anonKey) throw new Error("SUPABASE_URL and SUPABASE_ANON_KEY are required");
    const credentials = agentCredentialsFor(bindings, route);
    if (!credentials) throw new Error(`the agent credentials for ${route.slug} are not configured`);
    sessions ??= createAgentSessionCache({ supabaseUrl, anonKey });
    const session = await sessions.sessionFor(route, credentials);
    return {
      firmId: session.firmId,
      port: createSupabasePort({ client: session.client, firmId: session.firmId }),
      records: createSupabaseRecords({ client: session.client, firmId: session.firmId, logError: (line) => console.error(line) }),
    };
  },
  channelFor: (route) => {
    channels ??= createAgentConnectChannels({
      accountSid: text(bindings, "TWILIO_ACCOUNT_SID"),
      authToken: text(bindings, "TWILIO_AUTH_TOKEN"),
      apiKey: text(bindings, "TWILIO_API_KEY"),
      apiSecret: text(bindings, "TWILIO_API_SECRET"),
      analyticsDisabled: text(bindings, "TAC_ANALYTICS_DISABLED"),
    });
    return channels(route);
  },
  models: () => {
    models ??= selectModels(bindings);
    return models;
  },
  clock: () => new Date(),
  log: logEntry,
});

export const handleSmsRequest = (
  request: Request,
  bindings: Bindings,
  executionContext: ExecutionContext,
): Promise<Response> => {
  // The public demo line is voice only. With DEMO_LINE="true" or the kill
  // switch set (src/channels/voice/demo-line.ts), a text is acknowledged so
  // Twilio doesn't retry it, and nothing reads it, routes it, answers it,
  // or runs a model.
  const demoLine = demoLineSettingsFrom(bindings);
  if (demoLine.enabled || demoLine.closed) {
    logEntry({ event: "sms.ignored", reason: demoLine.closed ? "line_closed" : "demo_line_voice_only" });
    return Promise.resolve(
      new Response(JSON.stringify({ status: "ignored" }), { status: 200, headers: { "content-type": "application/json", "cache-control": "no-store" } }),
    );
  }
  const dependencies = productionDependencies(bindings);
  logSigningConfigurationOnce(dependencies.signing);
  return handleSmsWebhook(request, dependencies, (work) => executionContext.waitUntil(work));
};
