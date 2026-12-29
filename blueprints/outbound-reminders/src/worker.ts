// The Worker. It places reminder calls on a cron and answers Twilio for
// them, and nothing else.
//
//   cron, every minute                         The reminders job (reminder-job.ts)
//   POST /twiml/outbound?reminder=<id>         Twilio asks what to say once the call is answered
//   POST /twilio/call-events/outbound-status   The call's final status
//   GET  /ws                                   The Twilio Conversation Relay socket for a call
//   POST /conversation-relay-callback          Conversation Relay's action callback when the call's session ends
//
// Each call lives in one Durable Object, named by its CallSid. The order of
// the checks on each route is the design. Each step does no work for a
// request that failed an earlier one:
//
// 1. Method and size, then the Twilio signature over the URL, its query
//    included, and the form fields. A forged request, or one whose reminder
//    id was changed, gets 403.
// 2. The call's fields: a well-formed CallSid on this account, an
//    outbound-api call from the business's own number, to a number that
//    isn't the business's.
// 3. On the answer route, AnsweredBy. A machine gets a voicemail with no
//    name or visit, recorded as such. A person goes to the call's object,
//    which checks the reminder with the database before it says anything.

import { createCallSession, REFUSAL, type AnsweredEnvelope, type ClosingPace } from "./call-session";
import { databaseFrom, type Database } from "./database";
import { outboundVoicemail } from "./identity-check";
import { VOICE_ACTION_PATH, VOICE_SOCKET_PATH } from "./agent-connect";
import { callBackNumberOf, callsWaitForCallBackNumber, E164, REMINDER_PARAMETER, textPortOf, voicePortOf, VOICE_OUTBOUND_ANSWER_PATH, VOICE_OUTBOUND_STATUS_PATH } from "./ports";
import { runReminderJob } from "./reminder-job";
import { ruleBasedIntentModel, type IntentModel } from "./rescheduling";
import { logSignature, signatureHeadersOf, signingConfigurationFrom, verifyTwilioSignature, type SignatureCandidate } from "./signature";

export type WorkerBindings = Record<string, unknown> & { CALL_SESSIONS: DurableObjectNamespace };

const CALL_SID_PATTERN = /^CA[0-9a-f]{32}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_BODY_BYTES = 16 * 1024;
/** Where a call keeps a number whose request to stop isn't in the database yet. */
const UNSAVED_OPT_OUT = "unsaved-opt-out";
/** The same, for a record that the customer has died. */
const UNSAVED_DEATH = "unsaved-death";
type UnsavedDeath = { reminderId: string; callSid: string };
const OPT_OUT_RETRY_MILLISECONDS = 60_000;
const OBJECT_ORIGIN = "https://call-session";

const plain = (status: number, body: string): Response => new Response(body, { status, headers: { "content-type": "text/plain", "cache-control": "no-store" } });
const twiml = (body: string): Response =>
  new Response(`<?xml version="1.0" encoding="UTF-8"?><Response>${body}</Response>`, { headers: { "content-type": "application/xml", "cache-control": "no-store" } });
const log = (entry: Record<string, string | number>): void => console.log(JSON.stringify(entry));

/** The final status, read as the attempt's outcome. A completed call means nothing else was recorded first. */
export const statusOutcome = (callStatus: string | undefined): string | null =>
  ({ "no-answer": "no_answer", busy: "busy", failed: "failed", canceled: "failed", completed: "hung_up" })[callStatus ?? ""] ?? null;

/** Why an outbound call's fields are refused, or null when they're this business's reminder call. */
export const outboundCallProblem = (fields: Readonly<Record<string, string>>, bindings: Readonly<Record<string, unknown>>): string | null => {
  if (!CALL_SID_PATTERN.test(fields["CallSid"] ?? "")) return "call_sid";
  if (fields["AccountSid"] !== bindings["TWILIO_ACCOUNT_SID"]) return "account";
  if (fields["Direction"] !== "outbound-api") return "not_outbound";
  if (fields["From"] !== bindings["TWILIO_PHONE_NUMBER"]) return "not_the_business_number";
  if (!E164.test(fields["To"] ?? "") || fields["To"] === bindings["TWILIO_PHONE_NUMBER"]) return "callee_number";
  return null;
};

type SignedForm = { refusal: Response } | { fields: Record<string, string>; publicHost: string };

