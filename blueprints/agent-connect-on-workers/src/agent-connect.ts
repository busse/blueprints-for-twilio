// Builds Twilio Agent Connect instances inside the Worker. The SDK's own
// server (TACServer) runs on Fastify, which doesn't run on Workers, so the
// Worker never starts it. The Worker mounts the SDK's channels instead: it
// hands SMSChannel.processWebhook the Conversation Orchestrator webhook, and
// a call's Durable Object hands VoiceChannel the incoming call, the socket,
// and the action callback.
//
// Telemetry: the SDK sends usage events to Segment unless
// TAC_ANALYTICS_DISABLED is "true". This module refuses to build an
// instance unless it is.
//
// The auth token: the SDK's configuration refuses an empty authToken, but on
// these paths it uses the token only in TACServer's signature checks, which
// don't run here. Its requests to Twilio carry the API key. So with no auth
// token configured, the SDK gets a fixed placeholder that is no credential.

import { SMSChannel, TAC, VoiceChannel } from "twilio-agent-connect";

export const VOICE_SOCKET_PATH = "/ws";
export const VOICE_ACTION_PATH = "/conversation-relay-callback";

/** What the SDK gets as its authToken when the Worker has none. Never a credential. */
export const SDK_AUTH_TOKEN_PLACEHOLDER = "not-configured-webhooks-use-the-shared-signing-key";

type Bindings = Readonly<Record<string, unknown>>;

const text = (bindings: Bindings, key: string): string => {
  const value = bindings[key];
  return typeof value === "string" ? value.trim() : "";
};

/** Throws unless telemetry is off, and copies the setting where the SDK reads it. */
export const requireAnalyticsDisabled = (bindings: Bindings): void => {
  if (text(bindings, "TAC_ANALYTICS_DISABLED") !== "true") {
    throw new Error('TAC_ANALYTICS_DISABLED must be "true", so the Agent Connect SDK sends no usage telemetry.');
  }
  process.env["TAC_ANALYTICS_DISABLED"] = "true";
};

const createTac = (bindings: Bindings, extra: { voicePublicDomain?: string } = {}): Promise<TAC> => {
  requireAnalyticsDisabled(bindings);
  const authToken = text(bindings, "TWILIO_AUTH_TOKEN");
  return TAC.create({
    config: {
      accountSid: text(bindings, "TWILIO_ACCOUNT_SID"),
      authToken: authToken === "" ? SDK_AUTH_TOKEN_PLACEHOLDER : authToken,
      apiKey: text(bindings, "TWILIO_API_KEY"),
      apiSecret: text(bindings, "TWILIO_API_SECRET"),
      conversationConfigurationId: text(bindings, "TWILIO_CONVERSATION_CONFIGURATION_ID"),
      phoneNumber: text(bindings, "TWILIO_PHONE_NUMBER"),
      ...(extra.voicePublicDomain === undefined
        ? {}
        : { voicePublicDomain: extra.voicePublicDomain, voiceWebsocketPath: VOICE_SOCKET_PATH, voiceActionPath: VOICE_ACTION_PATH }),
    },
  });
};

export const createSmsRuntime = async (bindings: Bindings): Promise<{ tac: TAC; smsChannel: SMSChannel }> => {
  const tac = await createTac(bindings);
  const smsChannel = new SMSChannel(tac);
  tac.registerChannel(smsChannel);
  return { tac, smsChannel };
};

export type VoiceRuntime = { tac: TAC; voiceChannel: VoiceChannel };

/** One per call, built by the call's Durable Object. */
export const createVoiceRuntime = async (bindings: Bindings, publicHost: string): Promise<VoiceRuntime> => {
  const tac = await createTac(bindings, { voicePublicDomain: publicHost });
  const voiceChannel = new VoiceChannel(tac);
  tac.registerChannel(voiceChannel);
  return { tac, voiceChannel };
};
