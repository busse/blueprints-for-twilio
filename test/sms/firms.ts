// Fictional firms, numbers, and fake Twilio values for the SMS channel's
// tests. The account SID is AC plus 32 zeros, the tokens are dummy strings,
// and every phone number is in the 555-0100 to 555-0199 range. No I/O, so
// the test Workers can import it too.

import { OTHER, OTHER_FIRM_ID, OWN, OWN_FIRM_ID } from "../agent/fixtures";

export const FAKE_ACCOUNT_SID = `AC${"0".repeat(32)}`;
export const FAKE_AUTH_TOKEN = "dummy-auth-token-for-local-tests";
export const FAKE_API_KEY = `SK${"0".repeat(32)}`;
export const FAKE_API_SECRET = "dummy-api-secret-for-local-tests";

/** Firm A is the agent fixtures' own firm, firm B the other one. */
export const FIRM_A = {
  slug: "saltmarsh",
  keySuffix: "SALTMARSH",
  firmId: OWN_FIRM_ID,
  configurationId: `conv_configuration_${"a".repeat(26)}`,
  number: "+15555550101",
  policyholderPhone: OWN.phone,
} as const;

export const FIRM_B = {
  slug: "fernbrook",
  keySuffix: "FERNBROOK",
  firmId: OTHER_FIRM_ID,
  configurationId: `conv_configuration_${"b".repeat(26)}`,
  number: "+15555550102",
  policyholderPhone: OTHER.phone,
} as const;

export const BINDINGS: Readonly<Record<string, string>> = {
  TWILIO_ACCOUNT_SID: FAKE_ACCOUNT_SID,
  TWILIO_AUTH_TOKEN: FAKE_AUTH_TOKEN,
  TWILIO_API_KEY: FAKE_API_KEY,
  TWILIO_API_SECRET: FAKE_API_SECRET,
  TAC_ANALYTICS_DISABLED: "true",
  AGENT_MODEL: "scripted",
  [`TWILIO_CONVERSATION_CONFIGURATION_ID_${FIRM_A.keySuffix}`]: FIRM_A.configurationId,
  [`TWILIO_PHONE_NUMBER_${FIRM_A.keySuffix}`]: FIRM_A.number,
  [`TWILIO_CONVERSATION_CONFIGURATION_ID_${FIRM_B.keySuffix}`]: FIRM_B.configurationId,
  [`TWILIO_PHONE_NUMBER_${FIRM_B.keySuffix}`]: FIRM_B.number,
};

/** A fictional shared signing key, in the documented id shape: webhooks_sharedkey_ and 26 characters. */
export const FAKE_SIGNING_KEY_ID = `webhooks_sharedkey_${"0".repeat(26)}`;
export const FAKE_SIGNING_SECRET = "dummy-shared-signing-secret-for-local-tests";

/** How a test signs a webhook with the shared key. A plain string signs with that auth token. */
export type SharedKeySigner = { keyId: string; secret: string; algorithm: "HMAC_SHA1" | "HMAC_SHA256" };
export type Signer = string | SharedKeySigner;

export const SHARED_KEY_SIGNER: SharedKeySigner = { keyId: FAKE_SIGNING_KEY_ID, secret: FAKE_SIGNING_SECRET, algorithm: "HMAC_SHA256" };

/** The usual bindings with the shared key in place of the auth token. */
export const SHARED_KEY_ONLY_BINDINGS: Readonly<Record<string, string>> = Object.fromEntries([
  ...Object.entries(BINDINGS).filter(([key]) => key !== "TWILIO_AUTH_TOKEN"),
  ["TWILIO_WEBHOOK_SIGNING_KEY_ID", FAKE_SIGNING_KEY_ID],
  ["TWILIO_WEBHOOK_SIGNING_SECRET", FAKE_SIGNING_SECRET],
]);

let communicationCounter = 0;

/** A Conversation Orchestrator COMMUNICATION_CREATED body, written from the SDK's types. */
export const inboundPayload = (options: {
  text: string;
  from: string;
  to: string;
  configurationId?: string | null;
  eventId?: string;
  conversationId?: string;
  /** When the sender wrote it. By default, after any reply a test's clock can give, so each text answers the last one. */
  createdAt?: string;
}) => {
  communicationCounter += 1;
  return {
    eventType: "COMMUNICATION_CREATED",
    timestamp: "2026-12-14T15:00:00Z",
    data: {
      id: options.eventId ?? `comm_test${String(communicationCounter).padStart(8, "0")}${Math.random().toString(36).slice(2, 8)}`,
      // Both numbers are in the id so the fake Conversation Orchestrator can
      // answer the participant lookup for this conversation.
      conversationId: options.conversationId ?? `conv_conversation_${options.from.slice(1)}_${options.to.slice(1)}`,
      accountId: FAKE_ACCOUNT_SID,
      ...(options.configurationId === null || options.configurationId === undefined ? {} : { configurationId: options.configurationId }),
      author: { address: options.from, channel: "SMS", participantId: "conv_participant_customer0001" },
      recipients: [{ address: options.to, channel: "SMS", participantId: "conv_participant_agent0001" }],
      content: { type: "TEXT", text: options.text },
      createdAt: options.createdAt ?? "2099-01-01T00:00:00Z",
    },
  };
};
