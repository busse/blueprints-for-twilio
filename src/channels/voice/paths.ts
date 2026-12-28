// The voice channel's routes on the Worker. The incoming-call path is the
// one scripts/twilio/resource-bodies.ts sets as each number's voice
// webhook. The other three are the Agent Connect SDK's defaults
// (voiceWebsocketPath, voiceActionPath, and voiceCallEventPath plus
// "/status"), so TwiML the SDK builds and the Worker's routes agree.

export const VOICE_INCOMING_CALL_PATH = "/twiml";
export const VOICE_SOCKET_PATH = "/ws";
export const VOICE_ACTION_CALLBACK_PATH = "/conversation-relay-callback";
export const VOICE_STATUS_CALLBACK_PATH = "/twilio/call-events/status";

// The outbound reminder call's two routes (outbound.ts, docs/reminders.md).
// The voice port (src/reminders/voice-port.ts) names them in the request
// that places the call: Twilio asks the first for TwiML when the call is
// answered, and posts the call's final status to the second.
export const VOICE_OUTBOUND_ANSWER_PATH = "/twiml/outbound";
export const VOICE_OUTBOUND_STATUS_PATH = "/twilio/call-events/outbound-status";

/** The query parameter both outbound routes carry: the reminder the call is for. */
export const OUTBOUND_REMINDER_PARAMETER = "reminder";

export const VOICE_ROUTES = [
  VOICE_INCOMING_CALL_PATH,
  VOICE_SOCKET_PATH,
  VOICE_ACTION_CALLBACK_PATH,
  VOICE_STATUS_CALLBACK_PATH,
  VOICE_OUTBOUND_ANSWER_PATH,
  VOICE_OUTBOUND_STATUS_PATH,
] as const;

export const isVoiceRoute = (path: string): boolean => (VOICE_ROUTES as readonly string[]).includes(path);

/** The query parameters the socket URL carries. */
export const SOCKET_CALL_SID_PARAMETER = "callSid";
export const SOCKET_TOKEN_PARAMETER = "callToken";

/** A Twilio call SID: CA and 32 lowercase hex digits. */
export const CALL_SID_PATTERN = /^CA[0-9a-f]{32}$/;
