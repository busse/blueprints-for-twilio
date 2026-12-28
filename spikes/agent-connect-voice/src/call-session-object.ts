// One Durable Object per call, named by CallSid. It owns the call's Agent
// Connect instance, its voice channel, and the Conversation Relay socket, so
// the SDK's in-memory call state lives next to the socket for the whole call.
// The socket is accepted with accept(), which keeps the object in memory
// (no hibernation) for as long as the call is connected.

import { DurableObject } from "cloudflare:workers";
import {
  TAC,
  VoiceChannel,
  twiMLRequestFromForm,
  type ConversationId,
  type ConversationSession,
} from "twilio-agent-connect";
import { createNodeStyleSocket } from "./node-style-socket.js";
import { countOutboundCalls, listOutboundCalls } from "./outbound-interceptor.js";
import { streamStubAgentReply } from "./stub-agent.js";

export type SpikeEnvironment = {
  CALL_SESSIONS: DurableObjectNamespace<CallSessionObject>;
  TWILIO_ACCOUNT_SID: string;
  TWILIO_AUTH_TOKEN: string;
  TWILIO_API_KEY: string;
  TWILIO_API_SECRET: string;
  TWILIO_PHONE_NUMBER: string;
  TWILIO_CONVERSATION_CONFIGURATION_ID: string;
  TWILIO_VOICE_PUBLIC_DOMAIN: string;
  TAC_ANALYTICS_DISABLED: string;
  /** "orchestrated" uses Conversation Orchestrator fakes, "relay-only" leaves the configuration id out. */
  VOICE_MODE: string;
  /** "node-style" wraps the socket in the adapter. "none" hands the raw Workers socket to the SDK, to show what fails. */
  SOCKET_ADAPTER: string;
};

export type TurnRecord = {
  conversationId: string;
  callerText: string;
  reply: string;
  sessionObjectIsSameAsFirstTurn: boolean;
};

export type ClockReading = { epochMilliseconds: number };

export type CallDiagnostics = {
  turns: TurnRecord[];
  errors: { where: string; message: string; stack: string[] }[];
  interrupts: { conversationId: string; utteranceUntilInterrupt?: string }[];
  callStatusEvents: { callSid: string; callStatus: string }[];
  callEndedEvents: { callSid?: string; conversationId: string }[];
  setupEvents: { callSid: string }[];
  connectedConversationIds: string[];
  disconnectedConversationIds: string[];
  receivedMessageTypes: string[];
  sentMessages: string[];
  /** Close and error events on the server end of the socket, in order. */
  socketEvents: string[];
  socketOpenedAt?: ClockReading;
  setupReceivedAt?: ClockReading;
  sessionRegisteredAt?: ClockReading;
  lastPromptReceivedAt?: ClockReading;
  firstTokenSentAfterLastPromptAt?: ClockReading;
};

type CallRuntime = {
  voiceChannel: VoiceChannel;
};

const readClock = (): ClockReading => ({ epochMilliseconds: Date.now() });

const textResponse = (status: number, body: string, contentType: string, instanceId: string): Response =>
  new Response(body, {
    status,
    headers: { "content-type": contentType, "x-call-session-instance": instanceId },
  });

const readMessageType = (text: string): string => {
  try {
    const parsed = JSON.parse(text) as { type?: unknown };
    return typeof parsed.type === "string" ? parsed.type : "unknown";
  } catch {
    return "not-json";
  }
};

const readForm = async (request: Request): Promise<Record<string, string>> => {
  const formData = await request.formData();
  const fields: Record<string, string> = {};
  formData.forEach((value, key) => {
    if (typeof value === "string") fields[key] = value;
  });
  return fields;
};

export class CallSessionObject extends DurableObject<SpikeEnvironment> {
  // A new value every time the runtime constructs this object, so the tests
  // can tell whether two requests reached the same live instance.
  private readonly instanceId = crypto.randomUUID();
  private readonly outboundCallIndexAtStart = countOutboundCalls();
  private readonly diagnostics: CallDiagnostics = {
    turns: [],
    errors: [],
    interrupts: [],
    callStatusEvents: [],
    callEndedEvents: [],
    setupEvents: [],
    connectedConversationIds: [],
    disconnectedConversationIds: [],
    receivedMessageTypes: [],
    sentMessages: [],
    socketEvents: [],
  };
  private runtimePromise: Promise<CallRuntime> | undefined;
  private firstTurnSession: ConversationSession | undefined;
  private callSid: string | undefined;

