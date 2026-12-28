// A fake Twilio Conversation Relay for the voice tests. It plays Twilio's
// side of a call against the test Worker: it posts the signed
// incoming-call webhook, reads the TwiML, opens the signed WebSocket named
// in it, and speaks the Conversation Relay message protocol. Signatures are
// computed with node:crypto, independently of the twilio package.
//
// Message shapes follow https://www.twilio.com/docs/voice/conversationrelay/websocket-messages
// (read December 10, 2026). Carried over from spikes/agent-connect-voice/.

import type { Miniflare, WebSocket as MiniflareWebSocket } from "miniflare";

import { SPOKEN } from "../../../src/channels/voice/spoken-replies";
import { FAKE_ACCOUNT_SID, FAKE_AUTH_TOKEN, type Signer } from "../../sms/firms";
import { signData, signerHeaders } from "../signing";

export const VOICE_ORIGIN = "https://voice.example.com";

/** Signs a form webhook: the URL followed by each sorted key and its value. A string signer is an auth token. */
export const signForm = (url: string, fields: Record<string, string>, signer: Signer = FAKE_AUTH_TOKEN): string => {
  const data = Object.keys(fields)
    .sort()
    .reduce((accumulated, key) => accumulated + key + fields[key], url);
  return signData(data, signer);
};

let callCounter = 0;

/** A fake CallSid, CA and 32 hex digits. */
export const nextCallSid = (): string => {
  callCounter += 1;
  return `CA${(Date.now().toString(16) + String(callCounter).padStart(6, "0")).padStart(32, "0").slice(-32)}`;
};

export const incomingCallFields = (options: { callSid: string; from: string; to: string; accountSid?: string }): Record<string, string> => ({
  AccountSid: options.accountSid ?? FAKE_ACCOUNT_SID,
  ApiVersion: "2010-04-01",
  CallSid: options.callSid,
  CallStatus: "ringing",
  Called: options.to,
  Caller: options.from,
  Direction: "inbound",
  From: options.from,
  To: options.to,
});

export const postSignedForm = async (
  miniflare: Miniflare,
  path: string,
  fields: Record<string, string>,
  signer: Signer = FAKE_AUTH_TOKEN,
) => {
  const url = `${VOICE_ORIGIN}${path}`;
  return miniflare.dispatchFetch(url, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": signForm(url, fields, signer), ...signerHeaders(signer) },
    body: new URLSearchParams(fields).toString(),
  });
};

const decodeXmlAttribute = (value: string): string =>
  value.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

const readAttributes = (tagText: string): Record<string, string> => {
  const attributes: Record<string, string> = {};
  for (const match of tagText.matchAll(/([A-Za-z_:][\w:.-]*)="([^"]*)"/g)) {
    const [, name, value] = match;
    if (name !== undefined && value !== undefined) attributes[name] = decodeXmlAttribute(value);
  }
  return attributes;
};

export type ParsedTwiml = {
  actionUrl: string | undefined;
  relay: Record<string, string>;
  parameters: Record<string, string>;
  say: string | null;
  hangsUp: boolean;
};

export const parseTwiml = (twiml: string): ParsedTwiml => {
  const connectTag = /<Connect\b([^>]*)>/.exec(twiml)?.[1] ?? "";
  const relayTag = /<ConversationRelay\b([^>]*?)\/?>/.exec(twiml)?.[1] ?? "";
  const parameters: Record<string, string> = {};
  for (const match of twiml.matchAll(/<Parameter\b([^>]*?)\/>/g)) {
    const attributes = readAttributes(match[1] ?? "");
    if (attributes["name"] !== undefined) parameters[attributes["name"]] = attributes["value"] ?? "";
  }
  const say = /<Say>([^<]*)<\/Say>/.exec(twiml)?.[1];
  return {
    actionUrl: readAttributes(connectTag)["action"],
    relay: readAttributes(relayTag),
    parameters,
    say: say === undefined ? null : decodeXmlAttribute(say),
    hangsUp: twiml.includes("<Hangup/>"),
  };
};

export type ReceivedMessage = { type?: string; token?: string; last?: boolean; handoffData?: string } & Record<string, unknown>;

export type RelayConnection = {
  socket: MiniflareWebSocket;
  status: number;
  instanceId: string | null;
  received: ReceivedMessage[];
  closed: () => boolean;
  send: (message: Record<string, unknown>) => void;
  sendSetup: (setup: { callSid: string; from: string; to: string; customParameters: Record<string, string> }) => void;
  sendPrompt: (voicePrompt: string, last?: boolean) => void;
  sendInterrupt: (utteranceUntilInterrupt: string) => void;
  waitFor: (predicate: (message: ReceivedMessage) => boolean, startIndex?: number, timeoutMs?: number) => Promise<ReceivedMessage>;
  close: () => Promise<void>;
};

/** Signs the upgrade the way the SDK's own server checks it: wss://host/path with the query as parameters. */
export const signSocketUrl = (socketUrl: string, signer: Signer = FAKE_AUTH_TOKEN): string => {
  const parsed = new URL(socketUrl);
  const parameters: Record<string, string> = {};
  parsed.searchParams.forEach((value, key) => {
    parameters[key] = value;
  });
  return signForm(`wss://${parsed.host}${parsed.pathname}`, parameters, signer);
};

