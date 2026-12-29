// The ports a reminder goes out through, and the real voice adapter.
//
// The voice port asks Twilio to place one call, from the business's number
// to the customer, with the Calls resource of Twilio's REST API:
//
//   POST https://api.twilio.com/2010-04-01/Accounts/{AccountSid}/Calls.json
//   Authorization: Basic base64(TWILIO_API_KEY:TWILIO_API_SECRET)
//
//   To=<customer>  From=<business number>
//   Url=https://<public host>/twiml/outbound?reminder=<id>  Method=POST
//   StatusCallback=https://<public host>/twilio/call-events/outbound-status?reminder=<id>
//   StatusCallbackMethod=POST  Timeout=25
//   MachineDetection=DetectMessageEnd  MachineDetectionTimeout=30
//
// Twilio's Call resource page (https://www.twilio.com/docs/voice/api/call-resource)
// lists each parameter and says that with no StatusCallbackEvent only the
// completed status is sent. The Answering Machine Detection page
// (https://www.twilio.com/docs/voice/answering-machine-detection) says the
// result arrives as AnsweredBy in the request to Url, and that with
// DetectMessageEnd that request waits until a machine's greeting ends. Both
// were read on December 11, 2026.
//
// No real call has been placed with this adapter. Outbound calling is off
// unless OUTBOUND_CALLS_ENABLED is exactly "true" and CALL_BACK_NUMBER is set.

export const VOICE_OUTBOUND_ANSWER_PATH = "/twiml/outbound";
export const VOICE_OUTBOUND_STATUS_PATH = "/twilio/call-events/outbound-status";
export const REMINDER_PARAMETER = "reminder";

/** One reminder call to place. */
export type OutboundCallRequest = { to: string; reminderId: string };

/** A short code on failure, never the provider's message, which may echo a number. */
export type PortResult = { ok: true; callSid: string | null } | { ok: false; code: string };

/** Places one reminder call. Tests pass a fake. */
export type VoicePort = (request: OutboundCallRequest) => Promise<PortResult>;

/** Sends one reminder text. No real sender is wired. Tests pass a fake. */
export type TextPort = (message: { to: string; body: string }) => Promise<PortResult>;

/** How long a reminder call rings before Twilio reports no answer. */
export const RING_SECONDS = 25;
/** How long Twilio listens for an answering machine before answering unknown. */
export const MACHINE_DETECTION_SECONDS = 30;

const CALL_SID = /^CA[0-9a-f]{32}$/;
export const E164 = /^\+[1-9][0-9]{7,14}$/;
const NORTH_AMERICAN = /^\+1[2-9][0-9]{9}$/;
const HOST = /^[a-z0-9.-]+(:[0-9]+)?$/i;

/** The form body the adapter sends. Exported so the tests can check it. */
export const outboundCallForm = (request: OutboundCallRequest, from: string, publicHost: string): URLSearchParams => {
  const query = `?${REMINDER_PARAMETER}=${encodeURIComponent(request.reminderId)}`;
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

type TwilioVoicePortOptions = { accountSid: string; apiKey: string; apiSecret: string; from: string; publicHost: string; fetch: typeof fetch };

export const createTwilioVoicePort = (options: TwilioVoicePortOptions): VoicePort => async (request) => {
  if (!E164.test(request.to)) return { ok: false, code: "invalid_number" };
  let response: Response;
  try {
    response = await options.fetch(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(options.accountSid)}/Calls.json`, {
      method: "POST",
      headers: { authorization: `Basic ${btoa(`${options.apiKey}:${options.apiSecret}`)}`, "content-type": "application/x-www-form-urlencoded" },
      body: outboundCallForm(request, options.from, options.publicHost).toString(),
    });
  } catch {
    return { ok: false, code: "network_error" };
  }
  const body = (await response.json().catch(() => ({}))) as { sid?: unknown; code?: unknown };
  // Twilio's numeric error code is safe to keep. Its message isn't read.
  if (!response.ok) return { ok: false, code: typeof body.code === "number" ? `twilio_${body.code}` : `http_${response.status}` };
  return typeof body.sid === "string" && CALL_SID.test(body.sid) ? { ok: true, callSid: body.sid } : { ok: false, code: "no_call_sid" };
};

const text = (bindings: Readonly<Record<string, unknown>>, key: string): string => {
  const value = bindings[key];
  return typeof value === "string" ? value.trim() : "";
};

/**
 * The number the calls ask people to call back: CALL_BACK_NUMBER in E.164
 * form, or null when it's missing or isn't a phone number. A +1 number needs
 * its ten digits, so one with a digit or its country code missing is refused.
 */
export const callBackNumberOf = (bindings: Readonly<Record<string, unknown>>): string | null => {
  const number = text(bindings, "CALL_BACK_NUMBER");
  const wellFormed = number.startsWith("+1") ? NORTH_AMERICAN.test(number) : E164.test(number);
  return wellFormed ? number : null;
};

/** Whether calls are switched on and still held back because there's no number to call back. */
export const callsWaitForCallBackNumber = (bindings: Readonly<Record<string, unknown>>): boolean =>
  text(bindings, "OUTBOUND_CALLS_ENABLED") === "true" && callBackNumberOf(bindings) === null;

/**
 * The Worker's voice port, or null. Outbound calling is off unless
 * OUTBOUND_CALLS_ENABLED is exactly "true", and it also needs the account,
 * the API key, the business's number, the public host, and the number that
 * the calls ask people to call back.
 */
export const voicePortOf = (bindings: Readonly<Record<string, unknown>>, fetcher?: typeof fetch): VoicePort | null => {
  if (text(bindings, "OUTBOUND_CALLS_ENABLED") !== "true") return null;
  const options = {
    accountSid: text(bindings, "TWILIO_ACCOUNT_SID"),
    apiKey: text(bindings, "TWILIO_API_KEY"),
    apiSecret: text(bindings, "TWILIO_API_SECRET"),
    from: text(bindings, "TWILIO_PHONE_NUMBER"),
    publicHost: text(bindings, "TWILIO_VOICE_PUBLIC_DOMAIN"),
  };
  if (!options.accountSid || !options.apiKey || !options.apiSecret || !E164.test(options.from) || !HOST.test(options.publicHost)) return null;
  if (callBackNumberOf(bindings) === null) return null;
  // The global fetch is read at call time, so a test's fake installed later still answers.
  return createTwilioVoicePort({ ...options, fetch: (input, init) => (fetcher ?? fetch)(input, init) });
};

/**
 * The Worker's text port. None is wired: the project isn't registered for
 * carrier messaging, so text reminders wait in the database with the reason
 * no_sender, and nothing reaches a phone.
 */
export const textPortOf = (_bindings: unknown): TextPort | null => null;
