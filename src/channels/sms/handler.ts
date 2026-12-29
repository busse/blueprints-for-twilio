// POST /webhook: one Twilio Conversation Orchestrator webhook in, at most
// one reply out. The order of the checks is the design, and each step does
// no work for a request that failed an earlier one.
//
// 1. Method and size. Bodies over MAX_WEBHOOK_BODY_BYTES are refused unread.
// 2. Signature, with the shared key or the auth token (../webhook-signature.ts).
//    A request that fails validation gets 403. Nothing is parsed or routed,
//    and the log says only which kind of secret was expected and why.
// 3. Shape. Anything but an SMS COMMUNICATION_CREATED is acknowledged and
//    ignored, and so is a message the firms' own numbers sent.
// 4. Routing (routing.ts). A refusal gets 403 and a routing error in the
//    log, and no work is done.
// 5. Acknowledge with 200, and run the turn under waitUntil.
//
// The turn, under waitUntil:
// a. Sign in as the routed firm's agent account (agent-session.ts).
// b. Claim the event in the database. A duplicate or an event another
//    delivery is working on stops here, so a retry on another isolate does
//    no second write and sends no second reply.
// c. Record which Twilio conversation the message belongs to, for this firm
//    (channel_conversations). A conversation already recorded for another
//    firm is a routing error: the turn stops there, with no reply.
// d. Hand the webhook to the firm's Agent Connect SMS channel, which calls
//    back with the message. Load the carried state, run handleTurn, send
//    the reply, save the state, and record the receipt. A sender whose
//    number is no policyholder's gets a handoff for the number, at most one
//    a day (the database decides).
// e. Mark the event completed.
//
// The time budget: Cloudflare keeps waitUntil work alive for up to 30
// seconds after the response is sent. This module designs for 25, and logs
// a turn that runs past that. See docs/sms-channel.md.

import { handleTurn } from "../../agent/turn";
import { unmatchedHandoffSummary } from "../../domain/handoffs";
import { isTextOptOut, TEXT_OPT_OUT_REPLY } from "../../reminders/opt-out";
import type { TopicClassifier } from "../../agent/guardrail";
import type { LanguageModel } from "../../agent/model";
import type { SchedulingPort } from "../../agent/ports";
import type { DeliveryOutcome, FirmChannel } from "./agent-connect";
import { readInboundSmsEvent, type InboundSmsEvent } from "./inbound-event";
import { stateAsSeen, type ConversationRecords } from "./records";
import { isFirmNumber, routeEvent, type FirmRoute, type RoutingTable } from "./routing";
import { signatureHeadersOf, signatureLogEntry, type SignatureLogEntry, type WebhookSigningConfiguration } from "../webhook-signature";
import { verifyConversationWebhook } from "./signature";

export const SMS_WEBHOOK_PATH = "/webhook";

/** Orchestrator webhook bodies are small JSON. This leaves plenty of room. */
export const MAX_WEBHOOK_BODY_BYTES = 64 * 1024;

/** Cloudflare's documented limit for waitUntil work after the response. */
export const WAIT_UNTIL_LIMIT_MS = 30_000;

/** What this channel designs a turn to fit in, below the platform's limit. */
export const TURN_DEADLINE_MS = 25_000;

export type FirmWorkspace = {
  firmId: string;
  port: SchedulingPort;
  records: ConversationRecords;
};

export type LogEntry =
  | SignatureLogEntry
  | {
      event:
        | "sms.ignored"
        | "sms.invalid"
        | "sms.routing_refused"
        | "sms.duplicate"
        | "sms.turn_done"
        | "sms.not_handed_over"
        | "sms.turn_failed"
        | "sms.turn_over_deadline"
        | "sms.configuration_error"
        | "sms.unknown_sender"
        | "sms.records_failed"
        | "sms.opted_out";
      [field: string]: string | number | boolean | null;
    };

export type SmsDependencies = {
  /** The shared key, the auth token, or both. Never logged. */
  signing: WebhookSigningConfiguration;
  routingTable: RoutingTable;
  /** Signs in as the firm's agent and binds the port and the records to it. */
  openFirm: (route: FirmRoute) => Promise<FirmWorkspace>;
  channelFor: (route: FirmRoute) => Promise<FirmChannel>;
  /** Built on first use, after the signature and routing checks. Throws on a configuration error. */
  models: () => { model: LanguageModel; topicClassifier?: TopicClassifier };
  clock: () => Date;
  log: (entry: LogEntry) => void;
};

