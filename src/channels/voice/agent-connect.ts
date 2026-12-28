// The Twilio Agent Connect side of the voice channel. Each call's Durable
// Object builds its own Agent Connect instance and VoiceChannel, from the
// routed firm's Conversation Configuration id and number, the same values
// the SMS channel builds that firm's instance from. One Conversation
// Configuration means one Twilio Conversation Memory store, so a call can
// only reach its own firm's store.
//
// The SDK's own server (TACServer) is built on Fastify and isn't used. The
// Worker checks signatures and routes, and the call's object hands the
// SDK the incoming-call form, the accepted socket, and the callbacks.
//
// The auth token may be empty. The SDK then gets the SMS channel's
// placeholder (sdkAuthTokenOf), which ../sms/agent-connect.ts explains.
//
// Telemetry: the SDK sends usage events to Segment unless
// TAC_ANALYTICS_DISABLED is "true". In a Durable Object that stays awake
// for a call, the SDK's 10 second Segment flush timer would fire, so this
// module refuses to build an instance unless the binding is "true".

import { TAC, VoiceChannel } from "twilio-agent-connect";

import { requireAnalyticsDisabled, sdkAuthTokenOf } from "../sms/agent-connect";
import type { FirmRoute } from "../sms/routing";
import { VOICE_ACTION_CALLBACK_PATH, VOICE_SOCKET_PATH } from "./paths";

export type VoiceAgentConnectSettings = {
  accountSid: string;
  authToken: string;
  apiKey: string;
  apiSecret: string;
  analyticsDisabled: string | undefined;
};

export type VoiceRuntime = { tac: TAC; voiceChannel: VoiceChannel };

/** Throws when telemetry isn't switched off. Never reads or logs a secret. */
export const requireVoiceAnalyticsDisabled = (value: string | undefined): void => {
  if (value !== "true") throw new Error('TAC_ANALYTICS_DISABLED must be "true" before the voice channel starts');
  // Copies the value into process.env, where the SDK reads it.
  requireAnalyticsDisabled(value);
};

export const createVoiceRuntime = async (
  route: FirmRoute,
  publicHost: string,
  settings: VoiceAgentConnectSettings,
): Promise<VoiceRuntime> => {
  requireVoiceAnalyticsDisabled(settings.analyticsDisabled);
  if (route.configurationId === null) throw new Error("the firm has no Conversation Configuration id");
  if (route.phoneNumber === null) throw new Error("the firm has no phone number");
  const tac = await TAC.create({
    config: {
      accountSid: settings.accountSid,
      authToken: sdkAuthTokenOf(settings.authToken),
      apiKey: settings.apiKey,
      apiSecret: settings.apiSecret,
      conversationConfigurationId: route.configurationId,
      phoneNumber: route.phoneNumber,
      voicePublicDomain: publicHost,
      voiceWebsocketPath: VOICE_SOCKET_PATH,
      voiceActionPath: VOICE_ACTION_CALLBACK_PATH,
    },
  });
  const voiceChannel = new VoiceChannel(tac);
  tac.registerChannel(voiceChannel);
  return { tac, voiceChannel };
};
