// Spike Worker that hosts the Agent Connect SMS channel without TACServer.
// Every outbound request is answered by local fakes (see fake-twilio.ts).

import "./install-outbound-interceptor.js";
import twilio from "twilio";
import { shutdownAnalytics } from "twilio-agent-connect";
import { getAgentConnectRuntime, type SpikeEnvironment } from "./agent-connect-runtime.js";
import { countOutboundCalls, listOutboundCalls } from "./outbound-interceptor.js";

const TURN_TIMEOUT_MILLISECONDS = 5_000;

const jsonResponse = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

// Conversation Orchestrator posts JSON and signs the URL, which carries a
// bodySHA256 query parameter. This mirrors TACServer.validateRequestSignature.
const isValidJsonWebhookSignature = (request: Request, rawBody: string, authToken: string): boolean => {
  const signature = request.headers.get("x-twilio-signature") ?? "";
  const hasBodyHash = new URL(request.url).searchParams.has("bodySHA256");
  return hasBodyHash && twilio.validateRequestWithBody(authToken, signature, request.url, rawBody);
};

const readConversationId = (payload: unknown): string | undefined => {
  if (typeof payload !== "object" || payload === null) return undefined;
  const data = (payload as { data?: { conversationId?: unknown } }).data;
  return typeof data?.conversationId === "string" ? data.conversationId : undefined;
};

const handleConversationWebhook = async (
  request: Request,
  environment: SpikeEnvironment,
): Promise<Response> => {
  const rawBody = await request.text();
  if (!isValidJsonWebhookSignature(request, rawBody, environment.TWILIO_AUTH_TOKEN)) {
    return jsonResponse(403, { error: "Invalid webhook signature" });
  }
  const payload: unknown = JSON.parse(rawBody);
  const conversationId = readConversationId(payload);
  if (conversationId === undefined) {
    return jsonResponse(400, { error: "Missing data.conversationId" });
  }

  const firstCallIndex = countOutboundCalls();
  const runtime = await getAgentConnectRuntime(environment);
  const turn = runtime.waitForTurn(conversationId, TURN_TIMEOUT_MILLISECONDS);
  const idempotencyToken = request.headers.get("i-twilio-idempotency-token") ?? undefined;

  // TACServer acknowledges first and processes afterwards. This spike awaits
  // the whole turn so the test can read the reply and the outbound calls.
  await runtime.smsChannel.processWebhook(payload, idempotencyToken);
  try {
    const reply = await turn;
    // Segment queues events and flushes on a timer. In workerd that timer
    // and the queued promises do not survive the end of the request, so the
    // only flush that sends anything is one inside the same request. With
    // TAC_ANALYTICS_DISABLED=true there is no Segment client and this does
    // nothing.
    await shutdownAnalytics();
    return jsonResponse(200, { reply, outboundCalls: listOutboundCalls(firstCallIndex) });
  } catch (error) {
    return jsonResponse(500, {
      error: error instanceof Error ? error.message : String(error),
      outboundCalls: listOutboundCalls(firstCallIndex),
    });
  }
};

// Twilio's classic Messaging webhook (form-encoded From, To, Body). The SDK
// has no handler for this shape. The route only checks the signature so the
// spike can show that twilio.validateRequest runs in workerd.
const handleClassicMessagingWebhook = async (
  request: Request,
  environment: SpikeEnvironment,
): Promise<Response> => {
  const formData = await request.formData();
  const parameters: Record<string, string> = {};
  formData.forEach((value, key) => {
    if (typeof value === "string") parameters[key] = value;
  });
  const signature = request.headers.get("x-twilio-signature") ?? "";
  const isValid = twilio.validateRequest(environment.TWILIO_AUTH_TOKEN, signature, request.url, parameters);
  if (!isValid) {
    return jsonResponse(403, { error: "Invalid webhook signature" });
  }
  return jsonResponse(501, {
    signatureValid: true,
    error: "Agent Connect has no handler for classic form-encoded Messaging webhooks",
  });
};

export default {
  async fetch(request: Request, environment: SpikeEnvironment): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (request.method === "GET" && pathname === "/health") {
      return jsonResponse(200, { status: "ok" });
    }
    if (request.method === "GET" && pathname === "/outbound-calls") {
      return jsonResponse(200, { outboundCalls: listOutboundCalls() });
    }
    if (request.method === "POST" && pathname === "/webhook") {
      return handleConversationWebhook(request, environment);
    }
    if (request.method === "POST" && pathname === "/messaging-webhook") {
      return handleClassicMessagingWebhook(request, environment);
    }
    return jsonResponse(404, { error: "Not found" });
  },
} satisfies ExportedHandler<SpikeEnvironment>;
