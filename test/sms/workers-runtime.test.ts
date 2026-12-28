// The SMS channel in the Workers runtime (Miniflare), with the real Twilio
// Agent Connect SDK bundled by Wrangler the same way the main Worker is.
// Firms and records are in memory (test/workerd/memory-worker.ts). Every
// request the SDK makes is caught inside the Worker, and Miniflare's
// outboundService refuses and records anything that gets past that, so the
// test can show zero real network egress.
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Miniflare, Response as MiniflareResponse, convertV4MiniflareOptions } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { OWN } from "../agent/fixtures";
import type { OutboundCall } from "../workerd/outbound";
import {
  BINDINGS,
  FAKE_API_SECRET,
  FAKE_AUTH_TOKEN,
  FAKE_SIGNING_KEY_ID,
  FAKE_SIGNING_SECRET,
  FIRM_A,
  FIRM_B,
  inboundPayload,
  SHARED_KEY_ONLY_BINDINGS,
  SHARED_KEY_SIGNER,
} from "./firms";
import { signData } from "../channels/signing";
import { signedRequest } from "./helpers";

const repositoryRoot = join(dirname(fileURLToPath(import.meta.url)), "../..");
const bundleDirectory = join(repositoryRoot, ".wrangler/test-sms-memory");

type Observations = {
  outboundCalls: OutboundCall[];
  logs: { event: string; event_id?: string; [field: string]: unknown }[];
  firms: Record<string, { calls: number; writes: { operation: string; appointmentId: string }[]; foreignAccessAttempts: string[]; receipts: number; events: [string, { status: string }][] }>;
};

let miniflare: Miniflare;
const escaped: string[] = [];

const observe = async (): Promise<Observations> =>
  (await (await miniflare.dispatchFetch("http://localhost/test/observations")).json()) as Observations;

/** Waits until the Worker logs a final entry for this event, after waitUntil work. */
const settled = async (eventId: string): Promise<Observations> => {
  const finals = new Set(["sms.turn_done", "sms.duplicate", "sms.turn_failed", "sms.not_handed_over"]);
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const observations = await observe();
    if (observations.logs.some((entry) => entry.event_id === eventId && finals.has(entry.event))) return observations;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`no final log entry for ${eventId}`);
};

const deliver = async (payload: ReturnType<typeof inboundPayload>, headers: Record<string, string> = {}) => {
  const request = signedRequest(JSON.stringify(payload), { headers });
  const response = await miniflare.dispatchFetch(request.url, {
    method: "POST",
    headers: Object.fromEntries(request.headers.entries()),
    body: JSON.stringify(payload),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
};

const describeCall = (call: OutboundCall) => `${call.method} ${call.host}${call.path}`;

const startWorker = async (bindings: Record<string, string>) => {
  const instance = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      scriptPath: join(bundleDirectory, "memory-worker.js"),
      compatibilityDate: "2026-07-01",
      compatibilityFlags: ["nodejs_compat"],
      bindings,
      outboundService: (request: { method: string; url: string }) => {
        escaped.push(`${request.method} ${request.url}`);
        return new MiniflareResponse("Blocked by the test", { status: 599 });
      },
    }),
  );
  await instance.ready;
  return instance;
};

beforeAll(async () => {
  execFileSync("npx", ["wrangler", "deploy", "--dry-run", "--config", "test/workerd/wrangler.memory.toml", "--outdir", bundleDirectory], {
    cwd: repositoryRoot,
    stdio: "pipe",
    env: { ...process.env, TAC_ANALYTICS_DISABLED: "true", WRANGLER_SEND_METRICS: "false", WRANGLER_HIDE_BANNER: "true" },
  });
  miniflare = await startWorker({ ...BINDINGS });
}, 120_000);

afterAll(async () => {
  await miniflare?.dispose();
});

