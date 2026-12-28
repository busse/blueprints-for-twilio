// Replaces globalThis.fetch inside the fake-backed Worker, so no request
// leaves it for Twilio. The Calls resource answers a reminder call with a
// new CallSid and records the form it was sent, and Twilio Conversation
// Orchestrator answers what the Agent Connect SDK asks while it opens a
// call's conversation. Requests to the local Supabase stack pass through.
// Anything else is recorded and refused. Local path and tests only, never
// deployed.

import { BUSINESS_NUMBER, FAKE_ACCOUNT_SID } from "./values";

export type OutboundRequest = { method: string; host: string; path: string };
/** One call the Worker asked Twilio to place, with the form it sent. */
export type PlacedCall = { callSid: string; form: Record<string, string>; authorization: string };

const recorded: OutboundRequest[] = [];
const placedCalls: PlacedCall[] = [];
let createdConversations = 0;

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost"]);

const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** Random, so a CallSid never repeats across restarts of make dev against the same database. */
const newCallSid = (): string => `CA${Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;

const answer = async (request: Request, url: URL): Promise<Response> => {
  const path = url.pathname;
  if (url.hostname === "api.twilio.com" && request.method === "POST" && /^\/2010-04-01\/Accounts\/[^/]+\/Calls\.json$/.test(path)) {
    const form = Object.fromEntries(new URLSearchParams(await request.text()));
    const callSid = newCallSid();
    placedCalls.push({ callSid, form, authorization: request.headers.get("authorization") ?? "" });
    return json(201, { sid: callSid, account_sid: FAKE_ACCOUNT_SID, status: "queued", to: form["To"], from: form["From"] });
  }
  if (url.hostname === "conversations.twilio.com") {
    const configuration = /^\/v2\/ControlPlane\/Configurations\/([^/]+)$/.exec(path);
    if (request.method === "GET" && configuration) {
      return json(200, { id: configuration[1], displayName: "ottersby-orch", description: "Fake configuration", conversationGroupingType: "GROUP_BY_PARTICIPANT_ADDRESSES_AND_CHANNEL_TYPE", memoryStoreId: `mem_store_${"0".repeat(26)}` });
    }
    if (request.method === "POST" && path === "/v2/Conversations") {
      createdConversations += 1;
      return json(201, { id: `conv_conversation_voice${String(createdConversations).padStart(4, "0")}`, accountId: FAKE_ACCOUNT_SID, status: "ACTIVE" });
    }
    if (request.method === "GET" && path === "/v2/Conversations") return json(200, { conversations: [] });
    const participantList = /^\/v2\/Conversations\/([^/]+)\/Participants$/.exec(path);
    if (request.method === "GET" && participantList?.[1]) {
      const conversationId = decodeURIComponent(participantList[1]);
      return json(200, {
        participants: [
          { id: "conv_participant_agent0001", conversationId, accountId: FAKE_ACCOUNT_SID, type: "AI_AGENT", addresses: [{ channel: "VOICE", address: BUSINESS_NUMBER }] },
        ],
      });
    }
    if (request.method === "POST" && /^\/v2\/Conversations\/[^/]+\/(Participants|Actions)$/.test(path)) return json(201, { id: "conv_participant_customer0001" });
  }
  return json(599, { message: "refused by the fake" });
};

export const installFakeTwilio = (): void => {
  const realFetch = globalThis.fetch.bind(globalThis);
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (LOCAL_HOSTS.has(url.hostname)) return realFetch(request);
    recorded.push({ method: request.method, host: url.host, path: url.pathname });
    return answer(request, url);
  }) as typeof globalThis.fetch;
};

export const fakeTwilioRecords = () => ({ outbound: [...recorded], placedCalls: [...placedCalls] });
