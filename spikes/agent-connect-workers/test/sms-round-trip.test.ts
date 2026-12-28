import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  FAKE_ACCOUNT_SID,
  FAKE_AGENT_PARTICIPANT_ID,
  FAKE_AUTH_TOKEN,
  FAKE_CONVERSATION_CONFIGURATION_ID,
  FAKE_CONVERSATION_ID,
  FAKE_CUSTOMER_PARTICIPANT_ID,
  buildInboundSmsWebhookPayload,
} from "../src/fixtures.js";
import type { OutboundCall } from "../src/outbound-interceptor.js";
import { STUB_AGENT_REPLY } from "../src/stub-agent.js";
import { startSpikeWorker, type SpikeWorker } from "./spike-worker.js";
import { buildSignedJsonWebhook, signFormWebhook } from "./twilio-signing.js";

const WORKER_ORIGIN = "http://localhost";

type WebhookResult = {
  status: number;
  body: { reply?: string; error?: string; outboundCalls?: OutboundCall[] };
};

const sendSignedWebhook = async (
  worker: SpikeWorker,
  messageText: string,
  authToken = FAKE_AUTH_TOKEN,
): Promise<WebhookResult> => {
  const rawBody = JSON.stringify(buildInboundSmsWebhookPayload(messageText, `comm_${crypto.randomUUID()}`));
  const { url, signature } = buildSignedJsonWebhook(`${WORKER_ORIGIN}/webhook`, authToken, rawBody);
  const response = await worker.miniflare.dispatchFetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", "x-twilio-signature": signature },
    body: rawBody,
  });
  return { status: response.status, body: (await response.json()) as WebhookResult["body"] };
};

const describeCall = (call: OutboundCall): string => `${call.method} ${call.host}${call.path}`;

const readAllOutboundCalls = async (worker: SpikeWorker): Promise<OutboundCall[]> => {
  const response = await worker.miniflare.dispatchFetch(`${WORKER_ORIGIN}/outbound-calls`);
  const body = (await response.json()) as { outboundCalls: OutboundCall[] };
  return body.outboundCalls;
};

describe("SMS round trip in workerd with analytics disabled", () => {
  let worker: SpikeWorker;

  beforeAll(async () => {
    worker = await startSpikeWorker("true");
  });

  afterAll(async () => {
    await worker.miniflare.dispose();
  });

  it("replies through the Actions API with the stub agent's text", async () => {
    const result = await sendSignedWebhook(worker, "Hello from a fake customer");

    expect(result.status).toBe(200);
    expect(result.body.reply).toBe(STUB_AGENT_REPLY);

    const calls = result.body.outboundCalls ?? [];
    expect(calls.map(describeCall)).toEqual([
      `GET conversations.twilio.com/v2/ControlPlane/Configurations/${FAKE_CONVERSATION_CONFIGURATION_ID}`,
      `GET conversations.twilio.com/v2/Conversations/${FAKE_CONVERSATION_ID}/Participants`,
      `POST conversations.twilio.com/v2/Conversations/${FAKE_CONVERSATION_ID}/Actions`,
    ]);
    const actionRequest = JSON.parse(calls[2]?.requestBody ?? "{}") as unknown;
    expect(actionRequest).toEqual({
      type: "SEND_MESSAGE",
      payload: {
        from: { channel: "SMS", participantId: FAKE_AGENT_PARTICIPANT_ID },
        to: [{ channel: "SMS", participantId: FAKE_CUSTOMER_PARTICIPANT_ID }],
        content: { text: STUB_AGENT_REPLY },
      },
    });
  });

  it("reuses the isolate's Agent Connect instance on the next webhook", async () => {
    const result = await sendSignedWebhook(worker, "A second message");

    expect(result.status).toBe(200);
    expect((result.body.outboundCalls ?? []).map(describeCall)).toEqual([
      `GET conversations.twilio.com/v2/Conversations/${FAKE_CONVERSATION_ID}/Participants`,
      `POST conversations.twilio.com/v2/Conversations/${FAKE_CONVERSATION_ID}/Actions`,
    ]);
  });

  it("rejects a webhook signed with the wrong token and makes no outbound call", async () => {
    const callCountBefore = (await readAllOutboundCalls(worker)).length;
    const result = await sendSignedWebhook(worker, "Forged message", "wrong-dummy-token");

    expect(result.status).toBe(403);
    expect((await readAllOutboundCalls(worker)).length).toBe(callCountBefore);
  });

  it("validates a classic form-encoded Messaging webhook signature with the twilio package", async () => {
    const url = `${WORKER_ORIGIN}/messaging-webhook`;
    const parameters = { From: "+15555550123", To: "+15555550100", Body: "Hello", MessageSid: `SM${"0".repeat(32)}` };
    const sendForm = (signature: string) =>
      worker.miniflare.dispatchFetch(url, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": signature },
        body: new URLSearchParams(parameters).toString(),
      });

    const signed = await sendForm(signFormWebhook(url, FAKE_AUTH_TOKEN, parameters));
    expect(signed.status).toBe(501);
    expect(await signed.json()).toMatchObject({ signatureValid: true });

    const forged = await sendForm(signFormWebhook(url, "wrong-dummy-token", parameters));
    expect(forged.status).toBe(403);
    await forged.arrayBuffer();
  });

  it("sends nothing to Segment and lets no request leave the Worker", async () => {
    // The Worker flushes analytics inside every webhook request, so any
    // Segment batch would already be in the recorded calls.
    const calls = await readAllOutboundCalls(worker);

    expect(calls.filter((call) => call.host.endsWith("segment.io"))).toEqual([]);
    expect(calls.every((call) => call.host === "conversations.twilio.com")).toBe(true);
    expect(worker.escapedRequests).toEqual([]);
  });
});

describe("SMS round trip in workerd with analytics left on", () => {
  let worker: SpikeWorker;

  beforeAll(async () => {
    worker = await startSpikeWorker("false");
  });

  afterAll(async () => {
    await worker.miniflare.dispose();
  });

  it("records the Segment batch the SDK sends, and still lets nothing leave the Worker", async () => {
    const result = await sendSignedWebhook(worker, "Hello with analytics on");
    expect(result.status).toBe(200);

    const segmentCalls = (result.body.outboundCalls ?? []).filter((call) => call.host.endsWith("segment.io"));
    expect(segmentCalls.map(describeCall)).toEqual(["POST api.segment.io/v1/batch"]);

    type SegmentBatch = { batch?: { event?: string; anonymousId?: string }[] };
    const batch = (JSON.parse(segmentCalls[0]?.requestBody ?? "{}") as SegmentBatch).batch ?? [];
    expect(batch.map((entry) => entry.event).sort()).toEqual(["Message Received", "Response Sent"]);
    expect(batch.every((entry) => entry.anonymousId === FAKE_ACCOUNT_SID)).toBe(true);
    expect(worker.escapedRequests).toEqual([]);
  });
});
