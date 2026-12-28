// The voice channel's routes on the Worker. src/worker.ts sends them here
// before the web app sees them, so the app's cookie session, same-origin
// check, and form body limits never apply. Each check runs before any work,
// and a request that fails one builds nothing and reaches no Durable Object.
//
// POST /twiml, the incoming-call webhook:
// 1. Method and size. Bodies over MAX_VOICE_BODY_BYTES are refused unread.
// 2. The Twilio signature over the URL and the form fields, with the shared
//    key or the auth token (../webhook-signature.ts). 403 on failure.
// 3. The call's fields: a well-formed CallSid, this account, an inbound call,
//    and E.164 numbers for both ends.
// 4. Routing by the called number only (call-routing.ts), and a check that
//    the routed firm has everything a call needs.
// 5. Then the call's Durable Object, named by CallSid, takes the call.
// A call refused at 3 or 4 hears one short sentence and is hung up.
//
// GET /ws, the Conversation Relay socket: the signature on the upgrade (or,
// with no auth token configured and no settings header, no signature: see
// admittedOnCallTokenAlone),
// then the call's object, which checks the single-use token.
//
// POST /conversation-relay-callback and POST /twilio/call-events/status:
// the signature, then the call's object, by the CallSid in the signed form.
//
// POST /twiml/outbound and POST /twilio/call-events/outbound-status: the
// reminder call's routes, handled in outbound.ts with the same checks.

import { readBodyWithin } from "../sms/handler";
import type { FirmRoute, RoutingTable } from "../sms/routing";
import { readIncomingCall, routeCall } from "./call-routing";
import { CALL_OBJECT_PATHS, CALL_TOKEN_CHECK_HEADER, FINAL_CALL_STATUSES, type CallbackEnvelope, type IncomingCallEnvelope, type VoiceLogEntry } from "./call-session";
import {
  CALL_SID_PATTERN,
  SOCKET_CALL_SID_PARAMETER,
  VOICE_ACTION_CALLBACK_PATH,
  VOICE_INCOMING_CALL_PATH,
  VOICE_SOCKET_PATH,
  VOICE_OUTBOUND_ANSWER_PATH,
  VOICE_OUTBOUND_STATUS_PATH,
  VOICE_STATUS_CALLBACK_PATH,
} from "./paths";
import { handleOutboundWebhook, type OutboundWebhookDependencies } from "./outbound";
import { callTokenLogEntry, signatureHeadersOf, signatureLogEntry, type CallTokenReason, type WebhookSigningConfiguration } from "../webhook-signature";
import { readFormFields, verifyFormWebhook, verifySocketUpgrade } from "./signature";
import { SPOKEN } from "./spoken-replies";
import { DEMO_LINE_SPOKEN, spokenRefusalFor, withSharedCaller, type DemoLineSettings } from "./demo-line";
import type { DemoLineClient } from "./demo-line-counter";
import { sayAndHangUp, twimlResponse } from "./twiml";

/** Voice webhook bodies are small forms. This leaves plenty of room. */
export const MAX_VOICE_BODY_BYTES = 16 * 1024;

/** A Durable Object stub, or anything else that answers fetch. */
export type CallObject = { fetch: (request: Request) => Promise<Response> };

export type VoiceWebhookDependencies = {
  /** The shared key, the auth token, or both. Never logged. */
  signing: WebhookSigningConfiguration;
  accountSid: string;
  routingTable: RoutingTable;
  /** Why the routed firm can't take a call, or null when it can. Does no I/O. */
  firmProblem: (route: FirmRoute) => string | null;
  /** The call's Durable Object by CallSid, or null when the binding is missing. */
  callObject: (callSid: string) => CallObject | null;
  log: (entry: VoiceLogEntry) => void;
  /** The reminder call's database writes. Without them, the outbound routes answer 404. */
  outbound?: Pick<OutboundWebhookDependencies, "recordOutcome" | "firmName">;
  /** The public demo line's limits (demo-line.ts). Without it, no kill switch, cap, or shared caller applies. */
  demoLine?: DemoLineGate;
};

