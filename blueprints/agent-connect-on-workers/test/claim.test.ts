// The blueprint's claim, in the Workers runtime. Wrangler bundles the real
// Worker and Durable Object the way make deploy would (test/claim/worker.ts
// adds only a fake Twilio and a route that lists outbound requests), and
// Miniflare runs the bundle. This file plays Twilio's side: it signs each
// webhook with a shared signing key, as a real account did, and speaks the
// Conversation Relay message protocol on the socket. Every outbound request is
// answered inside the Worker, and Miniflare's outboundService refuses and
// records anything that gets past that, so the last test can show zero real
// network egress.
//
// The requests arrive over http:// while their signatures cover https://, as
// they did behind a tunnel on a real account.
import { createHash, createHmac } from "node:crypto";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Miniflare, Response as MiniflareResponse, convertV4MiniflareOptions, type WebSocket as MiniflareWebSocket } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { GOODBYE, GREETING, MESSAGE_PROMPT } from "../src/assistant";
import { CALLER_NUMBER, FAKE_ACCOUNT_SID, SHOP_NUMBER, type OutboundCall } from "./claim/fake-twilio";

const blueprintRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const bundleDirectory = join(blueprintRoot, ".wrangler/claim-test");

const PUBLIC_HOST = "shop-tunnel.example.com";
/** Fictional signing key. A real account sends this header when its signing Rule matches the URL. */
const SIGNING_KEY_ID = `webhooks_sharedkey_${"0".repeat(26)}`;
const SIGNING_SECRET = "fake-signing-secret-for-the-claim-test";
const CALL_SID = `CA${"0".repeat(30)}42`;

const sign = (data: string): Record<string, string> => ({
  "x-twilio-signature": createHmac("sha256", SIGNING_SECRET).update(data, "utf8").digest("base64"),
  "x-twilio-webhooks-signature-settings": `key=${SIGNING_KEY_ID},algorithm=HMAC_SHA256`,
});

/** A Conversation Orchestrator event for an inbound text: JSON, with bodySHA256 in the signed URL. */
const postSms = (body: string, options: { forged?: boolean; headers?: Record<string, string> } = {}) => {
  const query = `?bodySHA256=${createHash("sha256").update(body, "utf8").digest("hex")}`;
  const headers = sign(`https://${PUBLIC_HOST}/webhook${query}`);
  if (options.forged) headers["x-twilio-signature"] = "AAAA";
  return miniflare.dispatchFetch(`http://${PUBLIC_HOST}/webhook${query}`, { method: "POST", headers: { "content-type": "application/json", ...headers, ...options.headers }, body });
};

const smsEvent = (eventId: string, text: string): string =>
  JSON.stringify({
    eventType: "COMMUNICATION_CREATED",
    data: {
      id: eventId,
      conversationId: "conv_conversation_sms0001",
      accountId: FAKE_ACCOUNT_SID,
      author: { address: CALLER_NUMBER, channel: "SMS", participantId: "conv_participant_customer0001" },
      recipients: [{ address: SHOP_NUMBER, channel: "SMS", participantId: "conv_participant_agent0001" }],
      content: { type: "TEXT", text },
    },
  });

/** A voice form webhook, signed over the URL and the sorted fields. */
const postForm = (path: string, fields: Record<string, string>) => {
  const data = Object.keys(fields)
    .sort()
    .reduce((signed, name) => signed + name + fields[name], `https://${PUBLIC_HOST}${path}`);
  return miniflare.dispatchFetch(`http://${PUBLIC_HOST}${path}`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", ...sign(data) },
    body: new URLSearchParams(fields).toString(),
  });
};

const callFields = { AccountSid: FAKE_ACCOUNT_SID, CallSid: CALL_SID, CallStatus: "ringing", Direction: "inbound", From: CALLER_NUMBER, To: SHOP_NUMBER };

type RelayMessage = { type?: string; token?: string; last?: boolean } & Record<string, unknown>;

const isFinal = (message: RelayMessage) => message.type === "text" && message.last === true;
const pause = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds));

const escapedRequests: string[] = [];
let miniflare: Miniflare;