const readSignedForm = async (request: Request, path: string, bindings: Readonly<Record<string, unknown>>): Promise<SignedForm> => {
  const rawBody = await request.text();
  if (rawBody.length > MAX_BODY_BYTES) return { refusal: plain(413, "request body too large") };
  const fields = Object.fromEntries(new URLSearchParams(rawBody));
  const signing = signingConfigurationFrom(bindings);
  const verdict = await verifyTwilioSignature(signing, { candidates: [{ url: request.url, parameters: fields }], ...signatureHeadersOf(request.headers) });
  logSignature(path, verdict);
  if (!verdict.accepted) return { refusal: plain(403, "forbidden") };
  // The host the signature covered. The call object builds wss:// and https:// URLs on it.
  return { fields, publicHost: verdict.urlBasis === "configured_public_host" ? signing.publicHost : new URL(request.url).host };
};

const toObject = (calls: DurableObjectNamespace, callSid: string, path: string, body: unknown): Promise<Response> =>
  calls
    .get(calls.idFromName(callSid))
    .fetch(new Request(`${OBJECT_ORIGIN}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));

const handleOutbound = async (request: Request, path: string, bindings: WorkerBindings, database: Database | null): Promise<Response> => {
  if (request.method !== "POST") return plain(405, "method not allowed");
  const read = await readSignedForm(request, path, bindings);
  if ("refusal" in read) return read.refusal;
  const answering = path === VOICE_OUTBOUND_ANSWER_PATH;
  const reminderId = new URL(request.url).searchParams.get(REMINDER_PARAMETER) ?? "";
  const problem = !UUID.test(reminderId) ? "no_reminder" : (outboundCallProblem(read.fields, bindings) ?? (database ? null : "no_database"));
  if (problem) {
    log({ event: "voice.call_refused", route: path, reason: problem });
    return answering ? twiml(`<Say>${REFUSAL}</Say><Hangup/>`) : plain(403, "forbidden");
  }
  const callSid = read.fields["CallSid"] ?? "";
  const record = async (outcome: string) => {
    try {
      const answer = await database!.call<string>("reminder_call_outcome", { p_reminder_id: reminderId, p_call_sid: callSid, p_outcome: outcome });
      log({ event: "voice.reminder_outcome", call_sid: callSid, outcome, answer });
    } catch {
      log({ event: "voice.records_failed", call_sid: callSid, outcome });
    }
  };
  if (!answering) {
    const outcome = statusOutcome(read.fields["CallStatus"]);
    if (outcome) await record(outcome);
    return plain(200, "");
  }
  const answeredBy = read.fields["AnsweredBy"] ?? "";
  if (answeredBy.startsWith("machine_") || answeredBy === "fax") {
    await record("voicemail");
    const businessName = await database!.call<string>("business_name").catch(() => null);
    const callBackNumber = callBackNumberOf(bindings);
    return twiml(businessName && callBackNumber ? `<Say>${outboundVoicemail(businessName, callBackNumber)}</Say><Hangup/>` : "<Hangup/>");
  }
  return toObject(bindings.CALL_SESSIONS, callSid, "/answered", { fields: read.fields, publicHost: read.publicHost, reminderId } satisfies AnsweredEnvelope);
};

/**
 * The socket upgrade. With an auth token configured, its signature is
 * checked as well. Without one, the call's single-use token is the only
 * gate (call-token.ts), as in the platform blueprint.
 */
const handleSocketUpgrade = async (request: Request, bindings: WorkerBindings): Promise<Response> => {
  if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return plain(426, "expected a WebSocket upgrade");
  const signing = signingConfigurationFrom(bindings);
  const headers = signatureHeadersOf(request.headers);
  const url = new URL(request.url);
  if (signing.authToken !== "" || headers.settingsHeader !== null) {
    const socketUrl = new URL(`${url.protocol === "http:" ? "ws" : "wss"}://${url.host}${url.pathname}${url.search}`);
    const candidates: SignatureCandidate[] = [
      { url: `${socketUrl.origin}${socketUrl.pathname}`, parameters: Object.fromEntries(socketUrl.searchParams) },
      { url: socketUrl.toString(), parameters: {} },
    ];
    const verdict = await verifyTwilioSignature(signing, { candidates, ...headers });
    logSignature(VOICE_SOCKET_PATH, verdict);
    if (!verdict.accepted) return plain(403, "forbidden");
  }
  const callSid = url.searchParams.get("callSid") ?? "";
  if (!CALL_SID_PATTERN.test(callSid)) return plain(400, "the socket URL has no call");
  const call = bindings.CALL_SESSIONS.get(bindings.CALL_SESSIONS.idFromName(callSid));
  return call.fetch(new Request(`${OBJECT_ORIGIN}/socket${url.search}`, { headers: { upgrade: "websocket" } }));
};

