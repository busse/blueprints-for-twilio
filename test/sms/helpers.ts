// Shared fakes for the SMS channel's tests. Every value is fictional: the
// account SID is AC plus 32 zeros, the auth token is a dummy string, and
// every phone number is in the 555-0100 to 555-0199 range.

import { createHash } from "node:crypto";

import { signData, signerHeaders } from "../channels/signing";

import { createMemoryPort, type MemoryPort } from "../../src/agent/memory-port";
import type { FirmChannel, MessageHandler } from "../../src/channels/sms/agent-connect";
import type { LogEntry, SmsDependencies } from "../../src/channels/sms/handler";
import { createMemoryRecords, type MemoryRecords } from "../../src/channels/sms/memory-records";
import { buildRoutingTable, type FirmRoute } from "../../src/channels/sms/routing";
import { createRuleBasedModel } from "../../src/agent/rule-based-model";
import { createModelTopicClassifier } from "../../src/agent/topic-classifier";
import { signingConfigurationFrom } from "../../src/channels/webhook-signature";
import { NOW, otherFirm, ownFirm } from "../agent/fixtures";
import { BINDINGS, FAKE_AUTH_TOKEN, FIRM_A, FIRM_B, type Signer } from "./firms";

export { BINDINGS, FAKE_ACCOUNT_SID, FAKE_API_KEY, FAKE_API_SECRET, FAKE_AUTH_TOKEN, FIRM_A, FIRM_B, inboundPayload } from "./firms";

export const WEBHOOK_ORIGIN = "https://sms.example.com";

/**
 * Signs a JSON webhook the way Twilio does, with node:crypto, independently
 * of the twilio package. `authToken` signs with that token, `signer` with
 * a shared key (and adds the settings header).
 */
export const signedRequest = (body: string, options: { authToken?: string; signer?: Signer; path?: string; headers?: Record<string, string> } = {}) => {
  const bodyHash = createHash("sha256").update(body, "utf8").digest("hex");
  const url = `${WEBHOOK_ORIGIN}${options.path ?? "/webhook"}?bodySHA256=${bodyHash}`;
  const signer = options.signer ?? options.authToken ?? FAKE_AUTH_TOKEN;
  return new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json", "x-twilio-signature": signData(url, signer), ...signerHeaders(signer), ...(options.headers ?? {}) },
    body,
  });
};

export type SentReply = { firm: string; conversationId: string; text: string };

/**
 * A FirmChannel that reads the payload the way the SDK's SMS channel does
 * and records each reply. One per firm, like the real instances.
 */
export const createFakeChannel = (firm: string, sent: SentReply[]): FirmChannel => ({
  deliver: async (payload, _token, handler: MessageHandler) => {
    const data = (payload as { data: { conversationId: string; author: { address: string }; recipients: { address: string }[]; content: { text: string } } }).data;
    await handler(
      {
        conversationId: data.conversationId,
        text: data.content.text,
        senderAddress: data.author.address,
        agentAddress: data.recipients[0]?.address ?? null,
      },
      async (text) => {
        sent.push({ firm, conversationId: data.conversationId, text });
      },
    );
    return "handled";
  },
});

export type Harness = {
  dependencies: SmsDependencies;
  sent: SentReply[];
  logs: LogEntry[];
  /** Work handed to waitUntil, so a test can await it. */
  pending: Promise<unknown>[];
  worlds: Record<string, MemoryPort>;
  records: Record<string, MemoryRecords>;
  opened: string[];
  settle: () => Promise<void>;
};

/** Dependencies with in-memory firms, records, a fake channel, and the rule-based model. */
export const createHarness = (bindings: Readonly<Record<string, unknown>> = BINDINGS): Harness => {
  const sent: SentReply[] = [];
  const logs: LogEntry[] = [];
  const pending: Promise<unknown>[] = [];
  const opened: string[] = [];
  const worlds: Record<string, MemoryPort> = {};
  const records: Record<string, MemoryRecords> = {};
  // One registry for both firms, like the database's unique index on the conversation id.
  const conversationRegistry = new Map<string, string>();
  for (const firm of [FIRM_A, FIRM_B]) {
    worlds[firm.slug] = createMemoryPort({ firms: [ownFirm(), otherFirm()], boundFirmId: firm.firmId, clock: () => NOW });
    const policyholderPhones = (firm.slug === FIRM_A.slug ? ownFirm() : otherFirm()).policyholders.map((holder) => holder.phone);
    records[firm.slug] = createMemoryRecords({ firmId: firm.firmId, conversationRegistry, policyholderPhones, clock: () => NOW });
  }
  const firmIdOf = (route: FirmRoute) => (route.slug === FIRM_A.slug ? FIRM_A.firmId : FIRM_B.firmId);
  const model = createRuleBasedModel();
  const dependencies: SmsDependencies = {
    signing: signingConfigurationFrom(bindings),
    routingTable: buildRoutingTable(bindings),
    openFirm: async (route) => {
      opened.push(route.slug);
      return { firmId: firmIdOf(route), port: worlds[route.slug]!.port, records: records[route.slug]!.records };
    },
    channelFor: async (route) => createFakeChannel(route.slug, sent),
    models: () => ({ model, topicClassifier: createModelTopicClassifier({ model }) }),
    clock: () => NOW,
    log: (entry) => logs.push(entry),
  };
  return {
    dependencies,
    sent,
    logs,
    pending,
    worlds,
    records,
    opened,
    settle: async () => {
      await Promise.all(pending);
    },
  };
};
