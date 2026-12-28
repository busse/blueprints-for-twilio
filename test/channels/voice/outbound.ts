// Replaces globalThis.fetch inside the voice test Worker, so no request the
// Agent Connect SDK makes leaves the Worker. Twilio Conversation
// Orchestrator calls for both channels are answered by a fake, Segment calls
// are recorded and answered, a host on the pass-through list (the local
// Supabase stack, for the voice stack test) goes out through the original
// fetch, and anything else is recorded and refused.
// Miniflare's outboundService catches whatever gets past this, and the
// tests assert it caught nothing. Test only, never deployed.

export type OutboundCall = { method: string; host: string; path: string; requestBody: string | null };

const recorded: OutboundCall[] = [];

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const ACCOUNT_SID = `AC${"0".repeat(32)}`;
const CONFIGURATION_PATH = /^\/v2\/ControlPlane\/Configurations\/([^/]+)$/;
const CONVERSATIONS_PATH = /^\/v2\/Conversations$/;
const PARTICIPANTS_PATH = /^\/v2\/Conversations\/([^/]+)\/Participants$/;
const ACTIONS_PATH = /^\/v2\/Conversations\/([^/]+)\/Actions$/;
const CALL_PATH = /^\/2010-04-01\/Accounts\/([^/]+)\/Calls\/([^/]+)\.json$/;
/** SMS test conversation ids: conv_conversation_<from>_<to>, without plus signs. */
const SMS_CONVERSATION = /^conv_conversation_(\d+)_(\d+)$/;
/** Voice conversations this fake creates: conv_conversation_voice<n>_<caller>_<firm>. */
const VOICE_CONVERSATION = /^conv_conversation_voice\d+_(\d+)_(\d+)$/;

let createdConversations = 0;

type CreateBody = { participants?: { type?: string; addresses?: { address?: string }[] }[] };

const addressOf = (body: CreateBody, type: string): string =>
  (body.participants?.find((participant) => participant.type === type)?.addresses?.[0]?.address ?? "").replace(/^\+/, "");

const participantsFor = (conversationId: string, channel: "SMS" | "VOICE", customer: string, agent: string) => ({
  participants: [
    { id: "conv_participant_agent0001", conversationId, accountId: ACCOUNT_SID, type: "AI_AGENT", addresses: [{ channel, address: `+${agent}` }] },
    { id: "conv_participant_customer0001", conversationId, accountId: ACCOUNT_SID, type: "CUSTOMER", addresses: [{ channel, address: `+${customer}` }] },
  ],
});

const fakeTwilio = async (request: Request, url: URL): Promise<Response> => {
  const path = url.pathname;
  if (url.hostname === "conversations.twilio.com") {
    const configuration = CONFIGURATION_PATH.exec(path);
    if (request.method === "GET" && configuration) {
      return json(200, {
        id: configuration[1],
        displayName: "test-configuration",
        description: "Fake configuration served by the voice test interceptor",
        conversationGroupingType: "GROUP_BY_PARTICIPANT_ADDRESSES_AND_CHANNEL_TYPE",
        memoryStoreId: `mem_store_${"0".repeat(26)}`,
      });
    }
    if (request.method === "POST" && CONVERSATIONS_PATH.test(path)) {
      const body = (await request.clone().json()) as CreateBody & { configurationId?: string };
      createdConversations += 1;
      return json(201, {
        id: `conv_conversation_voice${createdConversations}_${addressOf(body, "CUSTOMER")}_${addressOf(body, "AI_AGENT")}`,
        accountId: ACCOUNT_SID,
        status: "ACTIVE",
        configurationId: body.configurationId,
      });
    }
    if (request.method === "GET" && CONVERSATIONS_PATH.test(path)) return json(200, { conversations: [] });
    const participants = PARTICIPANTS_PATH.exec(path);
    if (request.method === "GET" && participants?.[1]) {
      const conversationId = decodeURIComponent(participants[1]);
      const voice = VOICE_CONVERSATION.exec(conversationId);
      if (voice) return json(200, participantsFor(conversationId, "VOICE", voice[1] ?? "", voice[2] ?? ""));
      const sms = SMS_CONVERSATION.exec(conversationId);
      if (sms) return json(200, participantsFor(conversationId, "SMS", sms[1] ?? "", sms[2] ?? ""));
      return json(404, { message: "unknown test conversation" });
    }
    const actions = ACTIONS_PATH.exec(path);
    if (request.method === "POST" && actions?.[1]) {
      return json(202, { id: "conv_action_test0001", type: "SEND_MESSAGE", status: "PENDING", conversationId: decodeURIComponent(actions[1]) });
    }
  }
  const callPath = CALL_PATH.exec(path);
  if (url.hostname === "api.twilio.com" && request.method === "POST" && callPath?.[2]) {
    return json(200, { sid: callPath[2], account_sid: ACCOUNT_SID, status: "completed" });
  }
  if (url.hostname === "api.segment.io") return json(200, { success: true });
  return json(599, { message: "refused by the voice test interceptor" });
};

const passThroughHosts = new Set<string>();

/** Lets requests to this host through to the real fetch. The stack test uses it for Supabase. */
export const allowHost = (host: string): void => {
  passThroughHosts.add(host);
};

export const installOutboundInterceptor = (): void => {
  const originalFetch = globalThis.fetch.bind(globalThis);
  const intercepting = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (passThroughHosts.has(url.host)) return originalFetch(request);
    const requestBody = request.body === null ? null : await request.clone().text();
    recorded.push({ method: request.method, host: url.host, path: url.pathname, requestBody });
    return fakeTwilio(request, url);
  };
  globalThis.fetch = intercepting as typeof globalThis.fetch;
};

export const outboundCalls = (): OutboundCall[] => [...recorded];
