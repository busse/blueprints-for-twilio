// Shared by the tests: the local stack's address and keys, and a webhook
// signer that plays Twilio's side with node:crypto, independently of the
// Worker's own check.

import { createHash, createHmac } from "node:crypto";

import { FAKE_ACCOUNT_SID, FAKE_SIGNING_KEY_ID, FAKE_SIGNING_SECRET, LOCAL_PUBLIC_HOST } from "../fakes/values";

export { blueprintRoot, localStack, type LocalStack } from "../scripts/local";

export type SmsOptions = {
  eventId: string;
  conversationId: string;
  from: string;
  /** The firm numbers the message was sent to. One for a real message. */
  to: readonly string[];
  text: string;
  configurationId?: string;
};

export const smsEventBody = (options: SmsOptions): string =>
  JSON.stringify({
    eventType: "COMMUNICATION_CREATED",
    data: {
      id: options.eventId,
      conversationId: options.conversationId,
      accountId: FAKE_ACCOUNT_SID,
      ...(options.configurationId ? { configurationId: options.configurationId } : {}),
      author: { address: options.from, channel: "SMS", participantId: "conv_participant_customer0001" },
      recipients: options.to.map((address) => ({ address, channel: "SMS", participantId: "conv_participant_agent0001" })),
      content: { type: "TEXT", text: options.text },
    },
  });

/**
 * A Conversation Orchestrator webhook as a tunnel delivers it: sent over
 * http:// to the given origin, signed over https:// on the public host,
 * with the shared key, and with bodySHA256 in the URL.
 */
export const signedWebhook = (origin: string, body: string, options: { forged?: boolean; headers?: Record<string, string> } = {}) => {
  const query = `?bodySHA256=${createHash("sha256").update(body, "utf8").digest("hex")}`;
  const signature = createHmac("sha256", FAKE_SIGNING_SECRET).update(`https://${LOCAL_PUBLIC_HOST}/webhook${query}`, "utf8").digest("base64");
  return {
    url: `${origin}/webhook${query}`,
    init: {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-twilio-signature": options.forged ? "AAAA" : signature,
        "x-twilio-webhooks-signature-settings": `key=${FAKE_SIGNING_KEY_ID},algorithm=HMAC_SHA256`,
        ...(options.headers ?? {}),
      },
      body,
    },
  };
};