describe("a signed webhook for firm A in the Workers runtime", () => {
  const payload = inboundPayload({
    text: "Yes, that works. Please confirm.",
    from: FIRM_A.policyholderPhone,
    to: FIRM_A.number,
    configurationId: FIRM_A.configurationId,
    eventId: "comm_workerd0001",
  });
  const conversationId = payload.data.conversationId;

  it("acknowledges at once and replies through the Actions API for firm A's conversation", async () => {
    const response = await deliver(payload, { "i-twilio-idempotency-token": "workerd-token-1" });
    expect(response).toEqual({ status: 200, body: { status: "accepted" } });
    const observations = await settled("comm_workerd0001");

    expect(observations.outboundCalls.map(describeCall)).toEqual([
      `GET conversations.twilio.com/v2/ControlPlane/Configurations/${FIRM_A.configurationId}`,
      `GET conversations.twilio.com/v2/Conversations/${conversationId}/Participants`,
      `POST conversations.twilio.com/v2/Conversations/${conversationId}/Actions`,
    ]);
    const action = JSON.parse(observations.outboundCalls[2]?.requestBody ?? "{}") as {
      type: string;
      payload: { from: unknown; to: unknown; content: { text: string } };
    };
    expect(action.type).toBe("SEND_MESSAGE");
    expect(action.payload.from).toEqual({ channel: "SMS", participantId: "conv_participant_agent0001" });
    expect(action.payload.to).toEqual([{ channel: "SMS", participantId: "conv_participant_customer0001" }]);
    expect(action.payload.content.text).toMatch(/^This is the automated scheduling assistant for Saltmarsh Adjusting\. Your inspection on .* is confirmed\./);

    expect(observations.firms[FIRM_A.slug]!.writes).toEqual([{ operation: "confirm", appointmentId: OWN.appointmentId }]);
    expect(observations.firms[FIRM_A.slug]!.receipts).toBe(1);
    expect(observations.firms[FIRM_B.slug]!.calls).toBe(0);
    expect(observations.firms[FIRM_B.slug]!.events).toEqual([]);
  });

  it("does no second write and sends no second reply when the same event arrives again", async () => {
    const before = await observe();
    // A different idempotency token, so the SDK's per-isolate cache can't be what stops it.
    const response = await deliver(payload, { "i-twilio-idempotency-token": "workerd-token-2" });
    expect(response.status).toBe(200);
    const after = await settled("comm_workerd0001");
    expect(after.logs.filter((entry) => entry.event === "sms.duplicate" && entry.event_id === "comm_workerd0001")).toHaveLength(1);
    expect(after.outboundCalls).toHaveLength(before.outboundCalls.length);
    expect(after.firms[FIRM_A.slug]!.writes).toHaveLength(1);
    expect(after.firms[FIRM_A.slug]!.receipts).toBe(1);
  });

  it("builds firm B its own Agent Connect instance from firm B's configuration", async () => {
    const forB = inboundPayload({ text: "Yes, confirm", from: FIRM_B.policyholderPhone, to: FIRM_B.number, eventId: "comm_workerd0002" });
    await deliver(forB);
    const observations = await settled("comm_workerd0002");
    const paths = observations.outboundCalls.map(describeCall);
    expect(paths).toContain(`GET conversations.twilio.com/v2/ControlPlane/Configurations/${FIRM_B.configurationId}`);
    expect(paths).toContain(`POST conversations.twilio.com/v2/Conversations/${forB.data.conversationId}/Actions`);
    expect(observations.firms[FIRM_A.slug]!.writes).toHaveLength(1);
  });

  it("a webhook whose configuration and number disagree is refused with no outbound call", async () => {
    const before = await observe();
    const mixed = inboundPayload({ text: "Yes", from: FIRM_A.policyholderPhone, to: FIRM_A.number, configurationId: FIRM_B.configurationId, eventId: "comm_workerd0003" });
    const response = await deliver(mixed);
    expect(response.status).toBe(403);
    const after = await observe();
    expect(after.outboundCalls).toHaveLength(before.outboundCalls.length);
    expect(after.logs.at(-1)).toMatchObject({ event: "sms.routing_refused", reason: "firms_disagree" });
  });

  it("a forged signature gets 403 and no outbound call", async () => {
    const before = await observe();
    const body = JSON.stringify(inboundPayload({ text: "Yes", from: FIRM_A.policyholderPhone, to: FIRM_A.number }));
    const forged = signedRequest(body, { authToken: "wrong-dummy-token" });
    const response = await miniflare.dispatchFetch(forged.url, { method: "POST", headers: Object.fromEntries(forged.headers.entries()), body });
    expect(response.status).toBe(403);
    await response.arrayBuffer();
    expect((await observe()).outboundCalls).toHaveLength(before.outboundCalls.length);
  });

  it("sent nothing to Segment, and no request left the Worker", async () => {
    const observations = await observe();
    expect(observations.outboundCalls.filter((call) => call.host.endsWith("segment.io"))).toEqual([]);
    expect(observations.outboundCalls.every((call) => call.host === "conversations.twilio.com")).toBe(true);
    expect(escaped).toEqual([]);
  });
});