/** What the Worker needs to run the demo line's limits before a call's object is created. */
export type DemoLineGate = {
  settings: DemoLineSettings;
  /** The one counter object, or null when its binding is missing. The demo line then refuses every call. */
  counter: Pick<DemoLineClient, "admit" | "end"> | null;
  /** The routed firm's demonstration persona's number, or null when the firm has none. */
  personaPhone: (route: FirmRoute) => string | null;
};

const plain = (status: number, body: string): Response =>
  new Response(body, { status, headers: { "content-type": "text/plain", "cache-control": "no-store" } });

const OBJECT_ORIGIN = "https://call-session";

const forwardJson = (target: CallObject, path: string, body: IncomingCallEnvelope | CallbackEnvelope): Promise<Response> =>
  target.fetch(new Request(`${OBJECT_ORIGIN}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));

const refuseCall = (dependencies: VoiceWebhookDependencies, reason: string, extra: Record<string, string | null> = {}): Response => {
  dependencies.log({ event: "voice.routing_refused", reason, ...extra });
  return twimlResponse(sayAndHangUp(SPOKEN.refused));
};

const TOKEN_CHECK_REASONS: Readonly<Record<string, CallTokenReason>> = {
  missing: "call_token_missing",
  wrong: "call_token_wrong",
  used: "call_token_used",
  expired: "call_token_expired",
  not_issued: "call_token_not_issued",
  locked: "call_token_locked",
  wrong_call: "call_token_wrong_call",
  no_call: "call_token_no_call",
};

/**
 * Whether an upgrade is admitted on its call token alone, with no signature
 * check. A real call on December 10, 2026 showed that Twilio signs the
 * Conversation Relay upgrade with the account auth token and never with a
 * shared key: signing Rules don't apply to it, and it carries no
 * X-Twilio-Webhooks-Signature-Settings header. So when no auth token is
 * configured, an upgrade without that header can't be signature-checked at
 * all, and the call token is its only gate. That token is 32 random bytes,
 * single use, good for 60 seconds, bound to the CallSid, and sent only in
 * the TwiML answer to an incoming-call webhook whose signature was checked.
 *
 * TWILIO_REQUIRE_SHARED_KEY_SIGNATURE doesn't refuse this path: Twilio
 * never signs the upgrade with a shared key, so the flag would make voice
 * calls impossible. An upgrade that does carry the settings header is
 * checked with the shared key as before, and an auth token, when one is
 * configured, keeps the signature check on every upgrade.
 */
const admittedOnCallTokenAlone = (signing: WebhookSigningConfiguration, settingsHeader: string | null): boolean =>
  signing.authToken.length === 0 && settingsHeader === null;

const handleSocketUpgrade = async (request: Request, dependencies: VoiceWebhookDependencies): Promise<Response> => {
  if (request.method !== "GET") return plain(405, "method not allowed");
  if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return plain(426, "expected a WebSocket upgrade");
  const headers = signatureHeadersOf(request.headers);
  const tokenOnly = admittedOnCallTokenAlone(dependencies.signing, headers.settingsHeader);
  const logToken = (reason: CallTokenReason) => dependencies.log(callTokenLogEntry(VOICE_SOCKET_PATH, reason, headers.betaSettingsHeader));
  if (!tokenOnly) {
    const signatureCheck = await verifySocketUpgrade({ url: request.url, ...headers, signing: dependencies.signing });
    dependencies.log(signatureLogEntry(VOICE_SOCKET_PATH, signatureCheck, headers.betaSettingsHeader));
    if (!signatureCheck.accepted) return plain(403, "forbidden");
  }
  const url = new URL(request.url);
  const callSid = url.searchParams.get(SOCKET_CALL_SID_PARAMETER) ?? "";
  if (!CALL_SID_PATTERN.test(callSid)) {
    if (tokenOnly) logToken("call_token_no_call");
    return plain(400, "the socket URL has no call");
  }
  const target = dependencies.callObject(callSid);
  if (!target) {
    if (tokenOnly) logToken("call_token_no_call");
    return plain(503, "voice calls are not configured");
  }
  const response = await target.fetch(new Request(`${OBJECT_ORIGIN}${CALL_OBJECT_PATHS.socket}${url.search}`, { headers: { upgrade: "websocket" } }));
  if (response.status === 101) {
    if (tokenOnly) logToken("call_token_valid");
    return response;
  }
  if (tokenOnly) logToken(TOKEN_CHECK_REASONS[response.headers.get(CALL_TOKEN_CHECK_HEADER) ?? ""] ?? "call_token_not_issued");
  // The reason stays in the Worker's log. Twilio gets a plain refusal.
  return plain(response.status, "forbidden");
};

const handleFormWebhook = async (request: Request, path: string, dependencies: VoiceWebhookDependencies): Promise<Response> => {
  if (request.method !== "POST") return plain(405, "method not allowed");
  const rawBody = await readBodyWithin(request, MAX_VOICE_BODY_BYTES);
  if (rawBody === null) return plain(413, "request body too large");
  const fields = readFormFields(rawBody);
  const headers = signatureHeadersOf(request.headers);
  const signatureCheck = await verifyFormWebhook({ url: request.url, fields, ...headers, signing: dependencies.signing });
  dependencies.log(signatureLogEntry(path, signatureCheck, headers.betaSettingsHeader));
  if (!signatureCheck.accepted) return plain(403, "forbidden");

  const demoLine = dependencies.demoLine;
  if (path === VOICE_INCOMING_CALL_PATH) {
    // The kill switch: a closed line says so and hangs up, before routing,
    // before any Durable Object, and before any model.
    if (demoLine?.settings.closed) {
      dependencies.log({ event: "voice.line_closed", call_sid: CALL_SID_PATTERN.test(fields["CallSid"] ?? "") ? (fields["CallSid"] ?? null) : null });
      return twimlResponse(sayAndHangUp(DEMO_LINE_SPOKEN.closed));
    }
    const reading = readIncomingCall(fields, dependencies.accountSid);
    if (reading.kind === "invalid") return refuseCall(dependencies, `invalid_${reading.reason}`);
    const decision = routeCall(dependencies.routingTable, reading.call);
    if (decision.kind === "refused") return refuseCall(dependencies, decision.reason, { call_sid: reading.call.callSid });
    const problem = dependencies.firmProblem(decision.route);
    if (problem) return refuseCall(dependencies, problem, { call_sid: reading.call.callSid, firm: decision.route.slug });
    const target = dependencies.callObject(reading.call.callSid);
    if (!target) return refuseCall(dependencies, "no_call_objects", { call_sid: reading.call.callSid });
    let forwardedFields = fields;
    if (demoLine?.settings.enabled) {
      const admitted = await admitToDemoLine(dependencies, demoLine, reading.call.callSid, reading.call.callerNumber, decision.route);
      if (admitted.kind === "refused") return admitted.response;
      forwardedFields = admitted.fields(fields);
    }
    // The host the signature covered: the configured public host when the
    // signature matched it, and otherwise the host in the received URL. The
    // call object always builds wss:// and https:// URLs on it, whatever
    // scheme the Worker saw, so a tunnel's http never reaches the TwiML.
    const publicHost = signatureCheck.urlBasis === "configured_public_host" ? dependencies.signing.publicHost : new URL(request.url).host;
    return forwardJson(target, CALL_OBJECT_PATHS.incomingCall, { fields: forwardedFields, publicHost });
  }

  // The action and status callbacks carry the CallSid in the signed form.
  const callSid = fields["CallSid"] ?? "";
  if (!CALL_SID_PATTERN.test(callSid) || fields["AccountSid"] !== dependencies.accountSid) {
    dependencies.log({ event: "voice.invalid", route: path, reason: "call_sid_or_account" });
    return plain(403, "forbidden");
  }
  const target = dependencies.callObject(callSid);
  if (!target) return plain(503, "voice calls are not configured");
  if (path === VOICE_ACTION_CALLBACK_PATH) {
    // On the demo line the call's object only ever sees the shared caller.
    const persona = demoLine?.settings.enabled ? sharedCallerFor(dependencies, demoLine, fields) : null;
    return forwardJson(target, CALL_OBJECT_PATHS.actionCallback, { fields: persona ? withSharedCaller(fields, persona) : fields });
  }

  // The status callback is routed to the firm the same way as the incoming
  // call: from the called number in the signed form, through the server-side
  // routing table. The call's object checks it's the firm the call started
  // with.
  const reading = readIncomingCall(fields, dependencies.accountSid);
  const decision = reading.kind === "call" ? routeCall(dependencies.routingTable, reading.call) : null;
  if (decision === null || decision.kind === "refused") {
    dependencies.log({
      event: "voice.invalid",
      route: path,
      reason: reading.kind === "invalid" ? `invalid_${reading.reason}` : decision?.kind === "refused" ? decision.reason : "unrouted",
      call_sid: callSid,
    });
    return plain(403, "forbidden");
  }
  if (demoLine?.settings.enabled) {
    if (FINAL_CALL_STATUSES.has(fields["CallStatus"] ?? "") && demoLine.counter) {
      // The call no longer counts as running, so a waiting reset can start.
      await demoLine.counter.end(callSid).catch(() => dependencies.log({ event: "voice.records_failed", record: "demo_line_end", call_sid: callSid, error: "the demo line counter did not answer" }));
    }
    const persona = demoLine.personaPhone(decision.route);
    if (persona) return forwardJson(target, CALL_OBJECT_PATHS.statusCallback, { fields: withSharedCaller(fields, persona), firm: decision.route.slug });
  }
  return forwardJson(target, CALL_OBJECT_PATHS.statusCallback, { fields, firm: decision.route.slug });
};

type DemoAdmission = { kind: "admitted"; fields: (fields: Record<string, string>) => Record<string, string> } | { kind: "refused"; response: Response };

/**
 * The demo line's gate for a new call: the shared caller must exist, and
 * the counter must admit the call under both daily caps. Anything missing
 * or failing refuses the call, so the line fails closed.
 */
const admitToDemoLine = async (
  dependencies: VoiceWebhookDependencies,
  demoLine: DemoLineGate,
  callSid: string,
  callerNumber: string,
  route: FirmRoute,
): Promise<DemoAdmission> => {
  const refused = (reason: string): DemoAdmission => ({ kind: "refused", response: refuseCall(dependencies, reason, { call_sid: callSid, firm: route.slug }) });
  const persona = demoLine.personaPhone(route);
  if (!persona) return refused("demo_persona_missing");
  if (!demoLine.counter) return refused("demo_line_counter_missing");
  let admission;
  try {
    admission = await demoLine.counter.admit({
      callSid,
      callerNumber,
      callsPerCallerPerDay: demoLine.settings.callsPerCallerPerDay,
      callsPerDay: demoLine.settings.callsPerDay,
    });
  } catch {
    return refused("demo_line_counter_failed");
  }
  if (admission !== "admitted") {
    dependencies.log({ event: "voice.demo_limit", reason: admission, call_sid: callSid, firm: route.slug });
    return { kind: "refused", response: twimlResponse(sayAndHangUp(spokenRefusalFor(admission))) };
  }
  return { kind: "admitted", fields: (fields) => withSharedCaller(fields, persona) };
};

/** The shared caller's number for a callback, from the called number in the signed form, or null. */
const sharedCallerFor = (dependencies: VoiceWebhookDependencies, demoLine: DemoLineGate, fields: Readonly<Record<string, string>>): string | null => {
  const reading = readIncomingCall(fields, dependencies.accountSid);
  if (reading.kind === "invalid") return null;
  const decision = routeCall(dependencies.routingTable, reading.call);
  return decision.kind === "routed" ? demoLine.personaPhone(decision.route) : null;
};

export const handleVoiceWebhook = (request: Request, dependencies: VoiceWebhookDependencies): Promise<Response> => {
  const path = new URL(request.url).pathname;
  if (path === VOICE_SOCKET_PATH) return handleSocketUpgrade(request, dependencies);
  if (path === VOICE_OUTBOUND_ANSWER_PATH || path === VOICE_OUTBOUND_STATUS_PATH) {
    const outbound = dependencies.outbound;
    if (!outbound) return Promise.resolve(plain(404, "not found"));
    return handleOutboundWebhook(request, path, { ...dependencies, ...outbound });
  }
  if (path === VOICE_INCOMING_CALL_PATH || path === VOICE_ACTION_CALLBACK_PATH || path === VOICE_STATUS_CALLBACK_PATH) {
    return handleFormWebhook(request, path, dependencies);
  }
  return Promise.resolve(plain(404, "not found"));
};