beforeAll(async () => {
  execFileSync("npx", ["wrangler", "deploy", "--dry-run", "--config", "test/claim/wrangler.toml", "--outdir", bundleDirectory], {
    cwd: blueprintRoot,
    stdio: "pipe",
    env: { ...process.env, TAC_ANALYTICS_DISABLED: "true", WRANGLER_SEND_METRICS: "false", WRANGLER_HIDE_BANNER: "true" },
  });
  miniflare = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      scriptPath: join(bundleDirectory, "worker.js"),
      compatibilityDate: "2026-07-01",
      compatibilityFlags: ["nodejs_compat"],
      durableObjects: { CALL_SESSIONS: { className: "CallSessionObject", useSQLite: true } },
      // Fictional values. No auth token, so the socket is admitted on its call token alone.
      bindings: {
        TAC_ANALYTICS_DISABLED: "true",
        ASSISTANT_MODEL: "rule-based",
        TWILIO_ACCOUNT_SID: FAKE_ACCOUNT_SID,
        TWILIO_API_KEY: `SK${"0".repeat(32)}`,
        TWILIO_API_SECRET: "fake-api-secret-for-the-claim-test",
        TWILIO_PHONE_NUMBER: SHOP_NUMBER,
        TWILIO_CONVERSATION_CONFIGURATION_ID: `conv_configuration_${"0".repeat(26)}`,
        TWILIO_WEBHOOK_SIGNING_KEY_ID: SIGNING_KEY_ID,
        TWILIO_WEBHOOK_SIGNING_SECRET: SIGNING_SECRET,
        TWILIO_VOICE_PUBLIC_DOMAIN: PUBLIC_HOST,
        VOICE_TOKEN_PACING_MS: "30",
      },
      outboundService: (request: { method: string; url: string }) => {
        escapedRequests.push(`${request.method} ${request.url}`);
        return new MiniflareResponse("Blocked by the claim test", { status: 599 });
      },
    }),
  );
  await miniflare.ready;
}, 120_000);

afterAll(async () => {
  await miniflare?.dispose();
});

const outbound = async (): Promise<OutboundCall[]> => (await (await miniflare.dispatchFetch(`http://${PUBLIC_HOST}/test/outbound`)).json()) as OutboundCall[];

