// The voice routes on the Worker. Each checks the request before any work,
// then hands the call to its Durable Object, named by the call's CallSid, so
// the incoming call, the socket, and the callback all reach the same object.
//
//   POST /twiml                         the number's voice webhook
//   GET  /ws                            the Twilio Conversation Relay socket
//   POST /conversation-relay-callback   Conversation Relay's <Connect action>
//
// The socket upgrade: on a real call on December 10, 2026, the voice webhook
// and the action callback arrived signed with the shared signing key, and the
// Conversation Relay upgrade arrived signed with the account auth token. The
// signing Rule doesn't apply to it. So with an auth token configured, the
// upgrade's signature is checked as well as its call token. Without one, the
// single-use call token is the only gate (call-token.ts).

import { VOICE_ACTION_PATH, VOICE_SOCKET_PATH } from "./agent-connect";
import { logSignature, signatureHeadersOf, signingConfigurationFrom, verifyTwilioSignature, type SignatureCandidate } from "./signature";

export const VOICE_INCOMING_CALL_PATH = "/twiml";
export const VOICE_ROUTES: readonly string[] = [VOICE_INCOMING_CALL_PATH, VOICE_SOCKET_PATH, VOICE_ACTION_PATH];

export const CALL_SID_PATTERN = /^CA[0-9a-f]{32}$/;
const MAX_BODY_BYTES = 16 * 1024;
/** The origin of requests the Worker sends to a call's Durable Object. Never a real host. */
export const OBJECT_ORIGIN = "https://call-session";

type Bindings = Readonly<Record<string, unknown>>;

const plain = (status: number, body: string): Response =>
  new Response(body, { status, headers: { "content-type": "text/plain", "cache-control": "no-store" } });

const formFields = (rawBody: string): Record<string, string> => Object.fromEntries(new URLSearchParams(rawBody));

const queryParameters = (url: URL): Record<string, string> => Object.fromEntries(url.searchParams);

const handleSocketUpgrade = async (request: Request, bindings: Bindings, calls: DurableObjectNamespace): Promise<Response> => {
  if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return plain(426, "expected a WebSocket upgrade");
  const signing = signingConfigurationFrom(bindings);
  const headers = signatureHeadersOf(request.headers);
  if (signing.authToken !== "" || headers.settingsHeader !== null) {
    const received = new URL(request.url);
    const socketUrl = new URL(`${received.protocol === "http:" ? "ws" : "wss"}://${received.host}${received.pathname}${received.search}`);
    // Two shapes: the one the SDK's own server checks (the query as parameters),
    // and the full URL with no parameters, as a GET webhook is signed.
    const candidates: SignatureCandidate[] = [
      { url: `${socketUrl.origin}${socketUrl.pathname}`, parameters: queryParameters(socketUrl) },
      { url: socketUrl.toString(), parameters: {} },
    ];
    const verdict = await verifyTwilioSignature(signing, { candidates, ...headers });
    logSignature(VOICE_SOCKET_PATH, verdict);
    if (!verdict.accepted) return plain(403, "forbidden");
  }
  const url = new URL(request.url);
  const callSid = url.searchParams.get("callSid") ?? "";
  if (!CALL_SID_PATTERN.test(callSid)) return plain(400, "the socket URL has no call");
  const call = calls.get(calls.idFromName(callSid));
  // The object checks the single-use token and accepts the socket.
  return call.fetch(new Request(`${OBJECT_ORIGIN}/socket${url.search}`, { headers: { upgrade: "websocket" } }));
};

const handleFormWebhook = async (request: Request, path: string, bindings: Bindings, calls: DurableObjectNamespace): Promise<Response> => {
  if (request.method !== "POST") return plain(405, "method not allowed");
  const rawBody = await request.text();
  if (rawBody.length > MAX_BODY_BYTES) return plain(413, "request body too large");
  const fields = formFields(rawBody);
  const signing = signingConfigurationFrom(bindings);
  const verdict = await verifyTwilioSignature(signing, { candidates: [{ url: request.url, parameters: fields }], ...signatureHeadersOf(request.headers) });
  logSignature(path, verdict);
  if (!verdict.accepted) return plain(403, "forbidden");

  // Defense in depth behind the signature: a call on this account, to this number.
  const callSid = fields["CallSid"] ?? "";
  if (!CALL_SID_PATTERN.test(callSid) || fields["AccountSid"] !== bindings["TWILIO_ACCOUNT_SID"]) return plain(403, "forbidden");
  if (path === VOICE_INCOMING_CALL_PATH && fields["To"] !== bindings["TWILIO_PHONE_NUMBER"]) return plain(403, "forbidden");

  // The host the signature covered. The object builds wss:// and https:// URLs
  // on it, so a tunnel's http:// never reaches the TwiML.
  const publicHost = verdict.urlBasis === "configured_public_host" ? signing.publicHost : new URL(request.url).host;
  const call = calls.get(calls.idFromName(callSid));
  return call.fetch(
    new Request(`${OBJECT_ORIGIN}${path === VOICE_INCOMING_CALL_PATH ? "/incoming-call" : "/action-callback"}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ fields, publicHost }),
    }),
  );
};

export const handleVoiceRequest = (request: Request, bindings: Bindings, calls: DurableObjectNamespace): Promise<Response> => {
  const path = new URL(request.url).pathname;
  if (path === VOICE_SOCKET_PATH) return handleSocketUpgrade(request, bindings, calls);
  return handleFormWebhook(request, path, bindings, calls);
};
