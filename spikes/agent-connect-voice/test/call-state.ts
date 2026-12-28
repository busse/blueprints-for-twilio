// Reads the diagnostics route the spike Worker exposes for a call.

import type { CallDiagnostics } from "../src/call-session-object.js";
import type { OutboundCall } from "../src/outbound-interceptor.js";
import { WORKER_ORIGIN } from "./fake-conversation-relay.js";
import type { SpikeWorker } from "./spike-worker.js";

export type CallState = {
  instanceId: string;
  durableObjectId: string;
  callSid: string | null;
  conversationId: string | null;
  sessionActive: boolean;
  sessionPresent: boolean;
  socketTracked: boolean;
  diagnostics: CallDiagnostics;
  outboundCalls: OutboundCall[];
};

export const readCallState = async (worker: SpikeWorker, callSid: string): Promise<CallState> => {
  const response = await worker.miniflare.dispatchFetch(`${WORKER_ORIGIN}/calls/${callSid}/state`);
  if (response.status !== 200) throw new Error(`State route returned ${response.status}`);
  return (await response.json()) as CallState;
};

export const describeCall = (call: OutboundCall): string => `${call.method} ${call.host}${call.path}`;

export const readAllOutboundCalls = async (worker: SpikeWorker): Promise<OutboundCall[]> => {
  const response = await worker.miniflare.dispatchFetch(`${WORKER_ORIGIN}/outbound-calls`);
  const body = (await response.json()) as { outboundCalls: OutboundCall[] };
  return body.outboundCalls;
};