const json = (body: unknown, status: number): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });

/** The last two digits only, so logs can tell numbers apart without holding them. */
export const maskNumber = (address: string): string => `***${address.slice(-2)}`;

/** Reads the body as text, refusing to read more than the limit. */
export const readBodyWithin = async (request: Request, limit: number): Promise<string | null> => {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > limit) return null;
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
};

const errorName = (error: unknown): string => (error instanceof Error ? error.message.slice(0, 120) : "unknown error");

/** Runs one routed delivery to the end. Never throws. Exported for tests. */
export const processDelivery = async (
  dependencies: SmsDependencies,
  route: FirmRoute,
  event: InboundSmsEvent,
  payload: unknown,
  idempotencyToken: string | undefined,
): Promise<{ status: "done" | "duplicate" | "not_handed_over" | "refused" | "failed"; outcome: string | null }> => {
  const { log } = dependencies;
  const base = { firm: route.slug, event_id: event.eventId };
  let stage = "models";
  try {
    const { model, topicClassifier } = dependencies.models();
    stage = "sign_in";
    const workspace = await dependencies.openFirm(route);
    stage = "claim";
    const claim = await workspace.records.claimEvent(event.eventId);
    if (claim !== "claimed") {
      log({ event: "sms.duplicate", ...base, claim });
      return { status: "duplicate", outcome: null };
    }
    stage = "conversation";
    // The conversation id is from the signed body, and the firm is the one
    // routing chose. The sender's number lets the database link the
    // policyholder. Neither is logged.
    let conversation: Awaited<ReturnType<typeof workspace.records.recordConversation>> | "failed";
    try {
      conversation = await workspace.records.recordConversation({
        conversationId: event.conversationId,
        channel: "sms",
        phone: event.senderAddress,
        callSid: null,
      });
    } catch (error) {
      conversation = "failed";
      log({ event: "sms.records_failed", ...base, record: "channel_conversation", error: errorName(error) });
    }
    if (conversation === "another_firm") {
      log({ event: "sms.routing_refused", ...base, reason: "conversation_of_another_firm" });
      await workspace.records.completeEvent(event.eventId, "routing_refused");
      return { status: "refused", outcome: null };
    }
    stage = "channel";
    const channel = await dependencies.channelFor(route);
    let outcome: string | null = null;
    let droppedParameters: readonly string[] = [];
    stage = "deliver";
    const delivered: DeliveryOutcome = await channel.deliver(payload, idempotencyToken, async (message, sendReply) => {
      // The SDK read the same signed body. If it disagrees about who sent
      // the message or which number it went to, nothing is done.
      if (message.conversationId !== event.conversationId || message.senderAddress !== event.senderAddress) {
        throw new Error("the SDK surfaced a different message than the one routed");
      }
      if (route.phoneNumber !== null && message.agentAddress !== null && message.agentAddress !== route.phoneNumber) {
        throw new Error("the SDK resolved a different firm number than the one routed");
      }
      // A text that is only STOP (or another of Twilio's opt-out keywords)
      // opts the number out of texts in code, gets one confirmation, and
      // never reaches the conversation core (src/reminders/opt-out.ts).
      if (isTextOptOut(message.text) && workspace.records.recordOptOut) {
        const opted = await workspace.records.recordOptOut({ phone: event.senderAddress, channel: "sms" });
        await sendReply(TEXT_OPT_OUT_REPLY);
        outcome = "opted_out";
        log({ event: "sms.opted_out", ...base, policyholders: opted });
        return;
      }
      const state = await workspace.records.loadState(event.senderAddress);
      const result = await handleTurn(
        {
          firmId: workspace.firmId,
          senderPhone: event.senderAddress,
          message: message.text,
          channel: "sms",
          receivedAt: dependencies.clock(),
          ...(state ? { state: stateAsSeen(state, event.createdAt) } : {}),
        },
        { port: workspace.port, model, ...(topicClassifier ? { topicClassifier } : {}) },
      );
      if (result.reply.length > 0) await sendReply(result.reply);
      if (result.receipt.appointmentId !== null) await workspace.records.saveState(event.senderAddress, result.nextState);
      await workspace.records.recordReceipt(result.receipt);
      outcome = result.outcome;
      droppedParameters = result.receipt.droppedParameters ?? [];
      if (result.flags.includes("unknown_sender")) {
        // A person can follow up on the number. The log names the answer,
        // never the number.
        try {
          const handoff = await workspace.records.recordUnmatchedHandoff({
            phone: event.senderAddress,
            channel: "sms",
            summary: unmatchedHandoffSummary("sms"),
          });
          log({ event: "sms.unknown_sender", ...base, handoff });
        } catch (error) {
          log({ event: "sms.records_failed", ...base, record: "unmatched_handoff", error: errorName(error) });
        }
      }
    });
    stage = "complete";
    await workspace.records.completeEvent(event.eventId, delivered === "handled" ? (outcome ?? "no_action") : "not_handed_over");
    if (delivered === "not_handed_over") {
      log({ event: "sms.not_handed_over", ...base });
      return { status: "not_handed_over", outcome: null };
    }
    // Parameter names only, such as output_config.effort, when the model
    // rejected one and the call was sent again without it. No content.
    log({ event: "sms.turn_done", ...base, outcome, ...(droppedParameters.length > 0 ? { dropped_parameters: droppedParameters.join(",") } : {}) });
    return { status: "done", outcome };
  } catch (error) {
    // The event stays claimed. A retry after the claim's lease runs again.
    log({ event: "sms.turn_failed", ...base, stage, error: errorName(error) });
    return { status: "failed", outcome: null };
  }
};

