// How the voice channel is wired into the Worker: its routes bypass the web
// app, every webhook is checked before any work, the call objects never see
// the service-role key, telemetry stays off, and wrangler.toml holds the
// Durable Object and the aliases with no route, domain, or account id.
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { ROUTES } from "../../../src/index";
import { channelBindings, CHANNEL_ROUTES, VOICE_CHANNEL_ROUTES, worker } from "../../../src/worker";
import { createVoiceRuntime, requireVoiceAnalyticsDisabled } from "../../../src/channels/voice/agent-connect";
import { firmProblemFor } from "../../../src/channels/voice/index";
import { buildRoutingTable } from "../../../src/channels/sms/routing";
import { SPOKEN } from "../../../src/channels/voice/spoken-replies";
import { handleVoiceWebhook, MAX_VOICE_BODY_BYTES, type VoiceWebhookDependencies } from "../../../src/channels/voice/webhook";
import type { VoiceLogEntry } from "../../../src/channels/voice/call-session";
import { signingConfigurationFrom } from "../../../src/channels/webhook-signature";
import { BINDINGS, FAKE_ACCOUNT_SID, FIRM_A, FIRM_B } from "../../sms/firms";
import { incomingCallFields, parseTwiml, signForm, signSocketUrl } from "./fake-conversation-relay";

const repositoryRoot = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const CALL_SID = `CA${"b".repeat(32)}`;
const ORIGIN = "https://voice.example.com";

const READY_BINDINGS: Readonly<Record<string, string>> = {
  ...BINDINGS,
  SUPABASE_URL: "http://127.0.0.1:9",
  SUPABASE_ANON_KEY: "dummy-anon-key-for-local-tests",
  [`AGENT_ACCOUNT_EMAIL_${FIRM_A.keySuffix}`]: "assistant@saltmarsh.example",
  [`AGENT_ACCOUNT_PASSWORD_${FIRM_A.keySuffix}`]: "dummy-password-for-local-tests",
};

const signedForm = (path: string, fields: Record<string, string>, authToken?: string): Request =>
  new Request(`${ORIGIN}${path}`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": signForm(`${ORIGIN}${path}`, fields, authToken) },
    body: new URLSearchParams(fields).toString(),
  });

type Forwarded = { callSid: string; path: string; body: unknown; headers: Record<string, string> };

const harness = (bindings: Readonly<Record<string, string>> = READY_BINDINGS) => {
  const forwarded: Forwarded[] = [];
  const logs: VoiceLogEntry[] = [];
  const dependencies: VoiceWebhookDependencies = {
    signing: signingConfigurationFrom(bindings),
    accountSid: bindings["TWILIO_ACCOUNT_SID"] ?? "",
    routingTable: buildRoutingTable(bindings),
    firmProblem: firmProblemFor(bindings),
    callObject: (callSid) => ({
      fetch: async (request) => {
        const text = await request.text();
        forwarded.push({ callSid, path: new URL(request.url).pathname + new URL(request.url).search, body: text ? JSON.parse(text) : null, headers: Object.fromEntries(request.headers.entries()) });
        return new Response("forwarded", { status: 200 });
      },
    }),
    log: (entry) => logs.push(entry),
  };
  return { dependencies, forwarded, logs };
};

describe("the Worker's voice routes", () => {
  it("are served outside the app router, next to the SMS webhook", () => {
    expect(CHANNEL_ROUTES).toEqual(["/webhook", "/intelligence-webhook"]);
    expect(VOICE_CHANNEL_ROUTES).toEqual([
      "/twiml",
      "/ws",
      "/conversation-relay-callback",
      "/twilio/call-events/status",
      "/twiml/outbound",
      "/twilio/call-events/outbound-status",
    ]);
    for (const route of VOICE_CHANNEL_ROUTES) expect(ROUTES as readonly string[]).not.toContain(route);
  });

  it("refuse a forged incoming call with 403 even with no cookie, no Origin, and no call objects", async () => {
    const env = { SUPABASE_URL: "", SUPABASE_ANON_KEY: "", APP_BUILD_ID: "test", ...READY_BINDINGS };
    const request = signedForm("/twiml", incomingCallFields({ callSid: CALL_SID, from: FIRM_A.policyholderPhone, to: FIRM_A.number }), "wrong-dummy-token");
    const response = await worker.fetch(request, env, {} as ExecutionContext);
    expect(response.status).toBe(403);
  });

  it("refuse a signed call politely when the Worker has no call objects", async () => {
    const env = { SUPABASE_URL: "", SUPABASE_ANON_KEY: "", APP_BUILD_ID: "test", ...READY_BINDINGS };
    const request = signedForm("/twiml", incomingCallFields({ callSid: CALL_SID, from: FIRM_A.policyholderPhone, to: FIRM_A.number }));
    const response = await worker.fetch(request, env, {} as ExecutionContext);
    expect(response.status).toBe(200);
    expect(parseTwiml(await response.text())).toMatchObject({ say: SPOKEN.refused, hangsUp: true });
  });

  it("never hand the call objects the service-role key, the reset token, or the namespace itself", () => {
    const passed = channelBindings({
      SUPABASE_URL: "http://127.0.0.1:54461",
      SUPABASE_ANON_KEY: "anon",
      APP_BUILD_ID: "test",
      SUPABASE_SERVICE_ROLE_KEY: "not-for-the-channel",
      RESET_DISPATCH_TOKEN: "not-for-the-channel",
      CALL_SESSIONS: {} as DurableObjectNamespace,
    });
    expect(Object.keys(passed).sort()).toEqual(["APP_BUILD_ID", "SUPABASE_ANON_KEY", "SUPABASE_URL"]);
  });
});

