// One phone call, held in one Durable Object named by its CallSid. The class
// in worker.ts is a shell around createCallSession. Everything the call
// needs lives here, next to the Twilio Conversation Relay socket, for the
// life of the call: its Agent Connect instance and VoiceChannel, the
// single-use socket token, and the turns so far.
//
// The socket is accepted with accept(), so the object stays awake for the
// whole call. With hibernation (ctx.acceptWebSocket) the runtime could evict
// the object between messages, and the SDK's in-memory call state would go
// with it. The cost is duration billed for every second the socket is open.

import { twiMLRequestFromForm, type ConversationId, type ConversationSession, type PendingHandoffData } from "twilio-agent-connect";

import { createVoiceRuntime, VOICE_ACTION_PATH, VOICE_SOCKET_PATH, type VoiceRuntime } from "./agent-connect";
import { answerCaller, callerIsDone, GOODBYE, GREETING, selectModel, type ConversationTurn } from "./assistant";
import { checkCallToken, createCallToken, digestOf, TOKEN_LIFETIME_MILLISECONDS, type IssuedToken } from "./call-token";
import { createNodeStyleSocket } from "./node-style-socket";

/** The longest a call may run. The object is billed while it's awake, so a forgotten call ends. */
export const MAX_CALL_MILLISECONDS = 10 * 60_000;
/** How long Twilio has to close the socket after the end message before the object closes it. */
const CLOSE_GRACE_MILLISECONDS = 10_000;
/** Failed token checks before the call refuses every socket, so the token can't be guessed at. */
const MAX_FAILED_TOKEN_CHECKS = 5;

export const TIME_LIMIT_LINE = "This call has reached its time limit. Thanks for calling. Goodbye.";
const REFUSAL = "Sorry. This number cannot take calls right now. Goodbye.";

type Bindings = Readonly<Record<string, unknown>>;
type Envelope = { fields: Record<string, string>; publicHost: string };

type LiveCall = {
  callSid: string;
  runtime: VoiceRuntime;
  token: IssuedToken | null;
  socket: WebSocket | null;
  conversationId: ConversationId | null;
  turns: ConversationTurn[];
  ending: boolean;
  timers: ReturnType<typeof setTimeout>[];
};

const twiml = (body: string): Response =>
  new Response(`<?xml version="1.0" encoding="UTF-8"?><Response>${body}</Response>`, {
    headers: { "content-type": "application/xml", "cache-control": "no-store" },
  });

const plain = (status: number, body: string): Response => new Response(body, { status, headers: { "content-type": "text/plain" } });

const endMessage = (reason: string): PendingHandoffData => ({ type: "end", handoffData: JSON.stringify({ reason }) });

const log = (entry: Record<string, string | number | boolean>): void => console.log(JSON.stringify(entry));

/** Each word is its own text token, so an interrupt can stop a reply partway. */
const wordTokens = (text: string): string[] => text.split(/(?<=\s)/).filter((token) => token !== "");

