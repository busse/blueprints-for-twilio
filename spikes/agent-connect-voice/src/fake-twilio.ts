// Canned answers for the outbound HTTP calls the SDK makes on the voice path.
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
      addresses: [{ channel: "VOICE", address: FAKE_AGENT_PHONE_NUMBER }],
    },
    {
      id: FAKE_CUSTOMER_PARTICIPANT_ID,
      conversationId,
      accountId: FAKE_ACCOUNT_SID,
      type: "CUSTOMER",
      addresses: [{ channel: "VOICE", address: FAKE_CUSTOMER_PHONE_NUMBER }],
    },
  ],
});

let createdConversationCount = 0;

const buildCreatedConversationBody = () => {
  createdConversationCount += 1;
  return {
    id: `conv_conversation_spikecreated${String(createdConversationCount).padStart(16, "0")}`,
    accountId: FAKE_ACCOUNT_SID,
    status: "ACTIVE",
    configurationId: FAKE_CONVERSATION_CONFIGURATION_ID,
  };
};

const CONFIGURATION_PATH = /^\/v2\/ControlPlane\/Configurations\/([^/]+)$/;
const CONVERSATIONS_PATH = /^\/v2\/Conversations$/;
const PARTICIPANTS_PATH = /^\/v2\/Conversations\/([^/]+)\/Participants$/;
const CALL_PATH = /^\/2010-04-01\/Accounts\/([^/]+)\/Calls\/([^/]+)\.json$/;

/** Answers one intercepted request with a canned response, or 404 when no fake exists. */
export const respondWithFakeTwilio = (request: Request): Response => {
  const url = new URL(request.url);
  const path = url.pathname;

  if (url.hostname === "conversations.twilio.com") {
    if (request.method === "GET" && CONFIGURATION_PATH.test(path)) {
      return jsonResponse(200, buildConfigurationBody());
    }
    if (request.method === "POST" && CONVERSATIONS_PATH.test(path)) {
      return jsonResponse(201, buildCreatedConversationBody());
    }
    if (request.method === "GET" && CONVERSATIONS_PATH.test(path)) {
      return jsonResponse(200, { conversations: [] });
    }
    const participantsMatch = PARTICIPANTS_PATH.exec(path);
    if (request.method === "GET" && participantsMatch?.[1] !== undefined) {
      return jsonResponse(200, buildParticipantsBody(participantsMatch[1]));
    }
  }

  const callMatch = CALL_PATH.exec(path);
  if (url.hostname === "api.twilio.com" && request.method === "POST" && callMatch?.[2] !== undefined) {
    return jsonResponse(200, { sid: callMatch[2], account_sid: FAKE_ACCOUNT_SID, status: "completed" });
  }

  if (url.hostname === "api.segment.io") {
    return jsonResponse(200, { success: true });
  }

  return jsonResponse(404, { message: "The local spike has no fake for this route" });
};
