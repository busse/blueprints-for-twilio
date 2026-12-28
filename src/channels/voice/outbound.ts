// The outbound reminder call's two routes on the Worker. src/worker.ts
// sends them here with the other voice routes, before the web app.
//
// POST /twiml/outbound?reminder=<id>, which Twilio requests when the call
// is answered (the voice port names it as the call's Url):
// 1. Method and size, then the Twilio signature over the URL with its
//    query and the form fields. 403 on failure.
// 2. The call's fields: a well-formed CallSid, this account, an
//    outbound-api call, and E.164 numbers at both ends. The firm is routed
//    from From, the firm number the call was placed from, through the same
//    server-side routing table as an incoming call. Nothing the callee says
//    is read for routing.
// 3. AnsweredBy from answering machine detection. A machine or a fax gets
//    a short message with no name or claim details, the attempt is recorded
//    as a voicemail under the firm's agent session, and the call hangs up.
// 4. A person, or unknown, goes to the call's Durable Object, named by
//    CallSid, as an outbound call. The object checks with the database that
//    the reminder is being placed on this call to this number before it
//    says anything, and asks for the policyholder by name first.
//
// POST /twilio/call-events/outbound-status?reminder=<id>, the call's final
// status: the same checks, then no-answer, busy, failed, or canceled is
// recorded on the attempt, and a completed call that recorded nothing else
// is recorded as hung up. The call's object gets the callback too, so it
// writes its records once.

import type { FirmRoute } from "../sms/routing";
import { E164_PATTERN } from "../sms/inbound-event";
import { isFirmNumber, routeEvent, type RoutingTable } from "../sms/routing";
import { readBodyWithin } from "../sms/handler";
import type { IncomingCall } from "./call-routing";
import { CALL_OBJECT_PATHS, type CallbackEnvelope, type IncomingCallEnvelope, type VoiceLogEntry } from "./call-session";
import { CALL_SID_PATTERN, OUTBOUND_REMINDER_PARAMETER, VOICE_OUTBOUND_ANSWER_PATH } from "./paths";
import { readFormFields, verifyFormWebhook } from "./signature";
import { SPOKEN } from "./spoken-replies";
import { hangUp, sayAndHangUp, twimlResponse } from "./twiml";
import { signatureHeadersOf, signatureLogEntry, type WebhookSigningConfiguration } from "../webhook-signature";
import { outboundVoicemail } from "../../reminders/outbound-conversation";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The bodies are small forms, like the inbound voice webhooks. */
const MAX_OUTBOUND_BODY_BYTES = 16 * 1024;

export type OutboundCallReading =
  | { kind: "call"; call: IncomingCall }
  | { kind: "invalid"; reason: "call_sid" | "account" | "not_outbound" | "firm_number" | "callee_number" };

/**
 * Reads an outbound call's signed form as the channel's IncomingCall, with
 * the ends named for what they are: calledNumber is the firm's number (the
 * call's From), and callerNumber is the policyholder's (the call's To), so
 * routing and the policyholder lookup work as they do for an incoming call.
 */
export const readOutboundCall = (fields: Readonly<Record<string, string>>, accountSid: string): OutboundCallReading => {
  const callSid = fields["CallSid"] ?? "";
  if (!CALL_SID_PATTERN.test(callSid)) return { kind: "invalid", reason: "call_sid" };
  if (accountSid.length === 0 || fields["AccountSid"] !== accountSid) return { kind: "invalid", reason: "account" };
  if (fields["Direction"] !== "outbound-api") return { kind: "invalid", reason: "not_outbound" };
  const firmNumber = fields["From"] ?? "";
  if (!E164_PATTERN.test(firmNumber)) return { kind: "invalid", reason: "firm_number" };
  const calleeNumber = fields["To"] ?? "";
  if (!E164_PATTERN.test(calleeNumber)) return { kind: "invalid", reason: "callee_number" };
  return { kind: "call", call: { callSid, accountSid, calledNumber: firmNumber, callerNumber: calleeNumber } };
};

/** Routes an outbound call by the firm number it was placed from. The callee may not be another firm's number. */
export const routeOutboundCall = (table: RoutingTable, call: IncomingCall) => {
  if (isFirmNumber(table, call.callerNumber)) return { kind: "refused" as const, reason: "callee_is_a_firm_number" };
  return routeEvent(table, { configurationId: null, recipientAddresses: [call.calledNumber] });
};

/** The outcomes the Worker records for a reminder call it never hands to the call object. */
export type WorkerCallOutcome = "voicemail" | "no_answer" | "busy" | "failed" | "hung_up";

/** What answering machine detection said, read as what to do. */
export const answeredByKind = (answeredBy: string | undefined): "person" | "machine" =>
  answeredBy !== undefined && (answeredBy.startsWith("machine_") || answeredBy === "fax") ? "machine" : "person";