describe("claim: a text message and a phone call are both answered by Twilio Agent Connect running on Cloudflare Workers, with the call's Twilio Conversation Relay socket held in a Durable Object", () => {
  it("answers a signed text message with a reply sent through the Actions API", async () => {
    const response = await postSms(smsEvent("comm_test0001", "What are your hours?"));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "answered" });
    const sent = (await outbound()).filter((call) => call.method === "POST" && /\/v2\/Conversations\/conv_conversation_sms0001\/Actions$/.test(call.path));
    expect(sent).toHaveLength(1);
    expect(sent[0]?.requestBody).toContain("SEND_MESSAGE");
    expect(sent[0]?.requestBody).toContain("Tuesday to Saturday, 9 AM to 6 PM");
  });

  it("doesn't answer the same event twice, and refuses a forged one", async () => {
    expect(await (await postSms(smsEvent("comm_test0001", "What are your hours?"))).json()).toEqual({ status: "duplicate" });
    expect((await postSms(smsEvent("comm_test0002", "Hello"), { forged: true })).status).toBe(403);
    expect((await outbound()).filter((call) => call.path.endsWith("/Actions"))).toHaveLength(1);
  });

  it("answers Twilio's retry when the first reply failed to send", async () => {
    const repliesTo = async (conversation: string) => (await outbound()).filter((call) => call.path.endsWith(`/${conversation}/Actions`)).length;
    const event = smsEvent("comm_test0003", "What are your hours?");
    const token = { "i-twilio-idempotency-token": "11111111-2222-4333-8444-555555555555" };
    const before = await repliesTo("conv_conversation_sms0001");
    await miniflare.dispatchFetch(`http://${PUBLIC_HOST}/test/fail-next-reply`, { method: "POST" });
    expect((await postSms(event, { headers: token })).status).toBe(500);
    const retry = await postSms(event, { headers: token });
    expect(retry.status).toBe(200);
    expect(await retry.json()).toEqual({ status: "answered" });
    expect(await repliesTo("conv_conversation_sms0001")).toBe(before + 2);
    expect(await (await postSms(event, { headers: token })).json()).toEqual({ status: "duplicate" });
  });

  let socketUrl: URL;
  let customParameters: Record<string, string> = {};
  let socket: MiniflareWebSocket;
  const received: RelayMessage[] = [];

  const waitFor = async (predicate: (message: RelayMessage) => boolean, from: number): Promise<RelayMessage> => {
    for (let waited = 0; waited < 5_000; waited += 20) {
      const found = received.slice(from).find(predicate);
      if (found) return found;
      await pause(20);
    }
    throw new Error("no matching Conversation Relay message within 5 seconds");
  };

  const ask = async (prompt: string): Promise<string> => {
    const from = received.length;
    socket.send(JSON.stringify({ type: "prompt", voicePrompt: prompt, lang: "en-US", last: true }));
    await waitFor(isFinal, from);
    return received.slice(from).filter((message) => message.type === "text").map((message) => message.token ?? "").join("");
  };

  it("answers a signed incoming call with TwiML that connects Conversation Relay to the Worker's socket", async () => {
    const response = await postForm("/twiml", callFields);
    const twiml = await response.text();
    expect(response.status).toBe(200);
    expect(twiml).toContain("<ConversationRelay");
    expect(twiml).toContain(`welcomeGreeting="${GREETING}"`);
    expect(twiml).toContain('welcomeGreetingInterruptible="none"');
    expect(twiml).toContain(`action="https://${PUBLIC_HOST}/conversation-relay-callback"`);
    socketUrl = new URL((/<ConversationRelay[^>]* url="([^"]+)"/.exec(twiml)?.[1] ?? "").replace(/&amp;/g, "&"));
    expect(`${socketUrl.protocol}//${socketUrl.host}${socketUrl.pathname}`).toBe(`wss://${PUBLIC_HOST}/ws`);
    expect(socketUrl.searchParams.get("callSid")).toBe(CALL_SID);
    expect(socketUrl.searchParams.get("callToken")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // The SDK created the call's conversation and passes its id to the socket's setup message.
    customParameters = Object.fromEntries([...twiml.matchAll(/<Parameter name="([^"]+)" value="([^"]+)"\/>/g)].map((match) => [match[1] ?? "", match[2] ?? ""]));
    expect(customParameters["tacConversationId"]).toMatch(/^conv_conversation_voice/);
  });

  it("refuses the socket upgrade without the call token, and accepts it with the token", async () => {
    const upgrade = (search: string) => miniflare.dispatchFetch(`http://${PUBLIC_HOST}/ws${search}`, { headers: { upgrade: "websocket" } });
    expect((await upgrade(`?callSid=${CALL_SID}`)).status).toBe(403);
    expect((await upgrade(`?callSid=${CALL_SID}&callToken=not-the-token`)).status).toBe(403);
    const response = await upgrade(socketUrl.search);
    expect(response.status).toBe(101);
    socket = response.webSocket as MiniflareWebSocket;
    socket.accept();
    socket.addEventListener("message", (event) => received.push(JSON.parse(String(event.data)) as RelayMessage));
    // A used token doesn't open a second socket.
    expect((await upgrade(socketUrl.search)).status).toBe(403);
  });

  it("speaks the Durable Object's reply to a caller prompt as text tokens", async () => {
    socket.send(JSON.stringify({ type: "setup", sessionId: `VX${"0".repeat(32)}`, accountSid: FAKE_ACCOUNT_SID, callSid: CALL_SID, from: CALLER_NUMBER, to: SHOP_NUMBER, forwardedFrom: SHOP_NUMBER, callerName: "", direction: "inbound", callType: "PSTN", callStatus: "IN-PROGRESS", customParameters }));
    expect(await ask("Do you fix brakes?")).toBe("Yes, we do brake adjustment. You can bring your bike in during opening hours.");
    expect(await ask("Can I leave a message?")).toBe(MESSAGE_PROMPT);
  });

  it("stops the reply when the caller interrupts", async () => {
    const from = received.length;
    socket.send(JSON.stringify({ type: "prompt", voicePrompt: "What can you do?", lang: "en-US", last: true }));
    await waitFor((message) => message.type === "text" && message.last === false, from);
    socket.send(JSON.stringify({ type: "interrupt", utteranceUntilInterrupt: "I can", durationUntilInterruptMs: 300 }));
    await waitFor(isFinal, from);
    await pause(400);
    const tokens = received.slice(from).filter((message) => message.type === "text");
    // The stream ended with an empty final token, and nothing came after it.
    expect(tokens.at(-1)).toEqual({ type: "text", token: "", last: true });
    expect(tokens.map((message) => message.token).join("").length).toBeLessThan("I can tell you our opening hours".length);
  });

  it("ends the call cleanly: a goodbye, the end message, and a hangup on the action callback", async () => {
    const from = received.length;
    // The interrupted prompt was "What can you do?". This one is a goodbye.
    expect(await ask("That's all, goodbye.")).toBe(GOODBYE);
    const end = await waitFor((message) => message.type === "end", from);
    expect(JSON.parse(String(end["handoffData"]))).toEqual({ reason: "caller_done" });
    const callback = await postForm("/conversation-relay-callback", { AccountSid: FAKE_ACCOUNT_SID, CallSid: CALL_SID, CallStatus: "in-progress", SessionStatus: "ended", HandoffData: String(end["handoffData"]) });
    expect(callback.status).toBe(200);
    expect(await callback.text()).toContain("<Hangup/>");
    socket.close(1000, "caller hung up");
  });

  it("sent no request outside the Worker, and every request it made went to a Twilio host the fake answered", async () => {
    await pause(200);
    expect(escapedRequests).toEqual([]);
    const hosts = new Set((await outbound()).map((call) => call.host));
    expect([...hosts].sort()).toEqual(["conversations.twilio.com"]);
  });
});
