// Replaces globalThis.fetch inside the claim test's Worker, so no request the
// Agent Connect SDK makes leaves it. Twilio Conversation Orchestrator and the
// call REST API are answered by a fake, and anything else is recorded and
// refused. Miniflare's outboundService catches whatever gets past this, and
// the test asserts it caught nothing. Test only, never deployed. Every id and
// number is fictional.

export type OutboundCall = { method: string; host: string; path: string; requestBody: string | null };

export const FAKE_ACCOUNT_SID = `AC${"0".repeat(32)}`;
export const SHOP_NUMBER = "+15555550100";
export const CALLER_NUMBER = "+15555550142";

const recorded: OutboundCall[] = [];
let createdConversations = 0;
let failingReplies = 0;

/** Makes the next replies fail, as Twilio does when it can't take one. */
export const failNextReplies = (count: number): void => {
  failingReplies = count;
};

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const participants = (conversationId: string, channel: "SMS" | "VOICE") => ({
  participants: [
    { id: "conv_participant_agent0001", conversationId, accountId: FAKE_ACCOUNT_SID, type: "AI_AGENT", addresses: [{ channel, address: SHOP_NUMBER }] },
    { id: "conv_participant_customer0001", conversationId, accountId: FAKE_ACCOUNT_SID, type: "CUSTOMER", addresses: [{ channel, address: CALLER_NUMBER }] },
  ],
});

const answer = (request: Request, url: URL): Response => {
  const path = url.pathname;
  if (url.hostname === "conversations.twilio.com") {
    const configuration = /^\/v2\/ControlPlane\/Configurations\/([^/]+)$/.exec(path);
    if (request.method === "GET" && configuration) {
      return json(200, { id: configuration[1], displayName: "bramblewick-orch", description: "Fake configuration for the claim test", conversationGroupingType: "GROUP_BY_PARTICIPANT_ADDRESSES_AND_CHANNEL_TYPE", memoryStoreId: `mem_store_${"0".repeat(26)}` });
    }
    if (request.method === "POST" && path === "/v2/Conversations") {
      createdConversations += 1;
      return json(201, { id: `conv_conversation_voice${String(createdConversations).padStart(4, "0")}`, accountId: FAKE_ACCOUNT_SID, status: "ACTIVE" });
    }
    if (request.method === "GET" && path === "/v2/Conversations") return json(200, { conversations: [] });
    const participantList = /^\/v2\/Conversations\/([^/]+)\/Participants$/.exec(path);
    if (request.method === "GET" && participantList?.[1]) {
      const conversationId = decodeURIComponent(participantList[1]);
      return json(200, participants(conversationId, conversationId.includes("voice") ? "VOICE" : "SMS"));
    }
    const actions = /^\/v2\/Conversations\/([^/]+)\/Actions$/.exec(path);
    if (request.method === "POST" && actions?.[1]) {
      if (failingReplies > 0) {
        failingReplies -= 1;
        return json(400, { message: "the reply failed, as the claim test asked" });
      }
      return json(202, { id: "conv_action_test0001", type: "SEND_MESSAGE", status: "PENDING", conversationId: decodeURIComponent(actions[1]) });
    }
  }
  const callUpdate = /^\/2010-04-01\/Accounts\/[^/]+\/Calls\/([^/]+)\.json$/.exec(path);
  if (url.hostname === "api.twilio.com" && request.method === "POST" && callUpdate) {
    return json(200, { sid: callUpdate[1], account_sid: FAKE_ACCOUNT_SID, status: "completed" });
  }
  return json(599, { message: "refused by the claim test" });
};

export const installFakeTwilio = (): void => {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    recorded.push({ method: request.method, host: url.host, path: url.pathname, requestBody: request.body === null ? null : await request.clone().text() });
    return answer(request, url);
  }) as typeof globalThis.fetch;
};

export const outboundCalls = (): OutboundCall[] => [...recorded];