/** The final status, read as the attempt's outcome. A completed call means nothing else was recorded first. */
export const statusOutcome = (callStatus: string | undefined): WorkerCallOutcome | null => {
  switch (callStatus) {
    case "no-answer":
      return "no_answer";
    case "busy":
      return "busy";
    case "failed":
    case "canceled":
      return "failed";
    case "completed":
      return "hung_up";
    default:
      return null;
  }
};

export type OutboundWebhookDependencies = {
  signing: WebhookSigningConfiguration;
  accountSid: string;
  routingTable: RoutingTable;
  firmProblem: (route: FirmRoute) => string | null;
  callObject: (callSid: string) => { fetch: (request: Request) => Promise<Response> } | null;
  /** Records an attempt's outcome under the routed firm's agent session. Answers recorded or already. */
  recordOutcome: (route: FirmRoute, input: { reminderId: string; callSid: string; outcome: WorkerCallOutcome }) => Promise<string>;
  /** The firm's name, read under its agent session, for the voicemail. */
  firmName: (route: FirmRoute) => Promise<string>;
  log: (entry: VoiceLogEntry) => void;
};

const plain = (status: number, body: string): Response =>
  new Response(body, { status, headers: { "content-type": "text/plain", "cache-control": "no-store" } });

const OBJECT_ORIGIN = "https://call-session";

const forwardJson = (
  target: { fetch: (request: Request) => Promise<Response> },
  path: string,
  body: IncomingCallEnvelope | CallbackEnvelope,
): Promise<Response> =>
  target.fetch(new Request(`${OBJECT_ORIGIN}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));

const errorName = (error: unknown): string => (error instanceof Error ? error.message.slice(0, 120) : "unknown error");

export const handleOutboundWebhook = async (request: Request, path: string, dependencies: OutboundWebhookDependencies): Promise<Response> => {
  if (request.method !== "POST") return plain(405, "method not allowed");
  const rawBody = await readBodyWithin(request, MAX_OUTBOUND_BODY_BYTES);
  if (rawBody === null) return plain(413, "request body too large");
  const fields = readFormFields(rawBody);
  const headers = signatureHeadersOf(request.headers);
  const signatureCheck = await verifyFormWebhook({ url: request.url, fields, ...headers, signing: dependencies.signing });
  dependencies.log(signatureLogEntry(path, signatureCheck, headers.betaSettingsHeader));
  if (!signatureCheck.accepted) return plain(403, "forbidden");

  const answering = path === VOICE_OUTBOUND_ANSWER_PATH;
  const refuse = (reason: string, extra: Record<string, string | null> = {}): Response => {
    dependencies.log({ event: "voice.routing_refused", route: path, reason, ...extra });
    return answering ? twimlResponse(sayAndHangUp(SPOKEN.refused)) : plain(403, "forbidden");
  };
  const reminderId = new URL(request.url).searchParams.get(OUTBOUND_REMINDER_PARAMETER) ?? "";
  if (!UUID.test(reminderId)) return refuse("no_reminder");
  const reading = readOutboundCall(fields, dependencies.accountSid);
  if (reading.kind === "invalid") return refuse(`invalid_${reading.reason}`);
  const call = reading.call;
  const decision = routeOutboundCall(dependencies.routingTable, call);
  if (decision.kind === "refused") return refuse(decision.reason, { call_sid: call.callSid });
  const route = decision.route;
  const problem = dependencies.firmProblem(route);
  if (problem) return refuse(problem, { call_sid: call.callSid, firm: route.slug });
  const base = { firm: route.slug, call_sid: call.callSid };

  const record = async (outcome: WorkerCallOutcome): Promise<string> => {
    try {
      const answer = await dependencies.recordOutcome(route, { reminderId, callSid: call.callSid, outcome });
      dependencies.log({ event: "voice.reminder_outcome", ...base, outcome, answer });
      return answer;
    } catch (error) {
      dependencies.log({ event: "voice.records_failed", ...base, record: "reminder_outcome", error: errorName(error) });
      return "failed";
    }
  };

  if (answering) {
    if (answeredByKind(fields["AnsweredBy"]) === "machine") {
      await record("voicemail");
      let firmName: string;
      try {
        firmName = await dependencies.firmName(route);
      } catch {
        return twimlResponse(hangUp());
      }
      return twimlResponse(sayAndHangUp(outboundVoicemail(firmName)));
    }
    const target = dependencies.callObject(call.callSid);
    if (!target) return refuse("no_call_objects", { call_sid: call.callSid });
    const publicHost = signatureCheck.urlBasis === "configured_public_host" ? dependencies.signing.publicHost : new URL(request.url).host;
    return forwardJson(target, CALL_OBJECT_PATHS.incomingCall, { fields, publicHost, outbound: { reminderId } });
  }

  const outcome = statusOutcome(fields["CallStatus"]);
  if (outcome) await record(outcome);
  const target = dependencies.callObject(call.callSid);
  if (target) {
    // The object ignores a callback for a call it never took.
    await forwardJson(target, CALL_OBJECT_PATHS.statusCallback, { fields, firm: route.slug }).catch(() => undefined);
  }
  return plain(200, "");
};
