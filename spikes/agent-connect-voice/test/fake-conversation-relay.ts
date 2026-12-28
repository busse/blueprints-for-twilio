// A fake Twilio Conversation Relay for tests. It plays the Twilio side of a
// call against the spike Worker: it posts the signed incoming-call webhook,
// reads the TwiML, opens the signed WebSocket named in it, and speaks the
// Conversation Relay message protocol.
//
// Message shapes follow https://www.twilio.com/docs/voice/conversationrelay/websocket-messages
// (read on December 10, 2026).

import type { WebSocket as MiniflareWebSocket } from "miniflare";
import {
  FAKE_ACCOUNT_SID,
  FAKE_AGENT_PHONE_NUMBER,
  FAKE_AUTH_TOKEN,
  FAKE_CUSTOMER_PHONE_NUMBER,
} from "../src/fixtures.js";
import type { SpikeWorker } from "./spike-worker.js";
import { signFormWebhook } from "./twilio-signing.js";

export const WORKER_ORIGIN = "http://localhost";

export type ParsedTwiml = {
  actionUrl: string | undefined;
  relayAttributes: Record<string, string>;
  parameters: Record<string, string>;
};

export type TextTokenMessage = { type: "text"; token: string; last?: boolean };

export type ReceivedMessage = { receivedAt: number; message: { type?: string } & Record<string, unknown> };

const decodeXmlAttribute = (value: string): string =>
  value
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");

const readAttributes = (tagText: string): Record<string, string> => {
  const attributes: Record<string, string> = {};
  for (const match of tagText.matchAll(/([A-Za-z_:][\w:.-]*)="([^"]*)"/g)) {
    const [, name, value] = match;
    if (name !== undefined && value !== undefined) attributes[name] = decodeXmlAttribute(value);
  }
  return attributes;
};

/** Reads the parts of the TwiML a real Conversation Relay would act on. */
export const parseConversationRelayTwiml = (twiml: string): ParsedTwiml => {
  const connectTag = /<Connect\b([^>]*)>/.exec(twiml)?.[1] ?? "";
  const relayTag = /<ConversationRelay\b([^>]*?)\/?>/.exec(twiml)?.[1] ?? "";
  const parameters: Record<string, string> = {};
  for (const match of twiml.matchAll(/<Parameter\b([^>]*?)\/>/g)) {
    const attributes = readAttributes(match[1] ?? "");
    if (attributes["name"] !== undefined) parameters[attributes["name"]] = attributes["value"] ?? "";
  }
  return {
    actionUrl: readAttributes(connectTag)["action"],
    relayAttributes: readAttributes(relayTag),
    parameters,
  };
};

export const buildVoiceWebhookFields = (callSid: string, callStatus: string): Record<string, string> => ({
  AccountSid: FAKE_ACCOUNT_SID,
  ApiVersion: "2010-04-01",
  CallSid: callSid,
  CallStatus: callStatus,
  Called: FAKE_AGENT_PHONE_NUMBER,
  Caller: FAKE_CUSTOMER_PHONE_NUMBER,
  CallerCountry: "US",
  Direction: "inbound",
  From: FAKE_CUSTOMER_PHONE_NUMBER,
  To: FAKE_AGENT_PHONE_NUMBER,
});

/** Posts a form webhook signed the way Twilio signs it, and returns the response. */
export const postSignedForm = async (
  worker: SpikeWorker,
  path: string,
  fields: Record<string, string>,
  authToken = FAKE_AUTH_TOKEN,
) => {
  const url = `${WORKER_ORIGIN}${path}`;
  return worker.miniflare.dispatchFetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      "x-twilio-signature": signFormWebhook(url, authToken, fields),
    },
    body: new URLSearchParams(fields).toString(),
  });
};

export type RelayConnection = {
  socket: MiniflareWebSocket;
  instanceId: string | null;
  received: ReceivedMessage[];
  send: (message: Record<string, unknown>) => number;
  sendSetup: (callSid: string, customParameters: Record<string, string>) => number;
  sendPrompt: (voicePrompt: string, last?: boolean) => number;
  sendInterrupt: (utteranceUntilInterrupt: string, durationUntilInterruptMs: number) => number;
  waitForMessage: (
    predicate: (message: ReceivedMessage) => boolean,
    timeoutMilliseconds?: number,
    startIndex?: number,
  ) => Promise<ReceivedMessage>;
  close: () => Promise<void>;
};

/**
 * Opens the Conversation Relay socket at the URL from the TwiML, signed with
 * X-Twilio-Signature over wss://host/path plus the query parameters.
 */
