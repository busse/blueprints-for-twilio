// The ports a reminder goes out through, and the real voice adapter.
//
// The voice port asks Twilio to place one call, from the firm's own number
// to the policyholder, with the Calls resource of Twilio's REST API:
//
//   POST https://api.twilio.com/2010-04-01/Accounts/{AccountSid}/Calls.json
//   Authorization: Basic base64(TWILIO_API_KEY:TWILIO_API_SECRET)
//   Content-Type: application/x-www-form-urlencoded
//
//   To=<policyholder>  From=<firm number>
//   Url=https://<public host>/twiml/outbound?reminder=<id>  Method=POST
//   StatusCallback=https://<public host>/twilio/call-events/outbound-status?reminder=<id>
//   StatusCallbackMethod=POST  Timeout=25
//   MachineDetection=DetectMessageEnd  MachineDetectionTimeout=30
//
// Twilio's pages, read December 11, 2026: the Call resource
// (https://www.twilio.com/docs/voice/api/call-resource) lists To, From, Url,
// Method, StatusCallback, StatusCallbackMethod, Timeout, MachineDetection,
// and MachineDetectionTimeout, and says that with no StatusCallbackEvent
// only the completed status is sent. Answering Machine Detection
// (https://www.twilio.com/docs/voice/answering-machine-detection) says the
// result arrives as AnsweredBy in the request to Url, and that
// DetectMessageEnd answers human, machine_end_beep, machine_end_silence,
// machine_end_other, fax, or unknown. With DetectMessageEnd the request to
// Url waits until a machine's greeting ends, so the message is left after
// the beep. The examples on both pages authenticate with an API key and
// its secret.
//
// The signature Twilio puts on the request to Url and on the status
// callback covers the whole URL, query included, so the reminder id in it
// can't be changed by anyone without the signing secret.
//
// One real reminder call has been placed, on December 11, 2026. The tests
// run against a fake fetch, and it's off unless OUTBOUND_CALLS_ENABLED is "true".

import type { TextSender } from "../approvals/jobs";
import { buildRoutingTable } from "../channels/sms/routing";
import { OUTBOUND_REMINDER_PARAMETER, VOICE_OUTBOUND_ANSWER_PATH, VOICE_OUTBOUND_STATUS_PATH } from "../channels/voice/paths";

/** One reminder call to place. */
export type OutboundCallRequest = { firmSlug: string; to: string; reminderId: string };

/** A short code on failure, never the provider's message, which may echo a number. */
export type OutboundCallResult = { ok: true; callSid: string } | { ok: false; code: string };

/** Places one reminder call. Tests pass a fake. */
export type VoicePort = (request: OutboundCallRequest) => Promise<OutboundCallResult>;

/** Sends one reminder text. The same seam as approval texts. No real sender is wired. */
export type TextPort = TextSender;

/** How long a reminder call rings before Twilio reports no answer. */
export const RING_SECONDS = 25;

/** How long Twilio listens for an answering machine before answering unknown. */
export const MACHINE_DETECTION_SECONDS = 30;

const CALL_SID = /^CA[0-9a-f]{32}$/;
const E164 = /^\+[1-9][0-9]{7,14}$/;
const HOST = /^[a-z0-9.-]+(:[0-9]+)?$/i;

export type TwilioVoicePortOptions = {
  accountSid: string;
  apiKey: string;
  apiSecret: string;
  /** The public host Twilio reaches the Worker on, with no scheme. */
  publicHost: string;
  /** The firm's own number, from the routing table, or null when it has none. */
  fromNumberOf: (firmSlug: string) => string | null;
  fetch: typeof fetch;
};

/** The form body the adapter sends. Exported so the tests and the docs can show it. */
export const outboundCallForm = (request: OutboundCallRequest, from: string, publicHost: string): URLSearchParams => {
  const query = `?${OUTBOUND_REMINDER_PARAMETER}=${encodeURIComponent(request.reminderId)}`;
  return new URLSearchParams([
    ["To", request.to],
    ["From", from],
    ["Url", `https://${publicHost}${VOICE_OUTBOUND_ANSWER_PATH}${query}`],
    ["Method", "POST"],
    ["StatusCallback", `https://${publicHost}${VOICE_OUTBOUND_STATUS_PATH}${query}`],
    ["StatusCallbackMethod", "POST"],
    ["Timeout", String(RING_SECONDS)],
    ["MachineDetection", "DetectMessageEnd"],
    ["MachineDetectionTimeout", String(MACHINE_DETECTION_SECONDS)],
  ]);
};

const base64 = (text: string): string => btoa(String.fromCharCode(...new TextEncoder().encode(text)));

export const createTwilioVoicePort = (options: TwilioVoicePortOptions): VoicePort => async (request) => {
  if (!E164.test(request.to)) return { ok: false, code: "invalid_number" };
  const from = options.fromNumberOf(request.firmSlug);
  if (!from) return { ok: false, code: "no_firm_number" };
  const url = `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(options.accountSid)}/Calls.json`;
  let response: Response;
  try {
    response = await options.fetch(url, {
      method: "POST",
      headers: {
        authorization: `Basic ${base64(`${options.apiKey}:${options.apiSecret}`)}`,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: outboundCallForm(request, from, options.publicHost).toString(),
    });
  } catch {
    return { ok: false, code: "network_error" };
  }
  let body: { sid?: unknown; code?: unknown } = {};
  try {
    body = (await response.json()) as typeof body;
  } catch {
    // An answer that isn't JSON is judged by its status alone.
  }
  if (!response.ok) {
    // Twilio's numeric error code is safe to keep. Its message isn't read.
    return { ok: false, code: typeof body.code === "number" ? `twilio_${body.code}` : `http_${response.status}` };
  }
  return typeof body.sid === "string" && CALL_SID.test(body.sid) ? { ok: true, callSid: body.sid } : { ok: false, code: "no_call_sid" };
};

type Bindings = Readonly<Record<string, unknown>>;

const text = (bindings: Bindings, key: string): string => {
  const value = bindings[key];
  return typeof value === "string" ? value.trim() : "";
};

/**
 * The Worker's voice port, or null. Outbound calling is off unless
 * OUTBOUND_CALLS_ENABLED is exactly "true", and it also needs the account,
 * the API key the setup scripts use, and the public host.
 */
export const voicePortOf = (bindings: Bindings, fetcher: typeof fetch = fetch): VoicePort | null => {
  if (text(bindings, "OUTBOUND_CALLS_ENABLED") !== "true") return null;
  const accountSid = text(bindings, "TWILIO_ACCOUNT_SID");
  const apiKey = text(bindings, "TWILIO_API_KEY");
  const apiSecret = text(bindings, "TWILIO_API_SECRET");
  const publicHost = text(bindings, "TWILIO_VOICE_PUBLIC_DOMAIN");
  if (!accountSid || !apiKey || !apiSecret || !HOST.test(publicHost)) return null;
  const table = buildRoutingTable(bindings);
  return createTwilioVoicePort({
    accountSid,
    apiKey,
    apiSecret,
    publicHost,
    fromNumberOf: (slug) => (table.problems.length > 0 ? null : table.routes.find((route) => route.slug === slug)?.phoneNumber ?? null),
    fetch: (input, init) => fetcher(input, init),
  });
};

/**
 * The Worker's text port. None is wired: the project isn't registered for
 * carrier messaging, so text reminders stay waiting in the database with
 * the reason no_sender, and nothing reaches a phone. Tests pass a fake.
 */
export const textPortOf = (_bindings: unknown): TextPort | null => null;
