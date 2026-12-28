// Replaces globalThis.fetch inside a test Worker so no request the Agent
// Connect SDK makes leaves the Worker. Twilio Conversation Orchestrator
// calls are answered by a fake, Segment calls are recorded and answered,
// and a host on the pass-through list (the local Supabase stack, for the
// stack test) goes out through the original fetch, where Miniflare's
// outboundService checks it again. Anything else is recorded and refused.
// The SDK's axios fetch adapter and Segment's client look up the global
// fetch at call time, so installing this at module load covers them.

export type OutboundCall = { method: string; host: string; path: string; requestBody: string | null };

const recorded: OutboundCall[] = [];

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const CONFIGURATION_PATH = /^\/v2\/ControlPlane\/Configurations\/([^/]+)$/;
const PARTICIPANTS_PATH = /^\/v2\/Conversations\/([^/]+)\/Participants$/;
const ACTIONS_PATH = /^\/v2\/Conversations\/([^/]+)\/Actions$/;
/** Test conversation ids carry both numbers: conv_conversation_<from>_<to>, without the plus signs. */
const CONVERSATION_NUMBERS = /^conv_conversation_(\d+)_(\d+)$/;

const fakeOrchestrator = (request: Request, url: URL): Response => {
  const path = url.pathname;
  const configuration = CONFIGURATION_PATH.exec(path);
  if (request.method === "GET" && configuration) {
    return json(200, {
      id: configuration[1],
      displayName: "test-configuration",
      description: "Fake configuration served by the test interceptor",
      conversationGroupingType: "GROUP_BY_PARTICIPANT_ADDRESSES_AND_CHANNEL_TYPE",
      memoryStoreId: `mem_store_${"0".repeat(26)}`,
    });
  }
  const participants = PARTICIPANTS_PATH.exec(path);
  if (request.method === "GET" && participants?.[1]) {
    const conversationId = decodeURIComponent(participants[1]);
    const numbers = CONVERSATION_NUMBERS.exec(conversationId);
    if (!numbers) return json(404, { message: "unknown test conversation" });
    return json(200, {
      participants: [
        { id: "conv_participant_agent0001", conversationId, accountId: `AC${"0".repeat(32)}`, type: "AI_AGENT", addresses: [{ channel: "SMS", address: `+${numbers[2]}` }] },
        { id: "conv_participant_customer0001", conversationId, accountId: `AC${"0".repeat(32)}`, type: "CUSTOMER", addresses: [{ channel: "SMS", address: `+${numbers[1]}` }] },
      ],
    });
  }
  const actions = ACTIONS_PATH.exec(path);
  if (request.method === "POST" && actions?.[1]) {
    return json(202, { id: "conv_action_test0001", type: "SEND_MESSAGE", status: "PENDING", conversationId: decodeURIComponent(actions[1]) });
  }
  return json(404, { message: "the test has no fake for this route" });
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
    if (url.hostname === "conversations.twilio.com") return fakeOrchestrator(request, url);
    if (url.hostname === "api.segment.io") return json(200, { success: true });
    return json(599, { message: "refused by the test interceptor" });
  };
  globalThis.fetch = intercepting as typeof globalThis.fetch;
};

export const outboundCalls = (): OutboundCall[] => [...recorded];