/**
 * Tries the upgrade and returns the response, whatever it is. A null signer
 * sends no signature headers at all, as Twilio did on a real account with
 * no auth token in the app (it signs the upgrade with the auth token only).
 */
export const requestUpgrade = (miniflare: Miniflare, socketUrl: string, signer: Signer | null = FAKE_AUTH_TOKEN) => {
  const parsed = new URL(socketUrl);
  return miniflare.dispatchFetch(`${VOICE_ORIGIN}${parsed.pathname}${parsed.search}`, {
    headers: { upgrade: "websocket", ...(signer === null ? {} : { "x-twilio-signature": signSocketUrl(socketUrl, signer), ...signerHeaders(signer) }) },
  });
};

export const openRelaySocket = async (miniflare: Miniflare, socketUrl: string, signer: Signer | null = FAKE_AUTH_TOKEN): Promise<RelayConnection> => {
  const response = await requestUpgrade(miniflare, socketUrl, signer);
  const socket = response.webSocket;
  if (socket === null) throw new Error(`WebSocket upgrade failed with ${response.status}: ${await response.text()}`);
  socket.accept();
  const received: ReceivedMessage[] = [];
  const waiters = new Set<() => void>();
  let isClosed = false;
  socket.addEventListener("message", (event) => {
    const textData = typeof event.data === "string" ? event.data : new TextDecoder().decode(event.data as ArrayBuffer);
    received.push(JSON.parse(textData) as ReceivedMessage);
    for (const wake of [...waiters]) wake();
  });
  socket.addEventListener("close", () => {
    isClosed = true;
    for (const wake of [...waiters]) wake();
  });
  const send = (message: Record<string, unknown>) => socket.send(JSON.stringify(message));
  return {
    socket,
    status: response.status,
    instanceId: response.headers.get("x-call-session-instance"),
    received,
    closed: () => isClosed,
    send,
    sendSetup: ({ callSid, from, to, customParameters }) =>
      send({
        type: "setup",
        sessionId: `VX${callSid.slice(2)}`,
        accountSid: FAKE_ACCOUNT_SID,
        callSid,
        from,
        to,
        forwardedFrom: to,
        callerName: "",
        direction: "inbound",
        callType: "PSTN",
        callStatus: "IN-PROGRESS",
        customParameters,
      }),
    sendPrompt: (voicePrompt, last = true) => send({ type: "prompt", voicePrompt, lang: "en-US", last }),
    sendInterrupt: (utteranceUntilInterrupt) => send({ type: "interrupt", utteranceUntilInterrupt, durationUntilInterruptMs: 400 }),
    waitFor: (predicate, startIndex = 0, timeoutMs = 5_000) =>
      new Promise((resolve, reject) => {
        const check = (): boolean => {
          const found = received.slice(startIndex).find(predicate);
          if (found !== undefined) {
            cleanup();
            resolve(found);
            return true;
          }
          if (isClosed) {
            cleanup();
            reject(new Error("the socket closed before the expected message arrived"));
            return true;
          }
          return false;
        };
        const timer = setTimeout(() => {
          cleanup();
          reject(new Error(`no matching message within ${timeoutMs} ms`));
        }, timeoutMs);
        const cleanup = () => {
          clearTimeout(timer);
          waiters.delete(wake);
        };
        const wake = () => {
          check();
        };
        waiters.add(wake);
        check();
      }),
    close: () =>
      new Promise<void>((resolve) => {
        if (isClosed) {
          resolve();
          return;
        }
        socket.addEventListener("close", () => resolve());
        socket.close(1000, "caller hung up");
      }),
  };
};

export const isFinalToken = (message: ReceivedMessage): boolean => message.type === "text" && message.last === true;
export const isEnd = (message: ReceivedMessage): boolean => message.type === "end";

/**
 * The short line the assistant says while a tool runs. It's sent as one
 * final token of its own. On a call's first reply it can open with the
 * firm's introduction (src/channels/voice/greeting.ts).
 */
export const isAcknowledgement = (message: ReceivedMessage): boolean =>
  message.type === "text" &&
  message.last === true &&
  (message.token === SPOKEN.acknowledgement || (message.token ?? "").endsWith(` ${SPOKEN.acknowledgement}`));

/** What an acknowledgement says before the short line itself: the introduction and a space, or nothing. */
const beforeAcknowledgement = (message: ReceivedMessage): string => (message.token ?? "").slice(0, -SPOKEN.acknowledgement.length);

/** The final token of a reply, past any acknowledgement. */
export const isReplyEnd = (message: ReceivedMessage): boolean => isFinalToken(message) && !isAcknowledgement(message);

/**
 * The words of the replies from startIndex, without acknowledgements. An
 * introduction said with an acknowledgement is kept.
 */
export const spokenText = (received: readonly ReceivedMessage[], startIndex = 0): string =>
  received
    .slice(startIndex)
    .filter((message) => message.type === "text")
    .map((message) => (isAcknowledgement(message) ? beforeAcknowledgement(message) : (message.token ?? "")))
    .join("");

export const pause = (milliseconds: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, milliseconds));
