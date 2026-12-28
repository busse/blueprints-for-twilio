// Fake identifiers for the local spike. None of these refer to a real
// account, number, or resource. The Worker and the tests share them.

export const FAKE_ACCOUNT_SID = `AC${"0".repeat(32)}`;
export const FAKE_AUTH_TOKEN = "dummy-auth-token-for-local-spike";
export const FAKE_API_KEY = `SK${"0".repeat(32)}`;
export const FAKE_API_SECRET = "dummy-api-secret-for-local-spike";
export const FAKE_AGENT_PHONE_NUMBER = "+15555550100";
export const FAKE_CUSTOMER_PHONE_NUMBER = "+15555550123";
export const FAKE_CONVERSATION_CONFIGURATION_ID = `conv_configuration_${"0".repeat(26)}`;
export const FAKE_MEMORY_STORE_ID = `mem_store_${"0".repeat(26)}`;
export const FAKE_CONVERSATION_ID = "conv_conversation_spike0000000000000000000001";
export const FAKE_AGENT_PARTICIPANT_ID = "conv_participant_spikeagent00000000000000001";
export const FAKE_CUSTOMER_PARTICIPANT_ID = "conv_participant_spikecustomer000000000000001";

/** Builds a Conversation Orchestrator COMMUNICATION_CREATED webhook body for an inbound SMS. */
export const buildInboundSmsWebhookPayload = (messageText: string, communicationId: string) => ({
  eventType: "COMMUNICATION_CREATED",
  timestamp: "2026-12-10T12:00:00Z",
  data: {
    id: communicationId,
    conversationId: FAKE_CONVERSATION_ID,
    accountId: FAKE_ACCOUNT_SID,
    author: {
      address: FAKE_CUSTOMER_PHONE_NUMBER,
      channel: "SMS",
      participantId: FAKE_CUSTOMER_PARTICIPANT_ID,
    },
    recipients: [
      {
        address: FAKE_AGENT_PHONE_NUMBER,
        channel: "SMS",
        participantId: FAKE_AGENT_PARTICIPANT_ID,
      },
    ],
    content: { type: "TEXT", text: messageText },
    createdAt: "2026-12-10T12:00:00Z",
  },
});