  private getRuntime(): Promise<CallRuntime> {
    this.runtimePromise ??= this.createRuntime().catch((error: unknown) => {
      this.runtimePromise = undefined;
      throw error;
    });
    return this.runtimePromise;
  }

  private async createRuntime(): Promise<CallRuntime> {
    const environment = this.env;
    const isOrchestrated = environment.VOICE_MODE !== "relay-only";
    const tac = await TAC.create({
      config: {
        accountSid: environment.TWILIO_ACCOUNT_SID,
        authToken: environment.TWILIO_AUTH_TOKEN,
        apiKey: environment.TWILIO_API_KEY,
        apiSecret: environment.TWILIO_API_SECRET,
        phoneNumber: environment.TWILIO_PHONE_NUMBER,
        voicePublicDomain: environment.TWILIO_VOICE_PUBLIC_DOMAIN,
        ...(isOrchestrated && {
          conversationConfigurationId: environment.TWILIO_CONVERSATION_CONFIGURATION_ID,
        }),
      },
    });
    const voiceChannel = new VoiceChannel(tac);
    tac.registerChannel(voiceChannel);

    tac.onMessageReady(async ({ conversationId, message, session, abortSignal }) => {
      this.firstTurnSession ??= session;
      let reply: string;
      try {
        reply = await voiceChannel.sendStreamingResponse(
          conversationId,
          streamStubAgentReply(message, abortSignal),
          abortSignal === undefined ? undefined : { signal: abortSignal },
        );
      } catch (error) {
        this.recordError("sendStreamingResponse", error);
        throw error;
      }
      this.diagnostics.turns.push({
        conversationId,
        callerText: message,
        reply,
        sessionObjectIsSameAsFirstTurn: session === this.firstTurnSession,
      });
      // Null tells the SDK the reply was already sent.
      return null;
    });
    tac.onInterrupt(({ conversationId, utteranceUntilInterrupt }) => {
      this.diagnostics.interrupts.push({
        conversationId,
        ...(utteranceUntilInterrupt !== undefined && { utteranceUntilInterrupt }),
      });
    });
    voiceChannel.on("setup", ({ callSid }: { callSid: string }) => {
      this.diagnostics.setupEvents.push({ callSid });
    });
    voiceChannel.on("webSocketConnected", ({ conversationId }: { conversationId: string }) => {
      this.diagnostics.sessionRegisteredAt = readClock();
      this.diagnostics.connectedConversationIds.push(conversationId);
    });
    voiceChannel.on("webSocketDisconnected", ({ conversationId }: { conversationId: string }) => {
      this.diagnostics.disconnectedConversationIds.push(conversationId);
    });
    voiceChannel.onCallStatus((event) => {
      this.diagnostics.callStatusEvents.push({ callSid: event.callSid, callStatus: event.callStatus ?? "missing" });
    });
    voiceChannel.onCallEnded((endedSession) => {
      this.diagnostics.callEndedEvents.push({
        conversationId: endedSession.conversationId,
        ...(endedSession.callSid !== undefined && { callSid: endedSession.callSid }),
      });
    });
    return { voiceChannel };
  }

  private recordError(where: string, error: unknown): void {
    const asError = error instanceof Error ? error : new Error(String(error));
    this.diagnostics.errors.push({
      where,
      message: `${asError.name}: ${asError.message}`,
      stack: (asError.stack ?? "").split("\n").slice(1, 4).map((line) => line.trim()),
    });
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const runtime = await this.getRuntime();
    switch (url.pathname) {
      case "/incoming-call":
        return this.handleIncomingCall(request, runtime);
      case "/ws":
        return this.handleWebSocketUpgrade(request, runtime);
      case "/conversation-relay-callback":
        return this.handleProviderCallback(request, runtime);
      case "/twilio/call-events/status":
        return this.handleCallStatus(request, runtime);
      case "/state":
        return this.describeState(runtime);
      case "/hang-up":
        return this.hangUp(runtime);
      default:
        return textResponse(404, "Not found", "text/plain", this.instanceId);
    }
  }