describe("telemetry left on", () => {
  it("the channel refuses to start, so nothing reaches Twilio or Segment", async () => {
    const instance = await startWorker({ ...BINDINGS, TAC_ANALYTICS_DISABLED: "false" });
    try {
      const payload = inboundPayload({ text: "Yes", from: FIRM_A.policyholderPhone, to: FIRM_A.number, eventId: "comm_workerd0100" });
      const request = signedRequest(JSON.stringify(payload));
      const response = await instance.dispatchFetch(request.url, { method: "POST", headers: Object.fromEntries(request.headers.entries()), body: JSON.stringify(payload) });
      expect(response.status).toBe(200);
      await response.arrayBuffer();
      let observations: Observations | null = null;
      for (let attempt = 0; attempt < 100; attempt += 1) {
        observations = (await (await instance.dispatchFetch("http://localhost/test/observations")).json()) as Observations;
        if (observations.logs.some((entry) => entry.event === "sms.turn_failed")) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(observations?.logs.at(-1)).toMatchObject({ event: "sms.turn_failed", stage: "channel" });
      expect(observations?.outboundCalls).toEqual([]);
      expect(escaped).toEqual([]);
    } finally {
      await instance.dispose();
    }
  });
});

type SigningObservations = Observations & { signingConfiguration: Record<string, unknown> };

const observeOn = async (instance: Miniflare): Promise<SigningObservations> =>
  (await (await instance.dispatchFetch("http://localhost/test/observations")).json()) as SigningObservations;

/** Waits on another instance until its log has a final entry for the event. */
const settledOn = async (instance: Miniflare, eventId: string): Promise<SigningObservations> => {
  const finals = new Set(["sms.turn_done", "sms.duplicate", "sms.turn_failed", "sms.not_handed_over"]);
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const observations = await observeOn(instance);
    if (observations.logs.some((entry) => entry.event_id === eventId && finals.has(entry.event))) return observations;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`no final log entry for ${eventId}`);
};

const deliverTo = async (instance: Miniflare, payload: ReturnType<typeof inboundPayload>, options: Parameters<typeof signedRequest>[1]) => {
  const request = signedRequest(JSON.stringify(payload), options);
  const response = await instance.dispatchFetch(request.url, { method: "POST", headers: Object.fromEntries(request.headers.entries()), body: JSON.stringify(payload) });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
};

const SECRET_VALUES = [FAKE_AUTH_TOKEN, FAKE_SIGNING_SECRET, FAKE_SIGNING_KEY_ID, FAKE_API_SECRET];

describe("a webhook signed with the shared key, with no auth token configured", () => {
  it("is accepted with HMAC_SHA256, runs the turn with the real SDK, and logs which secret signed it", async () => {
    const instance = await startWorker({ ...SHARED_KEY_ONLY_BINDINGS });
    try {
      const payload = inboundPayload({ text: "Yes, that works.", from: FIRM_A.policyholderPhone, to: FIRM_A.number, configurationId: FIRM_A.configurationId, eventId: "comm_workerd0200" });
      expect(await deliverTo(instance, payload, { signer: SHARED_KEY_SIGNER })).toEqual({ status: 200, body: { status: "accepted" } });
      const observations = await settledOn(instance, "comm_workerd0200");
      expect(observations.logs.find((entry) => entry.event === "webhook.signature")).toEqual({
        event: "webhook.signature",
        outcome: "accepted",
        route: "/webhook",
        secret: "shared_key",
        algorithm: "HMAC_SHA256",
        reason: "valid",
        url_basis: "received",
        beta_settings_header: false,
      });
      expect(observations.logs.find((entry) => entry.event_id === "comm_workerd0200" && entry.event === "sms.turn_done")).toBeDefined();
      expect(observations.outboundCalls.map(describeCall).at(-1)).toMatch(/^POST conversations\.twilio\.com\/v2\/Conversations\/.*\/Actions$/);
      expect(observations.signingConfiguration).toMatchObject({ accepts: "shared_key_only", auth_token: "not_configured" });

      const signedWithToken = inboundPayload({ text: "Yes", from: FIRM_A.policyholderPhone, to: FIRM_A.number, eventId: "comm_workerd0201" });
      expect((await deliverTo(instance, signedWithToken, { authToken: FAKE_AUTH_TOKEN })).status).toBe(403);
      const after = await observeOn(instance);
      expect(after.logs.at(-1)).toMatchObject({ event: "webhook.signature", outcome: "refused", secret: "auth_token", reason: "auth_token_not_configured" });

      const serialized = JSON.stringify(after.logs);
      for (const value of SECRET_VALUES) expect(serialized).not.toContain(value);
      expect(escaped).toEqual([]);
    } finally {
      await instance.dispose();
    }
  });
});