export const createCallSession = (bindings: Bindings) => {
  const model = selectModel(bindings);
  // A pause before each spoken token. 0 unless set. The claim test raises it so an interrupt lands mid-reply.
  const pacing = Number(bindings["VOICE_TOKEN_PACING_MS"] ?? 0) || 0;
  let call: LiveCall | null = null;
  let failedTokenChecks = 0;

  const closeSocket = (live: LiveCall): void => {
    try {
      live.socket?.close(1000, "call ended");
    } catch {
      // Already closed.
    }
  };

  const streamReply = async (live: LiveCall, conversationId: ConversationId, text: string, signal: AbortSignal | undefined) => {
    async function* tokens(): AsyncGenerator<string> {
      for (const token of wordTokens(text)) {
        if (pacing > 0) await new Promise((resolve) => setTimeout(resolve, pacing));
        if (signal?.aborted) return;
        yield token;
      }
    }
    await live.runtime.voiceChannel.sendStreamingResponse(conversationId, tokens(), signal ? { signal } : undefined);
  };

  /**
   * Says a last line and ends the Conversation Relay session. The `end`
   * message rides the SDK's pending-handoff slot, so it goes out after the
   * line. Twilio then posts the action callback, which answers with a hangup.
   */
  const endCall = async (live: LiveCall, session: ConversationSession, line: string, reason: string, signal?: AbortSignal) => {
    live.ending = true;
    session.pendingHandoffData = endMessage(reason);
    log({ event: "voice.call_ending", call_sid: live.callSid, reason });
    if (live.conversationId) await streamReply(live, live.conversationId, line, signal);
    // The caller interrupted the last line, so the SDK kept the end message. A short goodbye carries it.
    if (session.pendingHandoffData && live.conversationId) await live.runtime.voiceChannel.sendResponse(live.conversationId, "Goodbye.");
    live.timers.push(setTimeout(() => closeSocket(live), CLOSE_GRACE_MILLISECONDS));
  };

  const registerHandlers = (live: LiveCall) => {
    const { tac, voiceChannel } = live.runtime;
    tac.onMessageReady(async ({ conversationId, message, session, abortSignal }) => {
      if (live.ending) return null;
      live.conversationId = conversationId;
      live.turns.push({ role: "caller", text: message });
      if (callerIsDone(message)) {
        live.turns.push({ role: "assistant", text: GOODBYE });
        await endCall(live, session, GOODBYE, "caller_done", abortSignal);
        return null;
      }
      const reply = await answerCaller(model, live.turns);
      live.turns.push({ role: "assistant", text: reply });
      await streamReply(live, conversationId, reply, abortSignal);
      // Null tells the SDK the reply was already sent.
      return null;
    });
    // The SDK stops the stream and sends an empty final token. Nothing else to do.
    tac.onInterrupt(() => log({ event: "voice.interrupted", call_sid: live.callSid }));
    voiceChannel.on("setup", ({ callSid }: { callSid: string }) => {
      // The socket was opened with this call's token. A setup for another call is refused.
      if (callSid !== live.callSid) closeSocket(live);
    });
    voiceChannel.on("webSocketConnected", ({ conversationId }: { conversationId: ConversationId }) => {
      live.conversationId ??= conversationId;
    });
  };

  const handleIncomingCall = async (request: Request): Promise<Response> => {
    const { fields, publicHost } = (await request.json()) as Envelope;
    const callSid = fields["CallSid"] ?? "";
    if (call && (call.callSid !== callSid || call.socket || call.ending)) return twiml(`<Say>${REFUSAL}</Say><Hangup/>`);
    if (!call) {
      try {
        const runtime = await createVoiceRuntime(bindings, publicHost);
        const live: LiveCall = { callSid, runtime, token: null, socket: null, conversationId: null, turns: [], ending: false, timers: [] };
        registerHandlers(live);
        live.timers.push(
          setTimeout(() => {
            const session = live.conversationId ? live.runtime.voiceChannel.getConversationSession(live.conversationId) : undefined;
            if (session && !live.ending) void endCall(live, session, TIME_LIMIT_LINE, "time_limit");
            else closeSocket(live);
          }, MAX_CALL_MILLISECONDS),
        );
        call = live;
      } catch (error) {
        log({ event: "voice.call_refused", call_sid: callSid, error: error instanceof Error ? error.message.slice(0, 120) : "unknown" });
        return twiml(`<Say>${REFUSAL}</Say><Hangup/>`);
      }
    }
    // A retried webhook gets a fresh token, and the earlier one stops working.
    const token = createCallToken();
    call.token = { digest: await digestOf(token), expiresAtMilliseconds: Date.now() + TOKEN_LIFETIME_MILLISECONDS, used: false };
    const socketUrl = new URL(`wss://${publicHost}${VOICE_SOCKET_PATH}`);
    socketUrl.searchParams.set("callSid", callSid);
    socketUrl.searchParams.set("callToken", token);
    const answer = await call.runtime.voiceChannel.handleIncomingCall(twiMLRequestFromForm(fields), {
      hostTwimlOptions: {
        websocketUrl: socketUrl.toString(),
        actionUrl: `https://${publicHost}${VOICE_ACTION_PATH}`,
        welcomeGreeting: GREETING,
        // The greeting names the shop. Conversation Relay lets any input
        // interrupt it by default, and on a real call line noise cut it off
        // in the first second. Later replies keep the default, so a caller
        // can still talk over them.
        welcomeGreetingInterruptible: "none",
      },
    });
    log({ event: "voice.call_started", call_sid: callSid });
    return new Response(answer, { headers: { "content-type": "application/xml", "cache-control": "no-store" } });
  };

  const handleSocket = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const live = call;
    const refuse = (reason: string) => {
      // The reason only, never the URL: its query carries the token.
      log({ event: "voice.socket_refused", reason });
      return plain(403, "forbidden");
    };
    if (!live || url.searchParams.get("callSid") !== live.callSid) return refuse("wrong_call");
    if (failedTokenChecks >= MAX_FAILED_TOKEN_CHECKS) return refuse("locked");
    if (live.socket || live.ending) return refuse("used");
    const check = await checkCallToken(live.token, url.searchParams.get("callToken"), Date.now());
    if (check !== "accepted") {
      failedTokenChecks += 1;
      return refuse(check);
    }
    const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
    // accept(), not ctx.acceptWebSocket(): the object must stay awake for the SDK's call state.
    server.accept();
    live.socket = server;
    const socket = createNodeStyleSocket(
      server,
      () => undefined,
      () => {
        live.timers.forEach(clearTimeout);
        log({ event: "voice.call_ended", call_sid: live.callSid, turns: live.turns.length });
      },
    );
    live.runtime.voiceChannel.handleWebSocketConnection(socket as unknown as Parameters<VoiceRuntime["voiceChannel"]["handleWebSocketConnection"]>[0]);
    log({ event: "voice.socket_opened", call_sid: live.callSid });
    return new Response(null, { status: 101, webSocket: client });
  };

  const handleActionCallback = async (request: Request): Promise<Response> => {
    const { fields } = (await request.json()) as Envelope;
    if (call && fields["CallSid"] === call.callSid) {
      try {
        await call.runtime.voiceChannel.handleTwilioProviderCallback(fields);
      } catch {
        // The SDK's cleanup is best effort here. The socket's close runs ours.
      }
    }
    // The Conversation Relay session is over. Hang up.
    return twiml("<Hangup/>");
  };

  return {
    fetch: (request: Request): Promise<Response> => {
      const path = new URL(request.url).pathname;
      if (path === "/incoming-call") return handleIncomingCall(request);
      if (path === "/socket") return handleSocket(request);
      if (path === "/action-callback") return handleActionCallback(request);
      return Promise.resolve(plain(404, "not found"));
    },
  };
};
