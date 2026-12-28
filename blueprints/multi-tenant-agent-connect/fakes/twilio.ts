// Replaces globalThis.fetch inside the fake-backed Worker, so no request the
// Agent Connect SDK makes leaves it. Twilio Conversation Orchestrator and
// Twilio Conversation Memory are answered here. The fake memory service
// keeps one store per firm and records which store every request
// addressed, which is what the claim test checks. Requests to the local
// Supabase stack pass through. Anything else is recorded and refused.
// Local path and tests only, never deployed.

import { FAKE_ACCOUNT_SID, FAKE_FIRMS } from "./values";

export type OutboundCall = { method: string; host: string; path: string; requestBody: string | null };
/** One request to the fake memory service, by the store it addressed. */
export type MemoryCall = { storeId: string; operation: string };
export type SentReply = { conversationId: string; text: string };

type Participants = { firmNumber: string; senderNumber: string };

const recorded: OutboundCall[] = [];
const memoryCalls: MemoryCall[] = [];
const sentReplies: SentReply[] = [];
const conversations = new Map<string, Participants>();
let failingReplies = 0;

/** Makes the next replies fail, as Twilio does when it can't take one. */
export const failNextReplies = (count: number): void => {
  failingReplies = count;
};

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost"]);
const NOW = "2026-12-10T15:00:00Z";

const answerOrchestrator = async (request: Request, path: string): Promise<Response> => {
  const configuration = /^\/v2\/ControlPlane\/Configurations\/([^/]+)$/.exec(path);
  if (request.method === "GET" && configuration) {
    const firm = FAKE_FIRMS.find((candidate) => candidate.configurationId === configuration[1]);
    if (!firm) return json(404, { message: "configuration not found" });
    // The configuration names its firm's memory store. That's the binding TAC.create() reads.
    return json(200, { id: firm.configurationId, displayName: `${firm.slug}-orch`, description: "Fake configuration", conversationGroupingType: "GROUP_BY_PARTICIPANT_ADDRESSES_AND_CHANNEL_TYPE", memoryStoreId: firm.memoryStoreId });
  }
  const participantList = /^\/v2\/Conversations\/([^/]+)\/Participants$/.exec(path);
  if (request.method === "GET" && participantList?.[1]) {
    const conversationId = decodeURIComponent(participantList[1]);
    const known = conversations.get(conversationId);
    if (!known) return json(404, { message: "conversation not found" });
    return json(200, {
      participants: [
        { id: "conv_participant_agent0001", conversationId, accountId: FAKE_ACCOUNT_SID, type: "AI_AGENT", addresses: [{ channel: "SMS", address: known.firmNumber }] },
        { id: "conv_participant_customer0001", conversationId, accountId: FAKE_ACCOUNT_SID, type: "CUSTOMER", addresses: [{ channel: "SMS", address: known.senderNumber }] },
      ],
    });
  }
  const actions = /^\/v2\/Conversations\/([^/]+)\/Actions$/.exec(path);
  if (request.method === "POST" && actions?.[1]) {
    if (failingReplies > 0) {
      failingReplies -= 1;
      return json(400, { message: "the reply failed, as the test asked" });
    }
    const conversationId = decodeURIComponent(actions[1]);
    const body = (await request.clone().json().catch(() => ({}))) as { payload?: { content?: { text?: string } } };
    sentReplies.push({ conversationId, text: body.payload?.content?.text ?? "" });
    return json(202, { id: "conv_action_test0001", type: "SEND_MESSAGE", status: "PENDING", conversationId });
  }
  if (request.method === "GET" && /^\/v2\/Conversations\/[^/]+\/Communications$/.test(path)) return json(200, { communications: [] });
  return json(599, { message: "refused by the fake" });
};

const answerMemory = async (request: Request, path: string): Promise<Response> => {
  const match = /^\/v1\/Stores\/([^/]+)\/Profiles(?:\/([^/]+))?(?:\/(Recall))?$/.exec(path);
  const storeId = match?.[1] ?? "";
  const firm = FAKE_FIRMS.find((candidate) => candidate.memoryStoreId === storeId);
  const operation = match?.[3] ? "recall" : match?.[2] === "Lookup" ? "lookup" : match?.[2] ? "profile" : "unknown";
  memoryCalls.push({ storeId, operation });
  if (!firm) return json(404, { message: "store not found" });
  // A profile id names its store and the number it belongs to, so a recall can only find that store's notes.
  if (operation === "lookup") {
    const body = (await request.clone().json().catch(() => ({}))) as { value?: string };
    const number = body.value ?? "";
    return json(200, { normalizedValue: number, profiles: firm.memoryNotes[number] ? [`mem_profile_${firm.slug.replace(/-/g, "")}${number.replace(/\D/g, "")}`] : [] });
  }
  const number = `+${(match?.[2] ?? "").replace(/\D/g, "")}`;
  if (operation === "profile") return json(200, { id: match?.[2], createdAt: NOW, traits: {} });
  if (operation === "recall") {
    const note = firm.memoryNotes[number];
    return json(200, { observations: note ? [{ id: "mem_observation_0001", content: note, createdAt: NOW }] : [], summaries: [], communications: [] });
  }
  return json(599, { message: "refused by the fake" });
};

export const installFakeTwilio = (): void => {
  const realFetch = globalThis.fetch.bind(globalThis);
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (LOCAL_HOSTS.has(url.hostname)) return realFetch(request);
    recorded.push({ method: request.method, host: url.host, path: url.pathname, requestBody: request.body === null ? null : await request.clone().text() });
    if (url.hostname === "conversations.twilio.com") return answerOrchestrator(request, url.pathname);
    if (url.hostname === "memory.twilio.com") return answerMemory(request, url.pathname);
    return json(599, { message: "refused by the fake" });
  }) as typeof globalThis.fetch;
};

/** Tells the fake who is in a conversation, as Conversation Orchestrator would know. */
export const registerConversation = (conversationId: string, participants: Participants): void => {
  conversations.set(conversationId, participants);
};

export const fakeRecords = () => ({ outbound: [...recorded], memoryCalls: [...memoryCalls], sentReplies: [...sentReplies] });