describe("a webhook through a tunnel that hands the Worker an http URL", () => {
  it("is accepted when Twilio signed the https URL, and a spoofed X-Forwarded-Host changes nothing", async () => {
    const instance = await startWorker({ ...SHARED_KEY_ONLY_BINDINGS });
    try {
      const payload = inboundPayload({ text: "Yes, that works.", from: FIRM_A.policyholderPhone, to: FIRM_A.number, configurationId: FIRM_A.configurationId, eventId: "comm_workerd0400" });
      const body = JSON.stringify(payload);
      const signed = signedRequest(body, { signer: SHARED_KEY_SIGNER });
      expect(signed.url.startsWith("https://")).toBe(true);
      const throughTunnel = signed.url.replace(/^https:/, "http:");
      const response = await instance.dispatchFetch(throughTunnel, {
        method: "POST",
        headers: { ...Object.fromEntries(signed.headers.entries()), "x-forwarded-host": "attacker.fake-tunnel.test", "x-forwarded-proto": "https" },
        body,
      });
      expect(response.status).toBe(200);
      await response.arrayBuffer();
      const observations = await settledOn(instance, "comm_workerd0400");
      expect(observations.logs.find((entry) => entry.event === "webhook.signature")).toMatchObject({ outcome: "accepted", secret: "shared_key", url_basis: "received_https" });

      // Signed for another host: refused, whatever the forwarding headers say.
      const elsewhere = new URL(signed.url);
      elsewhere.host = "attacker.fake-tunnel.test";
      const forged = await instance.dispatchFetch(throughTunnel, {
        method: "POST",
        headers: {
          ...Object.fromEntries(signed.headers.entries()),
          "x-twilio-signature": signData(elsewhere.toString(), SHARED_KEY_SIGNER),
          "x-forwarded-host": "attacker.fake-tunnel.test",
          "x-forwarded-proto": "https",
        },
        body,
      });
      expect(forged.status).toBe(403);
      await forged.arrayBuffer();
    } finally {
      await instance.dispose();
    }
  });
});

describe("TWILIO_REQUIRE_SHARED_KEY_SIGNATURE", () => {
  it("refuses a webhook signed with the auth token, and accepts the shared key", async () => {
    const instance = await startWorker({ ...SHARED_KEY_ONLY_BINDINGS, TWILIO_AUTH_TOKEN: FAKE_AUTH_TOKEN, TWILIO_REQUIRE_SHARED_KEY_SIGNATURE: "true" });
    try {
      const refused = inboundPayload({ text: "Yes", from: FIRM_A.policyholderPhone, to: FIRM_A.number, eventId: "comm_workerd0300" });
      expect((await deliverTo(instance, refused, { authToken: FAKE_AUTH_TOKEN })).status).toBe(403);
      const observations = await observeOn(instance);
      expect(observations.logs).toEqual([
        { event: "webhook.signature", outcome: "refused", route: "/webhook", secret: "shared_key", algorithm: "none", reason: "shared_key_required", url_basis: "none", beta_settings_header: false },
      ]);
      expect(observations.outboundCalls).toEqual([]);

      const accepted = inboundPayload({ text: "Yes", from: FIRM_A.policyholderPhone, to: FIRM_A.number, configurationId: FIRM_A.configurationId, eventId: "comm_workerd0301" });
      expect((await deliverTo(instance, accepted, { signer: SHARED_KEY_SIGNER })).status).toBe(200);
      const settledObservations = await settledOn(instance, "comm_workerd0301");
      expect(settledObservations.logs.filter((entry) => entry.event === "webhook.signature").map((entry) => entry["outcome"])).toEqual(["refused", "accepted"]);
      const serialized = JSON.stringify(settledObservations.logs);
      for (const value of SECRET_VALUES) expect(serialized).not.toContain(value);
    } finally {
      await instance.dispose();
    }
  });
});
