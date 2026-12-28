// Builds the Twilio Agent Connect instance for one call, inside the call's
// Durable Object. The SDK's own server (TACServer) runs on Fastify, which
// doesn't run on Workers, so the Worker mounts the SDK's VoiceChannel and
// hands it the answered call, the socket, and the action callback. Carried
// from the Agent Connect on Workers blueprint, without its SMS half.
//
// Telemetry: the SDK sends usage events unless TAC_ANALYTICS_DISABLED is
// "true". This module refuses to build an instance unless it is.
//
// The auth token: the SDK's configuration refuses an empty authToken, but on
// this path it uses the token only in TACServer's signature checks, which
// don't run here. Its requests to Twilio carry the API key. So with no auth
// token configured, the SDK gets a fixed placeholder that is no credential.

import { TAC, VoiceChannel } from "twilio-agent-connect";

export const VOICE_SOCKET_PATH = "/ws";
export const VOICE_ACTION_PATH = "/conversation-relay-callback";

export const SDK_AUTH_TOKEN_PLACEHOLDER = "not-configured-webhooks-use-the-shared-signing-key";

type Bindings = Readonly<Record<string, unknown>>;

const text = (bindings: Bindings, key: string): string => {
  const value = bindings[key];
  return typeof value === "string" ? value.trim() : "";
};

export type VoiceRuntime = { tac: TAC; voiceChannel: VoiceChannel };

/** One per call, built by the call's Durable Object. */
export const createVoiceRuntime = async (bindings: Bindings, publicHost: string): Promise<VoiceRuntime> => {
  if (text(bindings, "TAC_ANALYTICS_DISABLED") !== "true") {
    throw new Error('TAC_ANALYTICS_DISABLED must be "true", so the Agent Connect SDK sends no usage telemetry.');
  }
  process.env["TAC_ANALYTICS_DISABLED"] = "true";
  const authToken = text(bindings, "TWILIO_AUTH_TOKEN");
  const tac = await TAC.create({
    config: {
      accountSid: text(bindings, "TWILIO_ACCOUNT_SID"),
      authToken: authToken === "" ? SDK_AUTH_TOKEN_PLACEHOLDER : authToken,
      apiKey: text(bindings, "TWILIO_API_KEY"),
      apiSecret: text(bindings, "TWILIO_API_SECRET"),
      conversationConfigurationId: text(bindings, "TWILIO_CONVERSATION_CONFIGURATION_ID"),
      phoneNumber: text(bindings, "TWILIO_PHONE_NUMBER"),
      voicePublicDomain: publicHost,
      voiceWebsocketPath: VOICE_SOCKET_PATH,
      voiceActionPath: VOICE_ACTION_PATH,
    },
  });
  const voiceChannel = new VoiceChannel(tac);
  tac.registerChannel(voiceChannel);
  return { tac, voiceChannel };
};
