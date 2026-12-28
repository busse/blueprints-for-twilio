// POST /webhook: the Twilio Conversation Orchestrator webhook. A text message
// to the number arrives here as a COMMUNICATION_CREATED event, signed, with a
// JSON body. The Worker checks the signature, hands the body to the Agent
// Connect SMS channel, answers through the Actions API, and only then
// responds to Twilio.
//
// Why the request is held open: processWebhook() resolves before the SDK's
// onMessageReady callback finishes, because the channel doesn't await it. A
// Worker that responded when processWebhook() returned could be stopped
// before the reply went out. So the callback records the turn it starts,
// and the Worker awaits that turn. AsyncLocalStorage carries each request's
// waiter into the callback, so two messages on one isolate can't swap turns.
//
// Duplicates: Twilio retries a webhook it didn't get a quick 200 for. This
// Worker remembers the event ids it answered, in this isolate's memory only.
// It doesn't pass Twilio's idempotency token to the SDK. The SDK records the
// token before the reply is sent and keeps it when the reply fails, so it
// would drop the retry and the reply would never go out. A retry that
// arrives while the first turn is still running gets a 503, so Twilio sends
// it again.
// A retry that lands on another isolate, or after this one restarts, is
// answered again. A production app needs a shared record of processed
// events, such as a database row claimed before the turn runs.

import { AsyncLocalStorage } from "node:async_hooks";
import type { SMSChannel } from "twilio-agent-connect";

import { createSmsRuntime } from "./agent-connect";
import { answerCaller, selectModel } from "./assistant";
import { logSignature, signatureHeadersOf, signingConfigurationFrom, verifyTwilioSignature } from "./signature";

export const SMS_WEBHOOK_PATH = "/webhook";
const MAX_BODY_BYTES = 64 * 1024;
/** How many answered event ids one isolate remembers. */
const REMEMBERED_EVENTS = 1_000;

type Bindings = Readonly<Record<string, unknown>>;

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

const answeredEventIds = new Set<string>();
const eventIdsInProgress = new Set<string>();
const turns = new AsyncLocalStorage<{ turn: Promise<void> | null; reply: (text: string) => Promise<string> }>();
let runtime: Promise<SMSChannel> | null = null;

/** The event id of an inbound SMS, or null for anything this route doesn't answer. */
export const inboundSmsEventId = (payload: unknown): string | null => {
  const event = payload as { eventType?: unknown; data?: { id?: unknown; author?: { channel?: unknown } } } | null;
  if (event?.eventType !== "COMMUNICATION_CREATED" || event.data?.author?.channel !== "SMS") return null;
  return typeof event.data.id === "string" && event.data.id !== "" ? event.data.id : null;
};

const rememberAnswered = (eventId: string): void => {
  answeredEventIds.add(eventId);
  if (answeredEventIds.size > REMEMBERED_EVENTS) answeredEventIds.delete(answeredEventIds.values().next().value ?? "");
};

const smsChannelFor = (bindings: Bindings): Promise<SMSChannel> => {
  runtime ??= createSmsRuntime(bindings).then(({ tac, smsChannel }) => {
    tac.onMessageReady(async ({ message, session }) => {
      const waiter = turns.getStore();
      if (!waiter || waiter.turn) return null;
      waiter.turn = waiter.reply(message).then((reply) => smsChannel.sendResponse(session, reply));
      await waiter.turn.catch(() => undefined);
      // Null tells the SDK the reply was already sent.
      return null;
    });
    return smsChannel;
  });
  runtime.catch(() => {
    runtime = null;
  });
  return runtime;
};

export const handleSmsWebhook = async (request: Request, bindings: Bindings): Promise<Response> => {
  if (request.method !== "POST") return json(405, { error: "method not allowed" });
  if (Number(request.headers.get("content-length") ?? "0") > MAX_BODY_BYTES) return json(413, { error: "request body too large" });
  const rawBody = await request.text();
  if (rawBody.length > MAX_BODY_BYTES) return json(413, { error: "request body too large" });

  const verdict = await verifyTwilioSignature(signingConfigurationFrom(bindings), {
    candidates: [{ url: request.url, parameters: {} }],
    ...signatureHeadersOf(request.headers),
    rawBody,
  });
  logSignature(SMS_WEBHOOK_PATH, verdict);
  if (!verdict.accepted) return json(403, { error: "forbidden" });

  let payload: unknown;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return json(400, { error: "the body is not JSON" });
  }
  // Call events and other updates arrive here too. Only an inbound SMS gets a turn.
  const eventId = inboundSmsEventId(payload);
  if (eventId === null) return json(200, { status: "ignored" });
  if (answeredEventIds.has(eventId)) return json(200, { status: "duplicate" });
  if (eventIdsInProgress.has(eventId)) return json(503, { error: "the reply is still being sent" });

  eventIdsInProgress.add(eventId);
  try {
    const model = selectModel(bindings);
    const smsChannel = await smsChannelFor(bindings);
    const waiter = { turn: null as Promise<void> | null, reply: (text: string) => answerCaller(model, [{ role: "caller", text }]) };
    await turns.run(waiter, () => smsChannel.processWebhook(payload));
    if (!waiter.turn) return json(200, { status: "not_handed_over" });
    await waiter.turn;
  } catch (error) {
    console.error(JSON.stringify({ event: "sms.turn_failed", event_id: eventId, error: error instanceof Error ? error.message.slice(0, 120) : "unknown" }));
    return json(500, { error: "the reply could not be sent" });
  } finally {
    eventIdsInProgress.delete(eventId);
  }
  rememberAnswered(eventId);
  console.log(JSON.stringify({ event: "sms.answered", event_id: eventId }));
  return json(200, { status: "answered" });
};