/** Keeps the turn alive with waitUntil and logs one that runs past the design deadline. */
const withDeadline = <Value>(work: Promise<Value>, deadlineMs: number, onLate: () => void): Promise<Value> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>(() => {
    timer = setTimeout(onLate, deadlineMs);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
};

export const handleSmsWebhook = async (
  request: Request,
  dependencies: SmsDependencies,
  waitUntil: (work: Promise<unknown>) => void,
): Promise<Response> => {
  if (request.method !== "POST") return json({ error: "method not allowed" }, 405);
  const rawBody = await readBodyWithin(request, MAX_WEBHOOK_BODY_BYTES);
  if (rawBody === null) return json({ error: "request body too large" }, 413);

  const headers = signatureHeadersOf(request.headers);
  const signatureCheck = await verifyConversationWebhook({
    url: request.url,
    rawBody,
    signature: headers.signature,
    settingsHeader: headers.settingsHeader,
    signing: dependencies.signing,
  });
  dependencies.log(signatureLogEntry(SMS_WEBHOOK_PATH, signatureCheck, headers.betaSettingsHeader));
  if (!signatureCheck.accepted) return json({ error: "forbidden" }, 403);

  let payload: unknown;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    dependencies.log({ event: "sms.invalid", reason: "the body is not JSON" });
    return json({ error: "the body is not JSON" }, 400);
  }
  const reading = readInboundSmsEvent(payload);
  if (reading.kind === "invalid") {
    dependencies.log({ event: "sms.invalid", reason: reading.reason });
    return json({ error: reading.reason }, 400);
  }
  if (reading.kind === "ignored") {
    dependencies.log({ event: "sms.ignored", reason: reading.reason });
    return json({ status: "ignored" }, 200);
  }
  const event = reading.event;
  if (isFirmNumber(dependencies.routingTable, event.senderAddress)) {
    dependencies.log({ event: "sms.ignored", reason: "sent_by_a_firm_number", event_id: event.eventId });
    return json({ status: "ignored" }, 200);
  }

  const decision = routeEvent(dependencies.routingTable, event);
  if (decision.kind === "refused") {
    dependencies.log({
      event: "sms.routing_refused",
      reason: decision.reason,
      event_id: event.eventId,
      configuration_id: event.configurationId,
      recipients: event.recipientAddresses.map(maskNumber).join(","),
    });
    return json({ error: "the event could not be routed to a firm" }, 403);
  }

  const idempotencyToken = request.headers.get("i-twilio-idempotency-token") ?? undefined;
  const route = decision.route;
  waitUntil(
    withDeadline(processDelivery(dependencies, route, event, payload, idempotencyToken), TURN_DEADLINE_MS, () =>
      dependencies.log({ event: "sms.turn_over_deadline", firm: route.slug, event_id: event.eventId, deadline_ms: TURN_DEADLINE_MS }),
    ),
  );
  return json({ status: "accepted" }, 200);
};
