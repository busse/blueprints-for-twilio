// Places one fake call against `npm run dev` (wrangler dev in local mode),
// using the Node `ws` client so it can send X-Twilio-Signature on the
// upgrade, the way Conversation Relay does. Start `npm run dev` first, then
// run `npm run dev:call`. Set SPIKE_ORIGIN if wrangler dev uses another port.

import WebSocket from "ws";
import {
  FAKE_ACCOUNT_SID,
  FAKE_AGENT_PHONE_NUMBER,
  FAKE_AUTH_TOKEN,
  FAKE_CUSTOMER_PHONE_NUMBER,
  buildFakeCallSid,
} from "../src/fixtures.js";
import { buildVoiceWebhookFields, parseConversationRelayTwiml } from "./fake-conversation-relay.js";
import { signFormWebhook } from "./twilio-signing.js";

const origin = process.env["SPIKE_ORIGIN"] ?? "http://localhost:8787";
const callSid = buildFakeCallSid(Date.now() % 1_000_000);

const postForm = async (path: string, fields: Record<string, string>) => {
  const url = `${origin}${path}`;
  return fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      "x-twilio-signature": signFormWebhook(url, FAKE_AUTH_TOKEN, fields),
    },
    body: new URLSearchParams(fields).toString(),
  });
};

const twimlResponse = await postForm("/twiml", buildVoiceWebhookFields(callSid, "ringing"));
const twiml = await twimlResponse.text();
console.log("TwiML", twimlResponse.status, twiml);
const parsedTwiml = parseConversationRelayTwiml(twiml);

// The TwiML names the public domain. Connect to the local wrangler dev port
// instead, and sign the URL actually used, as Twilio would.
const socketUrl = new URL(parsedTwiml.relayAttributes["url"] ?? "");
const localUrl = new URL(`${socketUrl.pathname}${socketUrl.search}`, origin.replace(/^http/, "ws"));
const queryParameters = Object.fromEntries(localUrl.searchParams.entries());
const signature = signFormWebhook(`wss://${localUrl.host}${localUrl.pathname}`, FAKE_AUTH_TOKEN, queryParameters);

const socket = new WebSocket(localUrl.toString(), { headers: { "x-twilio-signature": signature } });
const openedAt = await new Promise<number>((resolve, reject) => {
  socket.once("open", () => resolve(performance.now()));
  socket.once("error", reject);
});

const received: string[] = [];
let promptSentAt = 0;
let firstTokenAt = 0;
const finished = new Promise<void>((resolve) => {
  socket.on("message", (data) => {
    const text = data.toString();
    received.push(text);
    if (firstTokenAt === 0) firstTokenAt = performance.now();
    if ((JSON.parse(text) as { last?: boolean }).last === true) resolve();
  });
});

socket.send(
  JSON.stringify({
    type: "setup",
    sessionId: `VX${callSid.slice(2)}`,
    accountSid: FAKE_ACCOUNT_SID,
    callSid,
    from: FAKE_CUSTOMER_PHONE_NUMBER,
    to: FAKE_AGENT_PHONE_NUMBER,
    direction: "inbound",
    callType: "PSTN",
    callStatus: "IN-PROGRESS",
    customParameters: parsedTwiml.parameters,
  }),
);
// Give the background participants lookup a moment, as a caller's first words would.
await new Promise((resolve) => setTimeout(resolve, 100));
promptSentAt = performance.now();
socket.send(JSON.stringify({ type: "prompt", voicePrompt: "Hello from wrangler dev", lang: "en-US", last: true }));
await finished;
console.log("Messages from the Worker", received);
console.log(
  `Socket open to prompt sent ${(promptSentAt - openedAt).toFixed(1)} ms, prompt to first token ${(firstTokenAt - promptSentAt).toFixed(1)} ms`,
);
socket.close(1000, "Call ended");
await new Promise((resolve) => socket.once("close", resolve));

const callbackResponse = await postForm("/conversation-relay-callback", {
  ...buildVoiceWebhookFields(callSid, "completed"),
  SessionStatus: "ended",
});
console.log("Action callback", callbackResponse.status, await callbackResponse.text());
const state = (await (await fetch(`${origin}/calls/${callSid}/state`)).json()) as Record<string, unknown>;
console.log("Call state", JSON.stringify(state, null, 2));
