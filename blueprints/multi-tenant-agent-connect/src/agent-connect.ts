// One Twilio Agent Connect instance per firm. Each is built from that firm's
// own Conversation Orchestrator configuration id. TAC.create() reads the
// configuration, and the configuration names one Twilio Conversation Memory
// store, so each instance's memory client is bound to its firm's store for
// its whole life. Nothing a turn does can point it at another store: the
// recall function the assistant gets takes a query and nothing else.
//
// Instances are built lazily, once per isolate per firm, and cached by firm
// slug. The SDK's own server (TACServer) runs on Fastify, which doesn't run
// on Workers, so the Worker hands SMSChannel.processWebhook the webhook
// itself, after it has checked the signature and routed the firm.
//
// processWebhook() resolves before the SDK's onMessageReady callback
// finishes, so the callback records the turn it starts and deliver() waits
// for it. AsyncLocalStorage carries each request's waiter into the callback,
// so two messages on one isolate can't swap turns.
//
// deliver() gives the SDK no idempotency token. The SDK records the token
// before the reply is sent and keeps it when the reply fails, so it would
// drop Twilio's retry and the reply would never go out. The Worker keeps
// its own record of answered events.
//
// Telemetry: the SDK sends usage events unless TAC_ANALYTICS_DISABLED is
// "true". This module refuses to build an instance unless it is. The auth
// token: the SDK's schema refuses an empty one, but it uses it only in its
// own server's signature checks, which don't run here, so a fixed
// placeholder that is no credential stands in when the Worker has none.

import { AsyncLocalStorage } from "node:async_hooks";
import { SMSChannel, TAC } from "twilio-agent-connect";

import type { TenantRoute } from "./tenants";

export const SDK_AUTH_TOKEN_PLACEHOLDER = "not-configured-webhooks-use-the-shared-signing-key";

export type InboundMessage = { text: string; senderAddress: string };

/** Recalls what this firm's Conversation Memory store holds about the sender. Bound to one store. */
export type RecallMemory = (query: string) => Promise<string[]>;

/** Runs one turn and returns the reply text. */
export type MessageHandler = (message: InboundMessage, recallMemory: RecallMemory) => Promise<string>;

export type TenantChannel = {
  deliver: (payload: unknown, handler: MessageHandler) => Promise<"handled" | "not_handed_over">;
};

type Bindings = Readonly<Record<string, unknown>>;
type Waiter = { handler: MessageHandler; turn: Promise<void> | null };

const waiters = new AsyncLocalStorage<Waiter>();

const text = (bindings: Bindings, key: string): string => {
  const value = bindings[key];
  return typeof value === "string" ? value.trim() : "";
};

const createTenantChannel = async (bindings: Bindings, route: TenantRoute): Promise<TenantChannel> => {
  if (text(bindings, "TAC_ANALYTICS_DISABLED") !== "true") {
    throw new Error('TAC_ANALYTICS_DISABLED must be "true", so the Agent Connect SDK sends no usage telemetry.');
  }
  process.env["TAC_ANALYTICS_DISABLED"] = "true";
  if (route.configurationId === null || route.phoneNumber === null) throw new Error("the firm has no configuration id or number");
  const authToken = text(bindings, "TWILIO_AUTH_TOKEN");
  const tac = await TAC.create({
    config: {
      accountSid: text(bindings, "TWILIO_ACCOUNT_SID"),
      authToken: authToken === "" ? SDK_AUTH_TOKEN_PLACEHOLDER : authToken,
      apiKey: text(bindings, "TWILIO_API_KEY"),
      apiSecret: text(bindings, "TWILIO_API_SECRET"),
      conversationConfigurationId: route.configurationId,
      phoneNumber: route.phoneNumber,
    },
  });
  const smsChannel = new SMSChannel(tac);
  tac.registerChannel(smsChannel);

  tac.onMessageReady(async ({ message, author, session }) => {
    const waiter = waiters.getStore();
    if (!waiter || waiter.turn) return null;
    // The store is the one TAC.create() read from this firm's configuration.
    const recallMemory: RecallMemory = async (query) => (await tac.retrieveMemory(session, query)).observations.map((observation) => observation.content);
    waiter.turn = waiter.handler({ text: message, senderAddress: author }, recallMemory).then((reply) => smsChannel.sendResponse(session, reply));
    await waiter.turn.catch(() => undefined);
    // Null tells the SDK the reply was already sent.
    return null;
  });

  return {
    deliver: async (payload, handler) => {
      const waiter: Waiter = { handler, turn: null };
      await waiters.run(waiter, () => smsChannel.processWebhook(payload));
      if (!waiter.turn) return "not_handed_over";
      await waiter.turn;
      return "handled";
    },
  };
};

/** One cache per isolate. Each firm's instance is built once and reused. A failed build isn't cached. */
export const createTenantChannels = (bindings: Bindings) => {
  const channels = new Map<string, Promise<TenantChannel>>();
  return (route: TenantRoute): Promise<TenantChannel> => {
    const cached = channels.get(route.slug);
    if (cached) return cached;
    const created = createTenantChannel(bindings, route);
    channels.set(route.slug, created);
    created.catch(() => channels.delete(route.slug));
    return created;
  };
};
