// The Twilio Agent Connect side of the SMS channel. Each firm gets its own
// Agent Connect instance, built from that firm's Conversation Configuration
// id. One instance means one Conversation Configuration, which means one
// Twilio Conversation Memory store, so no firm's instance can read another
// firm's memory. Instances are created lazily, once per isolate per firm,
// and cached by firm slug.
//
// The SDK's own server (TACServer) is built on Fastify and isn't used. The
// Worker hands the parsed webhook to SMSChannel.processWebhook itself,
// after it has checked the signature, routed the firm, and claimed the
// event. Two things about the SDK shape this module:
//
// 1. processWebhook() returns before the onMessageReady callback finishes,
//    because the channel doesn't await it. So this module doesn't trust
//    processWebhook() to mean "done". The callback records the turn it
//    started on the delivery that caused it, and deliver() waits for that.
// 2. The callback receives no reference to the request that caused it. The
//    delivery is carried to it with AsyncLocalStorage, which follows the
//    async calls from processWebhook into the callback, so two webhooks for
//    the same conversation on the same isolate can't swap turns.
//
// The auth token: the SDK's configuration schema refuses an empty
// authToken, but the SDK reads it only in its own server's signature checks
// (TACServer, not used here) and in getBasicAuthCredentials, which nothing
// in the SDK calls. Its REST calls use the API key. The Worker checks
// signatures itself (../webhook-signature.ts). So when no auth token is
// configured, the SDK gets SDK_AUTH_TOKEN_PLACEHOLDER, a fixed string that
// is no credential. If a later SDK version sent it to Twilio, that request
// would fail with 401, and nothing would be signed or accepted with it.
//
// Telemetry: the SDK sends usage events to Segment unless
// TAC_ANALYTICS_DISABLED is "true". This module refuses to build an
// instance unless that binding is "true", and copies it into process.env,
// where the SDK reads it.

import { AsyncLocalStorage } from "node:async_hooks";
import { SMSChannel, TAC } from "twilio-agent-connect";

import type { FirmRoute } from "./routing";

export type InboundMessage = {
  conversationId: string;
  text: string;
  /** The sender's address, as the SDK read it from the webhook. */
  senderAddress: string;
  /** The firm number the SDK says the message was sent to, when it knows. */
  agentAddress: string | null;
};

/** Runs one turn and sends its reply, if any, with sendReply. */
export type MessageHandler = (message: InboundMessage, sendReply: (text: string) => Promise<void>) => Promise<void>;

export type DeliveryOutcome =
  /** The SDK surfaced the message and the handler finished. */
  | "handled"
  /** The SDK dropped the webhook (its own duplicate cache, its own message, an unknown number). */
  | "not_handed_over";

export type FirmChannel = {
  deliver: (payload: unknown, idempotencyToken: string | undefined, handler: MessageHandler) => Promise<DeliveryOutcome>;
};

export type FirmChannelFactory = (route: FirmRoute) => Promise<FirmChannel>;

export type AgentConnectSettings = {
  accountSid: string;
  authToken: string;
  apiKey: string;
  apiSecret: string;
  analyticsDisabled: string | undefined;
};

/** What the SDK gets as its authToken when none is configured. Never a credential. */
export const SDK_AUTH_TOKEN_PLACEHOLDER = "not-configured-webhooks-use-the-shared-signing-key";

/** The configured auth token, or the placeholder when it's empty. */
export const sdkAuthTokenOf = (authToken: string): string => (authToken.length > 0 ? authToken : SDK_AUTH_TOKEN_PLACEHOLDER);

type Delivery = { handler: MessageHandler; turn: Promise<void> | null };

const deliveries = new AsyncLocalStorage<Delivery>();

/** Throws when telemetry isn't switched off. Never reads or logs a secret. */
export const requireAnalyticsDisabled = (value: string | undefined): void => {
  if (value !== "true") {
    throw new Error("TAC_ANALYTICS_DISABLED must be \"true\" before the SMS channel starts");
  }
  if (typeof process !== "undefined" && process.env) process.env["TAC_ANALYTICS_DISABLED"] = "true";
};

const createFirmChannel = async (route: FirmRoute, settings: AgentConnectSettings): Promise<FirmChannel> => {
  requireAnalyticsDisabled(settings.analyticsDisabled);
  if (route.configurationId === null) throw new Error("the firm has no Conversation Configuration id");
  const tac = await TAC.create({
    config: {
      accountSid: settings.accountSid,
      authToken: sdkAuthTokenOf(settings.authToken),
      apiKey: settings.apiKey,
      apiSecret: settings.apiSecret,
      conversationConfigurationId: route.configurationId,
      ...(route.phoneNumber ? { phoneNumber: route.phoneNumber } : {}),
    },
  });
  const smsChannel = new SMSChannel(tac);
  tac.registerChannel(smsChannel);

  // Returning null turns off the SDK's auto-send. The handler sends the
  // reply itself, so it can record what it sent.
  tac.onMessageReady(async ({ conversationId, message, author, session }) => {
    const delivery = deliveries.getStore();
    if (!delivery || delivery.turn) return null;
    const turn = delivery.handler(
      {
        conversationId,
        text: message,
        senderAddress: author,
        agentAddress: session.aiAgentInfo?.address ?? null,
      },
      (text) => smsChannel.sendResponse(session, text),
    );
    delivery.turn = turn;
    // The error goes to deliver(), not to the SDK's logger, which could
    // write message details to the Worker's logs.
    await turn.catch(() => undefined);
    return null;
  });

  return {
    deliver: async (payload, idempotencyToken, handler) => {
      const delivery: Delivery = { handler, turn: null };
      await deliveries.run(delivery, () => smsChannel.processWebhook(payload, idempotencyToken));
      if (!delivery.turn) return "not_handed_over";
      await delivery.turn;
      return "handled";
    },
  };
};

/** One factory per isolate. Each firm's instance is built once and reused. */
export const createAgentConnectChannels = (settings: AgentConnectSettings): FirmChannelFactory => {
  const channels = new Map<string, Promise<FirmChannel>>();
  return (route) => {
    const cached = channels.get(route.slug);
    if (cached) return cached;
    const created = createFirmChannel(route, settings);
    channels.set(route.slug, created);
    created.catch(() => channels.delete(route.slug));
    return created;
  };
};
