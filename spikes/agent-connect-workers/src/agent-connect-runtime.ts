// Builds one Agent Connect instance and SMS channel per isolate and wires
// the stub agent into it. Only public SDK exports are used here.

import { SMSChannel, TAC } from "twilio-agent-connect";
import { runStubAgent } from "./stub-agent.js";

export type SpikeEnvironment = {
  TWILIO_ACCOUNT_SID: string;
  TWILIO_AUTH_TOKEN: string;
  TWILIO_API_KEY: string;
  TWILIO_API_SECRET: string;
  TWILIO_PHONE_NUMBER: string;
  TWILIO_CONVERSATION_CONFIGURATION_ID: string;
  TAC_ANALYTICS_DISABLED: string;
};

type TurnWaiter = {
  resolve: (reply: string) => void;
  reject: (error: unknown) => void;
};

export type AgentConnectRuntime = {
  smsChannel: SMSChannel;
  /** Resolves with the reply once the stub agent has answered and the reply was sent. */
  waitForTurn: (conversationId: string, timeoutMilliseconds: number) => Promise<string>;
};

const createRuntime = async (environment: SpikeEnvironment): Promise<AgentConnectRuntime> => {
  const tac = await TAC.create({
    config: {
      accountSid: environment.TWILIO_ACCOUNT_SID,
      authToken: environment.TWILIO_AUTH_TOKEN,
      apiKey: environment.TWILIO_API_KEY,
      apiSecret: environment.TWILIO_API_SECRET,
      phoneNumber: environment.TWILIO_PHONE_NUMBER,
      conversationConfigurationId: environment.TWILIO_CONVERSATION_CONFIGURATION_ID,
    },
  });
  const smsChannel = new SMSChannel(tac);
  tac.registerChannel(smsChannel);

  const turnWaiters = new Map<string, TurnWaiter>();

  // The channel does not await this callback (processWebhook resolves before
  // the agent runs), so the reply is sent by hand here and the waiter is
  // settled once the send has finished. Returning null turns off auto-send.
  tac.onMessageReady(async ({ conversationId, message, session }) => {
    const waiter = turnWaiters.get(conversationId);
    try {
      const reply = await runStubAgent(message);
      await smsChannel.sendResponse(session, reply);
      waiter?.resolve(reply);
    } catch (error) {
      waiter?.reject(error);
    }
    return null;
  });

  const waitForTurn = (conversationId: string, timeoutMilliseconds: number): Promise<string> =>
    new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        turnWaiters.delete(conversationId);
        reject(new Error(`No reply for ${conversationId} within ${timeoutMilliseconds} ms`));
      }, timeoutMilliseconds);
      turnWaiters.set(conversationId, {
        resolve: (reply) => {
          clearTimeout(timer);
          turnWaiters.delete(conversationId);
          resolve(reply);
        },
        reject: (error) => {
          clearTimeout(timer);
          turnWaiters.delete(conversationId);
          reject(error);
        },
      });
    });

  return { smsChannel, waitForTurn };
};

let runtimePromise: Promise<AgentConnectRuntime> | undefined;

/** Returns the isolate's runtime, creating it on first use. A failed creation is retried next time. */
export const getAgentConnectRuntime = (environment: SpikeEnvironment): Promise<AgentConnectRuntime> => {
  if (runtimePromise === undefined) {
    runtimePromise = createRuntime(environment).catch((error: unknown) => {
      runtimePromise = undefined;
      throw error;
    });
  }
  return runtimePromise;
};
