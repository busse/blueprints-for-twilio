// Shows what fails when either shim is left out. These tests pass when the
// failure happens as described.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildFakeCallSid } from "../src/fixtures.js";
import { readCallState } from "./call-state.js";
import {
  buildVoiceWebhookFields,
  isTextToken,
  openRelaySocket,
  parseConversationRelayTwiml,
  postSignedForm,
  waitUntil,
} from "./fake-conversation-relay.js";
import { startSpikeWorker, type SpikeWorker } from "./spike-worker.js";

const placeCallAndReadSocketUrl = async (worker: SpikeWorker, callSid: string): Promise<string> => {
  const response = await postSignedForm(worker, "/twiml", buildVoiceWebhookFields(callSid, "ringing"));
  return parseConversationRelayTwiml(await response.text()).relayAttributes["url"] ?? "";
};

describe("bundle without the ws alias", () => {
  let worker: SpikeWorker;

  beforeAll(async () => {
    worker = await startSpikeWorker({ voiceMode: "relay-only", withoutWsAlias: true });
  });

  afterAll(async () => {
    await worker.miniflare.dispose();
  });

  it("registers the call but sends no reply, because WebSocket from ws is undefined", async () => {
    const callSid = buildFakeCallSid(11);
    const connection = await openRelaySocket(worker, await placeCallAndReadSocketUrl(worker, callSid));
    connection.sendSetup(callSid, {});
    connection.sendPrompt("Hello");

    await waitUntil(async () => (await readCallState(worker, callSid)).diagnostics.errors.length > 0);
    const state = await readCallState(worker, callSid);
    expect(state.sessionActive).toBe(true);
    expect(state.diagnostics.errors[0]?.where).toBe("sendStreamingResponse");
    expect(state.diagnostics.errors[0]?.message).toBe(
      "TypeError: Cannot read properties of undefined (reading 'OPEN')",
    );
    expect(connection.received.filter(isTextToken)).toEqual([]);
    await connection.close();
    expect(worker.escapedRequests).toEqual([]);
  });
});

describe("raw Workers socket handed to the SDK without the adapter", () => {
  let worker: SpikeWorker;

  beforeAll(async () => {
    worker = await startSpikeWorker({ voiceMode: "relay-only", socketAdapter: "none" });
  });

  afterAll(async () => {
    await worker.miniflare.dispose();
  });

  it("fails the handoff because a Workers WebSocket has no on() method", async () => {
    const callSid = buildFakeCallSid(12);
    const socketUrl = await placeCallAndReadSocketUrl(worker, callSid);
    await expect(openRelaySocket(worker, socketUrl)).rejects.toThrow(/500/);

    const state = await readCallState(worker, callSid);
    expect(state.diagnostics.errors[0]?.where).toBe("handleWebSocketConnection");
    expect(state.diagnostics.errors[0]?.message).toBe("TypeError: ws.on is not a function");
    expect(worker.escapedRequests).toEqual([]);
  });
});