const handleActionCallback = async (request: Request, bindings: WorkerBindings): Promise<Response> => {
  if (request.method !== "POST") return plain(405, "method not allowed");
  const read = await readSignedForm(request, VOICE_ACTION_PATH, bindings);
  if ("refusal" in read) return read.refusal;
  const callSid = read.fields["CallSid"] ?? "";
  if (!CALL_SID_PATTERN.test(callSid) || read.fields["AccountSid"] !== bindings["TWILIO_ACCOUNT_SID"]) return plain(403, "forbidden");
  return toObject(bindings.CALL_SESSIONS, callSid, "/action-callback", { fields: read.fields });
};

/** Builds the Worker and its Durable Object class. Tests and the fake-backed Worker pass a model. */
export const createWorker = (options: { model?: IntentModel; closing?: ClosingPace; isOpeningHeard?: boolean; optOutRetryMilliseconds?: number } = {}) => {
  const model = options.model ?? ruleBasedIntentModel;
  const retryMilliseconds = options.optOutRetryMilliseconds ?? OPT_OUT_RETRY_MILLISECONDS;

  /** One phone call. The Workers runtime needs a class here, so it's a shell around createCallSession. */
  const CallSessionObject = class {
    private readonly session: ReturnType<typeof createCallSession>;
    private readonly state: DurableObjectState;
    private readonly bindings: WorkerBindings;
    constructor(state: DurableObjectState, bindings: WorkerBindings) {
      this.state = state;
      this.bindings = bindings;
      const keepOptOut = async (phone: string): Promise<void> => {
        await state.storage.put(UNSAVED_OPT_OUT, phone);
        await state.storage.setAlarm(Date.now() + retryMilliseconds);
      };
      const keepDeath = async (call: UnsavedDeath): Promise<void> => {
        await state.storage.put(UNSAVED_DEATH, call);
        await state.storage.setAlarm(Date.now() + retryMilliseconds);
      };
      this.session = createCallSession(bindings, { database: databaseFrom(bindings), model, keepOptOut, keepDeath, ...(options.closing ? { closing: options.closing } : {}), isOpeningHeard: options.isOpeningHeard ?? false });
    }
    /** Saves a request to stop, or a record that the customer has died, that the database couldn't take during the call. It tries every minute until it's saved, so no later reminder goes out first. */
    async alarm(): Promise<void> {
      const phone = await this.state.storage.get<string>(UNSAVED_OPT_OUT);
      const death = await this.state.storage.get<UnsavedDeath>(UNSAVED_DEATH);
      if (phone === undefined && death === undefined) return;
      try {
        if (phone !== undefined) {
          await databaseFrom(this.bindings)!.call("contact_opt_out_by_phone", { p_phone: phone, p_channel: "voice" });
          await this.state.storage.delete(UNSAVED_OPT_OUT);
          log({ event: "voice.opted_out_later" });
        }
        if (death !== undefined) {
          await databaseFrom(this.bindings)!.call("reminder_call_outcome", { p_reminder_id: death.reminderId, p_call_sid: death.callSid, p_outcome: "customer_died" });
          await this.state.storage.delete(UNSAVED_DEATH);
          log({ event: "voice.death_recorded_later" });
        }
      } catch {
        log({ event: "voice.opt_out_failed" });
        await this.state.storage.setAlarm(Date.now() + retryMilliseconds);
      }
    }
    fetch(request: Request): Promise<Response> {
      return this.session.fetch(request);
    }
  };

  const worker = {
    fetch: (request: Request, bindings: WorkerBindings): Promise<Response> => {
      const path = new URL(request.url).pathname;
      if (path === VOICE_OUTBOUND_ANSWER_PATH || path === VOICE_OUTBOUND_STATUS_PATH) return handleOutbound(request, path, bindings, databaseFrom(bindings));
      if (path === VOICE_SOCKET_PATH) return handleSocketUpgrade(request, bindings);
      if (path === VOICE_ACTION_PATH) return handleActionCallback(request, bindings);
      return Promise.resolve(plain(404, "not found"));
    },
    scheduled: async (_controller: ScheduledController, bindings: WorkerBindings): Promise<void> => {
      const database = databaseFrom(bindings);
      if (!database) throw new Error("SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required for the reminders job");
      if (callsWaitForCallBackNumber(bindings)) log({ event: "voice.calls_off", reason: "call_back_number_missing_or_malformed" });
      await runReminderJob({ database, voice: voicePortOf(bindings), text: textPortOf(bindings), log: console.log });
    },
  } satisfies ExportedHandler<WorkerBindings>;

  return { worker, CallSessionObject };
};

const built = createWorker();

export const CallSessionObject = built.CallSessionObject;
// The Workers runtime requires a default export for the module entry.
export default built.worker;
