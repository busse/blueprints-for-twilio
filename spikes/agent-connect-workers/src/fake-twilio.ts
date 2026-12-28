// Canned answers for the outbound HTTP calls the SDK makes on the SMS path.
// The outbound interceptor calls this instead of the network.

import {
  FAKE_ACCOUNT_SID,
  FAKE_AGENT_PARTICIPANT_ID,
  FAKE_AGENT_PHONE_NUMBER,
  FAKE_CONVERSATION_CONFIGURATION_ID,
  FAKE_CUSTOMER_PARTICIPANT_ID,
  FAKE_CUSTOMER_PHONE_NUMBER,
  FAKE_MEMORY_STORE_ID,
} from "./fixtures.js";

const jsonResponse = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const buildConfigurationBody = () => ({
  id: FAKE_CONVERSATION_CONFIGURATION_ID,
  displayName: "spike-configuration",
  description: "Fake configuration served by the local spike",
  conversationGroupingType: "GROUP_BY_PARTICIPANT_ADDRESSES",
  memoryStoreId: FAKE_MEMORY_STORE_ID,
});

const buildParticipantsBody = (conversationId: string) => ({
  participants: [
    {
      id: FAKE_AGENT_PARTICIPANT_ID,
      conversationId,
      accountId: FAKE_ACCOUNT_SID,
      type: "AI_AGENT",
      addresses: [{ channel: "SMS", address: FAKE_AGENT_PHONE_NUMBER }],
    },
    {
      id: FAKE_CUSTOMER_PARTICIPANT_ID,
      conversationId,
      accountId: FAKE_ACCOUNT_SID,
      type: "CUSTOMER",
      addresses: [{ channel: "SMS", address: FAKE_CUSTOMER_PHONE_NUMBER }],
    },
  ],
});

const CONFIGURATION_PATH = /^\/v2\/ControlPlane\/Configurations\/([^/]+)$/;
const PARTICIPANTS_PATH = /^\/v2\/Conversations\/([^/]+)\/Participants$/;
const ACTIONS_PATH = /^\/v2\/Conversations\/([^/]+)\/Actions$/;

/** Answers one intercepted request with a canned response, or 404 when no fake exists. */
export const respondWithFakeTwilio = (request: Request): Response => {
  const url = new URL(request.url);
  const path = url.pathname;

  if (url.hostname === "conversations.twilio.com") {
    if (request.method === "GET" && CONFIGURATION_PATH.test(path)) {
      return jsonResponse(200, buildConfigurationBody());
    }
    const participantsMatch = PARTICIPANTS_PATH.exec(path);
    if (request.method === "GET" && participantsMatch?.[1] !== undefined) {
      return jsonResponse(200, buildParticipantsBody(participantsMatch[1]));
    }
    const actionsMatch = ACTIONS_PATH.exec(path);
    if (request.method === "POST" && actionsMatch?.[1] !== undefined) {
      return jsonResponse(202, {
        id: "conv_action_spike00000000000000000000001",
        type: "SEND_MESSAGE",
        status: "PENDING",
        conversationId: actionsMatch[1],
      });
    }
  }

  if (url.hostname === "api.segment.io") {
    return jsonResponse(200, { success: true });
  }

  return jsonResponse(404, { message: "The local spike has no fake for this route" });
};