describe("the voice webhook checks, before any call object", () => {
  it("forwards a signed, routable call to the object named by its CallSid, with the host Twilio called", async () => {
    const { dependencies, forwarded } = harness();
    const fields = incomingCallFields({ callSid: CALL_SID, from: FIRM_A.policyholderPhone, to: FIRM_A.number });
    const response = await handleVoiceWebhook(signedForm("/twiml", fields), dependencies);
    expect(response.status).toBe(200);
    expect(forwarded).toEqual([{ callSid: CALL_SID, path: "/incoming-call", body: { fields, publicHost: "voice.example.com" }, headers: { "content-type": "application/json" } }]);
  });

  it("refuses with a spoken line and no object for an unknown number, a firm without credentials, or a withheld caller", async () => {
    const { dependencies, forwarded, logs } = harness();
    const cases = [
      incomingCallFields({ callSid: CALL_SID, from: FIRM_A.policyholderPhone, to: "+15555550199" }),
      incomingCallFields({ callSid: CALL_SID, from: FIRM_B.policyholderPhone, to: FIRM_B.number }),
      { ...incomingCallFields({ callSid: CALL_SID, from: FIRM_A.policyholderPhone, to: FIRM_A.number }), From: "anonymous" },
      incomingCallFields({ callSid: CALL_SID, from: FIRM_A.policyholderPhone, to: FIRM_A.number, accountSid: `AC${"1".repeat(32)}` }),
    ];
    for (const fields of cases) {
      const response = await handleVoiceWebhook(signedForm("/twiml", fields), dependencies);
      expect(parseTwiml(await response.text())).toMatchObject({ say: SPOKEN.refused, hangsUp: true, relay: {} });
    }
    expect(forwarded).toEqual([]);
    const routing = logs.filter((entry) => entry.event !== "webhook.signature");
    expect(routing.map((entry) => entry.reason)).toEqual(["unknown_number", "agent_credentials_missing", "invalid_caller_number", "invalid_account"]);
    expect(logs.filter((entry) => entry.event === "webhook.signature").map((entry) => entry.outcome)).toEqual(["accepted", "accepted", "accepted", "accepted"]);
  });

  it("refuses a body over the limit unread, and a wrong method", async () => {
    const { dependencies, forwarded } = harness();
    const big = new Request(`${ORIGIN}/twiml`, { method: "POST", body: "x".repeat(MAX_VOICE_BODY_BYTES + 1) });
    expect((await handleVoiceWebhook(big, dependencies)).status).toBe(413);
    expect((await handleVoiceWebhook(new Request(`${ORIGIN}/twiml`), dependencies)).status).toBe(405);
    expect(forwarded).toEqual([]);
  });

  it("routes signed callbacks by their CallSid, and refuses another account's", async () => {
    const { dependencies, forwarded } = harness();
    const fields = { ...incomingCallFields({ callSid: CALL_SID, from: FIRM_A.policyholderPhone, to: FIRM_A.number }), CallStatus: "completed" };
    await handleVoiceWebhook(signedForm("/conversation-relay-callback", fields), dependencies);
    await handleVoiceWebhook(signedForm("/twilio/call-events/status", fields), dependencies);
    expect(forwarded.map((entry) => `${entry.callSid} ${entry.path}`)).toEqual([`${CALL_SID} /action-callback`, `${CALL_SID} /status-callback`]);
    const other = await handleVoiceWebhook(signedForm("/twilio/call-events/status", { ...fields, AccountSid: `AC${"2".repeat(32)}` }), dependencies);
    expect(other.status).toBe(403);
    expect(forwarded).toHaveLength(2);
  });

  it("never builds a candidate from X-Forwarded-Host, X-Forwarded-Proto, or CF-Visitor", async () => {
    const { dependencies, forwarded, logs } = harness();
    const fields = incomingCallFields({ callSid: CALL_SID, from: FIRM_A.policyholderPhone, to: FIRM_A.number });
    const spoofHeaders = { "x-forwarded-host": "attacker.fake-tunnel.test", "x-forwarded-proto": "https", "cf-visitor": '{"scheme":"https"}' };
    const signedForAttacker = new Request("http://voice.example.com/twiml", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": signForm("https://attacker.fake-tunnel.test/twiml", fields), ...spoofHeaders },
      body: new URLSearchParams(fields).toString(),
    });
    expect((await handleVoiceWebhook(signedForAttacker, dependencies)).status).toBe(403);
    expect(forwarded).toEqual([]);

    const signedForReceivedHost = new Request("http://voice.example.com/twiml", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": signForm("https://voice.example.com/twiml", fields), ...spoofHeaders },
      body: new URLSearchParams(fields).toString(),
    });
    expect((await handleVoiceWebhook(signedForReceivedHost, dependencies)).status).toBe(200);
    expect(forwarded[0]?.body).toMatchObject({ publicHost: "voice.example.com" });
    expect(logs.filter((entry) => entry.event === "webhook.signature").map((entry) => entry["url_basis"])).toEqual(["none", "received_https"]);
  });

  it("forwards a signed socket upgrade with its query, and refuses an unsigned one", async () => {
    const { dependencies, forwarded } = harness();
    const socketUrl = `wss://voice.example.com/ws?callSid=${CALL_SID}&callToken=abc`;
    const unsigned = new Request(`${ORIGIN}/ws?callSid=${CALL_SID}&callToken=abc`, { headers: { upgrade: "websocket" } });
    expect((await handleVoiceWebhook(unsigned, dependencies)).status).toBe(403);
    const signed = new Request(`${ORIGIN}/ws?callSid=${CALL_SID}&callToken=abc`, { headers: { upgrade: "websocket", "x-twilio-signature": signSocketUrl(socketUrl) } });
    await handleVoiceWebhook(signed, dependencies);
    expect(forwarded.map((entry) => entry.path)).toEqual([`/socket?callSid=${CALL_SID}&callToken=abc`]);
    expect(forwarded[0]?.headers["upgrade"]).toBe("websocket");
  });
});

