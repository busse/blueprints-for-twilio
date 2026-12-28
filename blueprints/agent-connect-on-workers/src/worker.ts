// The Worker. It answers Twilio and nothing else: there is no web app, no
// session, and no database.
//
//   POST /webhook                       Twilio Conversation Orchestrator events. A text message gets a reply (sms.ts).
//   POST /twiml                         An incoming call (voice-webhooks.ts)
//   GET  /ws                            The Twilio Conversation Relay socket for a call
//   POST /conversation-relay-callback   Conversation Relay's action callback when a call's session ends
//   POST /intelligence-webhook          The end-of-conversation summary from Twilio Conversation Intelligence
//
// Each call lives in one Durable Object, CallSessionObject, named by its
// CallSid. Its behavior is createCallSession in call-session.ts.

import { createCallSession } from "./call-session";
import { logSignature, signatureHeadersOf, signingConfigurationFrom, verifyTwilioSignature } from "./signature";
import { handleSmsWebhook, SMS_WEBHOOK_PATH } from "./sms";
import { handleVoiceRequest, VOICE_ROUTES } from "./voice-webhooks";

export const INTELLIGENCE_WEBHOOK_PATH = "/intelligence-webhook";

export type WorkerBindings = Record<string, unknown> & { CALL_SESSIONS: DurableObjectNamespace };

/**
 * The summary is checked and acknowledged, so Twilio doesn't retry it. The
 * blueprint stores nothing, so the log line holds the size only, never the
 * summary. Twilio keeps the result with the conversation.
 */
const handleIntelligenceWebhook = async (request: Request, bindings: WorkerBindings): Promise<Response> => {
  if (request.method !== "POST") return new Response("method not allowed", { status: 405 });
  const rawBody = await request.text();
  const isJson = new URL(request.url).searchParams.has("bodySHA256");
  const verdict = await verifyTwilioSignature(signingConfigurationFrom(bindings), {
    candidates: [{ url: request.url, parameters: isJson ? {} : Object.fromEntries(new URLSearchParams(rawBody)) }],
    ...signatureHeadersOf(request.headers),
    ...(isJson ? { rawBody } : {}),
  });
  logSignature(INTELLIGENCE_WEBHOOK_PATH, verdict);
  if (!verdict.accepted) return new Response("forbidden", { status: 403 });
  console.log(JSON.stringify({ event: "intelligence.received", body_bytes: rawBody.length }));
  return new Response(null, { status: 204 });
};

/** One phone call. The Workers runtime needs a class here, so it's a shell around createCallSession. */
export class CallSessionObject {
  private readonly session: ReturnType<typeof createCallSession>;

  constructor(_state: DurableObjectState, bindings: WorkerBindings) {
    this.session = createCallSession(bindings);
  }

  fetch(request: Request): Promise<Response> {
    return this.session.fetch(request);
  }
}

export const worker = {
  fetch: (request: Request, bindings: WorkerBindings): Promise<Response> => {
    const path = new URL(request.url).pathname;
    if (path === SMS_WEBHOOK_PATH) return handleSmsWebhook(request, bindings);
    if (VOICE_ROUTES.includes(path)) return handleVoiceRequest(request, bindings, bindings.CALL_SESSIONS);
    if (path === INTELLIGENCE_WEBHOOK_PATH) return handleIntelligenceWebhook(request, bindings);
    return Promise.resolve(new Response("not found", { status: 404 }));
  },
} satisfies ExportedHandler<WorkerBindings>;

// The Workers runtime requires a default export for the module entry.
export default worker;