  private async handleIncomingCall(request: Request, runtime: CallRuntime): Promise<Response> {
    const form = await readForm(request);
    this.callSid = form["CallSid"];
    const twimlRequest = twiMLRequestFromForm(form);
    // The socket URL carries the CallSid so the Worker can route the
    // upgrade to this object. The SDK documents hostTwimlOptions.websocketUrl
    // for this kind of per-call affinity token.
    const websocketUrl = `wss://${this.env.TWILIO_VOICE_PUBLIC_DOMAIN}/ws?callSid=${encodeURIComponent(form["CallSid"] ?? "")}`;
    const twiml = await runtime.voiceChannel.handleIncomingCall(twimlRequest, {
      hostTwimlOptions: { websocketUrl },
    });
    return textResponse(200, twiml, "application/xml", this.instanceId);
  }

  private handleWebSocketUpgrade(request: Request, runtime: CallRuntime): Response {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return textResponse(426, "Expected a WebSocket upgrade", "text/plain", this.instanceId);
    }
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    // accept(), not ctx.acceptWebSocket(): hibernation would drop the SDK's
    // in-memory call state between messages.
    server.accept();
    this.diagnostics.socketOpenedAt = readClock();
    server.addEventListener("close", (event: CloseEvent) => {
      this.diagnostics.socketEvents.push(`close ${event.code} ${event.reason} clean=${event.wasClean}`);
    });
    server.addEventListener("error", (event: Event) => {
      this.diagnostics.socketEvents.push(`error ${"message" in event ? String((event as ErrorEvent).message) : ""}`);
    });
    const socket = createNodeStyleSocket(server, {
      onReceived: (text) => {
        const messageType = readMessageType(text);
        this.diagnostics.receivedMessageTypes.push(messageType);
        if (messageType === "setup") this.diagnostics.setupReceivedAt = readClock();
        if (messageType === "prompt") {
          this.diagnostics.lastPromptReceivedAt = readClock();
          this.diagnostics.firstTokenSentAfterLastPromptAt = undefined;
        }
      },
      onSent: (text) => {
        this.diagnostics.sentMessages.push(text);
        this.diagnostics.firstTokenSentAfterLastPromptAt ??= readClock();
      },
    });
    const socketForSdk = this.env.SOCKET_ADAPTER === "none" ? server : socket;
    try {
      runtime.voiceChannel.handleWebSocketConnection(
        socketForSdk as unknown as Parameters<VoiceChannel["handleWebSocketConnection"]>[0],
      );
    } catch (error) {
      this.recordError("handleWebSocketConnection", error);
      server.close(1011, "Socket handoff failed");
      return textResponse(500, "Socket handoff failed", "text/plain", this.instanceId);
    }
    return new Response(null, {
      status: 101,
      webSocket: client,
      headers: { "x-call-session-instance": this.instanceId },
    });
  }

  private async handleProviderCallback(request: Request, runtime: CallRuntime): Promise<Response> {
    const result = await runtime.voiceChannel.handleTwilioProviderCallback(await readForm(request));
    return textResponse(result.status, result.content, result.contentType, this.instanceId);
  }

  private async handleCallStatus(request: Request, runtime: CallRuntime): Promise<Response> {
    const result = await runtime.voiceChannel.handleCallStatusEvent(await readForm(request));
    return textResponse(result.status, result.content, result.contentType, this.instanceId);
  }

  // Hangs up through the SDK, which calls the Twilio REST API with the
  // twilio package and then releases the session.
  private async hangUp(runtime: CallRuntime): Promise<Response> {
    if (this.callSid === undefined) {
      return textResponse(409, "No call", "text/plain", this.instanceId);
    }
    const hungUp = await runtime.voiceChannel.endCall(this.callSid);
    return textResponse(200, JSON.stringify({ hungUp }), "application/json", this.instanceId);
  }

  private describeState(runtime: CallRuntime): Response {
    const conversationId = this.diagnostics.connectedConversationIds.at(-1) as ConversationId | undefined;
    const voiceChannel = runtime.voiceChannel;
    const state = {
      instanceId: this.instanceId,
      durableObjectId: this.ctx.id.toString(),
      callSid: this.callSid ?? null,
      conversationId: conversationId ?? null,
      sessionActive: conversationId === undefined ? false : voiceChannel.isConversationActive(conversationId),
      sessionPresent: conversationId === undefined ? false : voiceChannel.getConversationSession(conversationId) !== undefined,
      socketTracked: conversationId === undefined ? false : voiceChannel.getWebsocket(conversationId) !== null,
      diagnostics: this.diagnostics,
      outboundCalls: listOutboundCalls(this.outboundCallIndexAtStart),
    };
    return textResponse(200, JSON.stringify(state), "application/json", this.instanceId);
  }
}