export const openRelaySocket = async (
  worker: SpikeWorker,
  websocketUrl: string,
  authToken = FAKE_AUTH_TOKEN,
): Promise<RelayConnection> => {
  const parsedUrl = new URL(websocketUrl);
  const queryParameters: Record<string, string> = {};
  parsedUrl.searchParams.forEach((value, key) => {
    queryParameters[key] = value;
  });
  const signature = signFormWebhook(`wss://${parsedUrl.host}${parsedUrl.pathname}`, authToken, queryParameters);
  const response = await worker.miniflare.dispatchFetch(
    `${WORKER_ORIGIN}${parsedUrl.pathname}${parsedUrl.search}`,
    { headers: { upgrade: "websocket", "x-twilio-signature": signature } },
  );
  const socket = response.webSocket;
  if (socket === null) {
    throw new Error(`WebSocket upgrade failed with ${response.status}: ${await response.text()}`);
  }
  socket.accept();

  const received: ReceivedMessage[] = [];
  const waiters = new Set<() => void>();
  let closed = false;
  socket.addEventListener("message", (event) => {
    const text = typeof event.data === "string" ? event.data : new TextDecoder().decode(event.data as ArrayBuffer);
    received.push({ receivedAt: performance.now(), message: JSON.parse(text) as ReceivedMessage["message"] });
    for (const wake of [...waiters]) wake();
  });
  socket.addEventListener("close", () => {
    closed = true;
    for (const wake of [...waiters]) wake();
  });

  const send = (message: Record<string, unknown>): number => {
    const sentAt = performance.now();
    socket.send(JSON.stringify(message));
    return sentAt;
  };

  const waitForMessage: RelayConnection["waitForMessage"] = (predicate, timeoutMilliseconds = 5_000, startIndex = 0) =>
    new Promise((resolve, reject) => {
      const check = (): boolean => {
        const found = received.slice(startIndex).find(predicate);
        if (found !== undefined) {
          cleanup();
          resolve(found);
          return true;
        }
        if (closed) {
          cleanup();
          reject(new Error("Socket closed before the expected message arrived"));
          return true;
        }
        return false;
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`No matching message within ${timeoutMilliseconds} ms`));
      }, timeoutMilliseconds);
      const cleanup = () => {
        clearTimeout(timer);
        waiters.delete(wake);
      };
      const wake = () => {
        check();
      };
      waiters.add(wake);
      check();
    });

  return {
    socket,
    instanceId: response.headers.get("x-call-session-instance"),
    received,
    send,
    sendSetup: (callSid, customParameters) =>
      send({
        type: "setup",
        sessionId: `VX${callSid.slice(2)}`,
        accountSid: FAKE_ACCOUNT_SID,
        callSid,
        from: FAKE_CUSTOMER_PHONE_NUMBER,
        to: FAKE_AGENT_PHONE_NUMBER,
        forwardedFrom: FAKE_AGENT_PHONE_NUMBER,
        callerName: "",
        direction: "inbound",
        callType: "PSTN",
        callStatus: "IN-PROGRESS",
        customParameters,
      }),
    sendPrompt: (voicePrompt, last = true) => send({ type: "prompt", voicePrompt, lang: "en-US", last }),
    sendInterrupt: (utteranceUntilInterrupt, durationUntilInterruptMs) =>
      send({ type: "interrupt", utteranceUntilInterrupt, durationUntilInterruptMs }),
    waitForMessage,
    close: () =>
      new Promise<void>((resolve) => {
        if (closed) {
          resolve();
          return;
        }
        socket.addEventListener("close", () => resolve());
        socket.close(1000, "Call ended");
      }),
  };
};

export const isTextToken = (entry: ReceivedMessage): boolean => entry.message.type === "text";

export const isFinalTextToken = (entry: ReceivedMessage): boolean =>
  entry.message.type === "text" && entry.message["last"] === true;

const pause = (milliseconds: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, milliseconds));

/** Polls a condition, for state the Worker only exposes through its diagnostics route. */
export const waitUntil = async (
  condition: () => Promise<boolean>,
  timeoutMilliseconds = 5_000,
  intervalMilliseconds = 2,
): Promise<number> => {
  const startedAt = performance.now();
  while (performance.now() - startedAt < timeoutMilliseconds) {
    if (await condition()) return performance.now() - startedAt;
    await pause(intervalMilliseconds);
  }
  throw new Error(`Condition not met within ${timeoutMilliseconds} ms`);
};