describe("telemetry", () => {
  it("refuses to build an Agent Connect instance unless TAC_ANALYTICS_DISABLED is true, before any request", async () => {
    expect(() => requireVoiceAnalyticsDisabled(undefined)).toThrow("TAC_ANALYTICS_DISABLED");
    expect(() => requireVoiceAnalyticsDisabled("false")).toThrow("TAC_ANALYTICS_DISABLED");
    const route = buildRoutingTable(BINDINGS).routes.find((candidate) => candidate.slug === FIRM_A.slug)!;
    const originalFetch = globalThis.fetch;
    let requests = 0;
    globalThis.fetch = (async () => {
      requests += 1;
      return new Response("{}");
    }) as typeof fetch;
    try {
      await expect(
        createVoiceRuntime(route, "voice.example.com", { accountSid: FAKE_ACCOUNT_SID, authToken: "dummy", apiKey: "dummy", apiSecret: "dummy", analyticsDisabled: "false" }),
      ).rejects.toThrow("TAC_ANALYTICS_DISABLED");
    } finally {
      globalThis.fetch = originalFetch;
    }
    expect(requests).toBe(0);
    expect(firmProblemFor({ ...READY_BINDINGS, TAC_ANALYTICS_DISABLED: "false" })(route)).toBe("telemetry_not_disabled");
    expect(firmProblemFor(READY_BINDINGS)(route)).toBeNull();
  });
});

const listFiles = (directory: string): string[] =>
  readdirSync(join(repositoryRoot, directory), { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? listFiles(`${directory}/${entry.name}`) : [`${directory}/${entry.name}`],
  );

describe("configuration and source", () => {
  const config = readFileSync(join(repositoryRoot, "wrangler.toml"), "utf8");

  it("wrangler.toml binds the call objects, adds their migration, and aliases ws, with telemetry off", () => {
    expect(config).toMatch(/\[\[durable_objects\.bindings\]\]\nname = "CALL_SESSIONS"\nclass_name = "CallSessionObject"/);
    expect(config).toMatch(/\[\[migrations\]\]\ntag = "v1-call-sessions"\nnew_sqlite_classes = \["CallSessionObject"\]/);
    expect(config).toMatch(/^"ws" = "\.\/src\/channels\/voice\/ws-module-replacement\.ts"$/m);
    expect(config).toMatch(/^TAC_ANALYTICS_DISABLED = "true"$/m);
  });

  it("the Worker exports the class wrangler.toml names", async () => {
    const module = await import("../../../src/worker");
    expect(typeof module.CallSessionObject).toBe("function");
  });

  it.each(listFiles("src/channels/voice").filter((file) => file.endsWith(".ts")))("%s names no service role and writes to the console only from index.ts", (file) => {
    const source = readFileSync(join(repositoryRoot, file), "utf8");
    expect(source).not.toMatch(/SERVICE_ROLE|service_role|serviceRole/);
    if (!file.endsWith("/index.ts")) expect(source).not.toMatch(/console\./);
  });

  it("logs no caller number, token, or spoken text", () => {
    const session = readFileSync(join(repositoryRoot, "src/channels/voice/call-session.ts"), "utf8");
    for (const call of session.match(/log\(\{[^}]*\}\)/g) ?? []) {
      expect(call).not.toMatch(/callerNumber|calledNumber|\btoken\b|\btext\b|\.text\b|\bmessage\b/);
    }
  });
});
