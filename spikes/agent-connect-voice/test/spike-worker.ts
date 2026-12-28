// Starts the bundled spike Worker and its Durable Object in Miniflare. Any
// request that escapes the Worker's own fetch interceptor reaches
// outboundService, which records it and refuses it, so the tests can assert
// zero real network egress.

import { join } from "node:path";
import { Miniflare, Response, convertV4MiniflareOptions, type Request } from "miniflare";
import {
  FAKE_ACCOUNT_SID,
  FAKE_AGENT_PHONE_NUMBER,
  FAKE_API_KEY,
  FAKE_API_SECRET,
  FAKE_AUTH_TOKEN,
  FAKE_CONVERSATION_CONFIGURATION_ID,
  FAKE_VOICE_PUBLIC_DOMAIN,
} from "../src/fixtures.js";
import { BUNDLE_DIRECTORY, BUNDLE_WITHOUT_WS_ALIAS_DIRECTORY, SPIKE_DIRECTORY } from "./build-worker-bundle.js";

export type EscapedRequest = { method: string; url: string };

export type SpikeWorker = {
  miniflare: Miniflare;
  escapedRequests: EscapedRequest[];
};

export type VoiceMode = "orchestrated" | "relay-only";

export type SpikeWorkerOptions = {
  voiceMode?: VoiceMode;
  analyticsDisabled?: "true" | "false";
  socketAdapter?: "node-style" | "none";
  /** Loads the bundle built without the ws alias, to show what fails without it. */
  withoutWsAlias?: boolean;
};

export const startSpikeWorker = async ({
  voiceMode = "orchestrated",
  analyticsDisabled = "true",
  socketAdapter = "node-style",
  withoutWsAlias = false,
}: SpikeWorkerOptions = {}): Promise<SpikeWorker> => {
  const escapedRequests: EscapedRequest[] = [];
  const miniflare = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      scriptPath: join(SPIKE_DIRECTORY, withoutWsAlias ? BUNDLE_WITHOUT_WS_ALIAS_DIRECTORY : BUNDLE_DIRECTORY, "worker.js"),
      compatibilityDate: "2026-11-01",
      compatibilityFlags: ["nodejs_compat"],
      durableObjects: { CALL_SESSIONS: { className: "CallSessionObject", useSQLite: true } },
      bindings: {
        TAC_ANALYTICS_DISABLED: analyticsDisabled,
        TWILIO_ACCOUNT_SID: FAKE_ACCOUNT_SID,
        TWILIO_AUTH_TOKEN: FAKE_AUTH_TOKEN,
        TWILIO_API_KEY: FAKE_API_KEY,
        TWILIO_API_SECRET: FAKE_API_SECRET,
        TWILIO_PHONE_NUMBER: FAKE_AGENT_PHONE_NUMBER,
        TWILIO_CONVERSATION_CONFIGURATION_ID: FAKE_CONVERSATION_CONFIGURATION_ID,
        TWILIO_VOICE_PUBLIC_DOMAIN: FAKE_VOICE_PUBLIC_DOMAIN,
        VOICE_MODE: voiceMode,
        SOCKET_ADAPTER: socketAdapter,
      },
      outboundService: (request: Request) => {
        escapedRequests.push({ method: request.method, url: request.url });
        return new Response("Blocked by the spike test", { status: 599 });
      },
    }),
  );
  await miniflare.ready;
  return { miniflare, escapedRequests };
};
