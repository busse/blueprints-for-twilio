// Spike Worker for the Agent Connect voice channel. It checks Twilio
// signatures, then routes every request for a call (incoming-call webhook,
// Conversation Relay socket, action callback, status callback) to the one
// Durable Object named by that call's CallSid. Every outbound request is
// answered by local fakes (see fake-twilio.ts).

import "./install-outbound-interceptor.js";
import twilio from "twilio";
import { CallSessionObject, type SpikeEnvironment } from "./call-session-object.js";
import { listOutboundCalls } from "./outbound-interceptor.js";

export { CallSessionObject };

const jsonResponse = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const FORM_ROUTES = new Set(["/twiml", "/conversation-relay-callback", "/twilio/call-events/status"]);
const CALL_SID_PATTERN = /^CA[0-9a-f]{32}$/;

const readFormFields = async (request: Request): Promise<Record<string, string>> => {
  const formData = await request.formData();
  const fields: Record<string, string> = {};
  formData.forEach((value, key) => {
    if (typeof value === "string") fields[key] = value;
  });
  return fields;
};

const getCallStub = (environment: SpikeEnvironment, callSid: string) =>
  environment.CALL_SESSIONS.get(environment.CALL_SESSIONS.idFromName(callSid));

// Form webhooks are signed over the full URL plus the sorted form fields.
const handleFormWebhook = async (request: Request, environment: SpikeEnvironment): Promise<Response> => {
  const rawBody = await request.text();
  const fields = await readFormFields(
    new Request(request.url, { method: "POST", headers: request.headers, body: rawBody }),
  );
  const signature = request.headers.get("x-twilio-signature") ?? "";
  if (!twilio.validateRequest(environment.TWILIO_AUTH_TOKEN, signature, request.url, fields)) {
    return jsonResponse(403, { error: "Invalid webhook signature" });
  }
  const callSid = fields["CallSid"] ?? "";
  if (!CALL_SID_PATTERN.test(callSid)) {
    return jsonResponse(400, { error: "Missing or malformed CallSid" });
  }
  const { pathname } = new URL(request.url);
  const objectPath = pathname === "/twiml" ? "/incoming-call" : pathname;
  return getCallStub(environment, callSid).fetch(`https://call-session${objectPath}`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: rawBody,
  });
};

// Mirrors TACServer's WebSocket check: the signature covers wss://host/path
// with the query string passed as parameters.
const handleWebSocketUpgrade = (request: Request, environment: SpikeEnvironment): Response | Promise<Response> => {
  if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
    return jsonResponse(426, { error: "Expected a WebSocket upgrade" });
  }
  const url = new URL(request.url);
  const parameters: Record<string, string> = {};
  url.searchParams.forEach((value, key) => {
    parameters[key] = value;
  });
  const signedUrl = `wss://${url.host}${url.pathname}`;
  const signature = request.headers.get("x-twilio-signature") ?? "";
  if (!twilio.validateRequest(environment.TWILIO_AUTH_TOKEN, signature, signedUrl, parameters)) {
    return jsonResponse(403, { error: "Invalid WebSocket signature" });
  }
  const callSid = parameters["callSid"] ?? "";
  if (!CALL_SID_PATTERN.test(callSid)) {
    return jsonResponse(400, { error: "Missing or malformed callSid" });
  }
  return getCallStub(environment, callSid).fetch(`https://call-session/ws`, {
    headers: { upgrade: "websocket" },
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
    if (request.method === "POST" && FORM_ROUTES.has(pathname)) {
      return handleFormWebhook(request, environment);
    }
    if (request.method === "GET" && pathname === "/ws") {
      return handleWebSocketUpgrade(request, environment);
    }
    // Diagnostics and controls for the spike tests. A real deployment would
    // not expose these without authentication.
    const stateMatch = /^\/calls\/([^/]+)\/state$/.exec(pathname);
    if (request.method === "GET" && stateMatch?.[1] !== undefined && CALL_SID_PATTERN.test(stateMatch[1])) {
      return getCallStub(environment, stateMatch[1]).fetch("https://call-session/state");
    }
    const hangUpMatch = /^\/calls\/([^/]+)\/hang-up$/.exec(pathname);
    if (request.method === "POST" && hangUpMatch?.[1] !== undefined && CALL_SID_PATTERN.test(hangUpMatch[1])) {
      return getCallStub(environment, hangUpMatch[1]).fetch("https://call-session/hang-up", { method: "POST" });
    }
    return jsonResponse(404, { error: "Not found" });
  },
} satisfies ExportedHandler<SpikeEnvironment>;
