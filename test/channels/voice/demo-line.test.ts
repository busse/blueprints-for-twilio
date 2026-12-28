// The public demo line's limits: the settings and their safe defaults, the
// kill switch, the two daily caps in the counter object, the longest call,
// the shared demonstration caller, and the Worker's gate in front of each
// call's Durable Object. No I/O: the counter runs on a map, and the call
// objects are recorders.
import { describe, expect, it } from "vitest";

import { buildRoutingTable } from "../../../src/channels/sms/routing";
import { handleSmsRequest } from "../../../src/channels/sms";
import {
  CALLS_PER_CALLER_PER_DAY,
  CALLS_PER_DAY,
  DAY_MS,
  DEMO_LINE_SPOKEN,
  demoLineSettingsFrom,
  MAX_CALL_SECONDS,
  RESET_INTERVAL_MINUTES,
  withSharedCaller,
} from "../../../src/channels/voice/demo-line";
import { ACTIVE_GRACE_MS, createDemoLineCounter, demoLineClient, handleDemoLineRequest } from "../../../src/channels/voice/demo-line-counter";
import { callSessionDependencies, demonstrationPhoneFor, voiceWebhookDependencies } from "../../../src/channels/voice/index";
import { handleVoiceWebhook, type DemoLineGate, type VoiceWebhookDependencies } from "../../../src/channels/voice/webhook";
import type { VoiceLogEntry } from "../../../src/channels/voice/call-session";
import { signingConfigurationFrom } from "../../../src/channels/webhook-signature";
import { firmProblemFor } from "../../../src/channels/voice/index";
import { BINDINGS, FIRM_A } from "../../sms/firms";
import { incomingCallFields, signForm } from "./fake-conversation-relay";
import { fakeDemoLineNamespace, memoryCounterStorage } from "./demo-line-fakes";

const ORIGIN = "https://voice.example.com";
const sid = (digit: string) => `CA${digit.repeat(32)}`;
/** Fictional callers, in the 555-01xx range. */
const CALLER = "+12935550120";
const OTHER_CALLER = "+12935550121";
const PERSONA = "+12915550110";

const READY_BINDINGS: Readonly<Record<string, string>> = {
  ...BINDINGS,
  SUPABASE_URL: "http://127.0.0.1:9",
  SUPABASE_ANON_KEY: "dummy-anon-key-for-local-tests",
  [`AGENT_ACCOUNT_EMAIL_${FIRM_A.keySuffix}`]: "assistant@saltmarsh.example",
  [`AGENT_ACCOUNT_PASSWORD_${FIRM_A.keySuffix}`]: "dummy-password-for-local-tests",
};

describe("the demo line's settings", () => {
  it("are off, open, and at their defaults when nothing is set", () => {
    expect(demoLineSettingsFrom({})).toEqual({
      enabled: false,
      closed: false,
      maxCallSeconds: 600,
      callsPerCallerPerDay: 3,
      callsPerDay: 25,
      resetIntervalMinutes: 60,
    });
  });

  it("turn the demo line on only for the exact value true", () => {
    expect(demoLineSettingsFrom({ DEMO_LINE: "true" }).enabled).toBe(true);
    for (const value of ["", "false", "TRUE", "1", "yes"]) expect(demoLineSettingsFrom({ DEMO_LINE: value }).enabled).toBe(false);
  });

  it("close the line on any kill switch value other than empty or false", () => {
    for (const value of ["true", "1", "yes", "closed", "TRUE"]) expect(demoLineSettingsFrom({ DEMO_LINE_CLOSED: value }).closed).toBe(true);
    for (const value of ["", " ", "false", "FALSE"]) expect(demoLineSettingsFrom({ DEMO_LINE_CLOSED: value }).closed).toBe(false);
  });

  it("fall back to the default for a value that isn't a whole number, so a typo never lifts a cap", () => {
    const read = (variable: string, value: string) => {
      const settings = demoLineSettingsFrom({ [variable]: value });
      return {
        [MAX_CALL_SECONDS.variable]: settings.maxCallSeconds,
        [CALLS_PER_CALLER_PER_DAY.variable]: settings.callsPerCallerPerDay,
        [CALLS_PER_DAY.variable]: settings.callsPerDay,
        [RESET_INTERVAL_MINUTES.variable]: settings.resetIntervalMinutes,
      }[variable];
    };
    for (const limit of [MAX_CALL_SECONDS, CALLS_PER_CALLER_PER_DAY, CALLS_PER_DAY, RESET_INTERVAL_MINUTES]) {
      for (const value of ["", "abc", "-5", "2.5", "1e9", "Infinity", "10 calls"]) {
        expect(read(limit.variable, value), `${limit.variable}=${value}`).toBe(limit.defaultValue);
      }
    }
  });

  it("clamp a whole number into its range", () => {
    expect(demoLineSettingsFrom({ VOICE_MAX_CALL_SECONDS: "99999" }).maxCallSeconds).toBe(600);
    expect(demoLineSettingsFrom({ VOICE_MAX_CALL_SECONDS: "5" }).maxCallSeconds).toBe(60);
    expect(demoLineSettingsFrom({ DEMO_CALLS_PER_CALLER_PER_DAY: "0" }).callsPerCallerPerDay).toBe(1);
    expect(demoLineSettingsFrom({ DEMO_CALLS_PER_DAY: "100000" }).callsPerDay).toBe(500);
    expect(demoLineSettingsFrom({ DEMO_RESET_INTERVAL_MINUTES: "1" }).resetIntervalMinutes).toBe(15);
    expect(demoLineSettingsFrom({ DEMO_CALLS_PER_DAY: "120" }).callsPerDay).toBe(120);
  });
});

describe("the longest call", () => {
  it("comes from VOICE_MAX_CALL_SECONDS for every call, with a ten-minute default that's four on the demo line", () => {
    expect(callSessionDependencies(READY_BINDINGS).timings.maxCallMs).toBe(600_000);
    expect(callSessionDependencies({ ...READY_BINDINGS, DEMO_LINE: "true" }).timings.maxCallMs).toBe(240_000);
    expect(callSessionDependencies({ ...READY_BINDINGS, DEMO_LINE: "true", VOICE_MAX_CALL_SECONDS: "junk" }).timings.maxCallMs).toBe(240_000);
    expect(callSessionDependencies({ ...READY_BINDINGS, VOICE_MAX_CALL_SECONDS: "120" }).timings.maxCallMs).toBe(120_000);
    expect(callSessionDependencies({ ...READY_BINDINGS, VOICE_MAX_CALL_SECONDS: "86400" }).timings.maxCallMs).toBe(600_000);
  });

  it("makes every caller the shared demonstration caller only on the demo line", () => {
    expect(callSessionDependencies(READY_BINDINGS).sharedCaller).toBe(false);
    expect(callSessionDependencies({ ...READY_BINDINGS, DEMO_LINE: "true" }).sharedCaller).toBe(true);
  });
});

describe("the demo line counter", () => {
  const limits = { callsPerCallerPerDay: 2, callsPerDay: 3 };

  it("admits calls up to the cap per caller, then refuses that caller only", async () => {
    const counter = createDemoLineCounter(memoryCounterStorage());
    expect(await counter.admit({ callSid: sid("1"), callerNumber: CALLER, nowMs: 0, ...limits })).toBe("admitted");
    expect(await counter.admit({ callSid: sid("2"), callerNumber: CALLER, nowMs: 1, ...limits })).toBe("admitted");
    expect(await counter.admit({ callSid: sid("3"), callerNumber: CALLER, nowMs: 2, ...limits })).toBe("caller_limit");
    expect(await counter.admit({ callSid: sid("4"), callerNumber: OTHER_CALLER, nowMs: 3, ...limits })).toBe("admitted");
  });

  it("refuses every caller once the line's daily cap is reached", async () => {
    const counter = createDemoLineCounter(memoryCounterStorage());
    const perCaller = { callsPerCallerPerDay: 20, callsPerDay: 2 };
    expect(await counter.admit({ callSid: sid("1"), callerNumber: CALLER, nowMs: 0, ...perCaller })).toBe("admitted");
    expect(await counter.admit({ callSid: sid("2"), callerNumber: OTHER_CALLER, nowMs: 0, ...perCaller })).toBe("admitted");
    expect(await counter.admit({ callSid: sid("3"), callerNumber: "+12935550122", nowMs: 0, ...perCaller })).toBe("line_limit");
  });

  it("admits a retried webhook for the same call without counting it twice", async () => {
    const counter = createDemoLineCounter(memoryCounterStorage());
    const one = { callsPerCallerPerDay: 1, callsPerDay: 1 };
    expect(await counter.admit({ callSid: sid("1"), callerNumber: CALLER, nowMs: 0, ...one })).toBe("admitted");
    expect(await counter.admit({ callSid: sid("1"), callerNumber: CALLER, nowMs: 5, ...one })).toBe("admitted");
    expect(await counter.admit({ callSid: sid("2"), callerNumber: OTHER_CALLER, nowMs: 5, ...one })).toBe("line_limit");
  });

  it("counts over a rolling day and deletes every record older than a day", async () => {
    const storage = memoryCounterStorage();
    const counter = createDemoLineCounter(storage);
    const one = { callsPerCallerPerDay: 1, callsPerDay: 10 };
    expect(await counter.admit({ callSid: sid("1"), callerNumber: CALLER, nowMs: 0, ...one })).toBe("admitted");
    expect(storage.alarmAtMs).toBe(DAY_MS);
    expect(await counter.admit({ callSid: sid("2"), callerNumber: CALLER, nowMs: DAY_MS - 1, ...one })).toBe("caller_limit");
    expect(await counter.admit({ callSid: sid("3"), callerNumber: CALLER, nowMs: DAY_MS, ...one })).toBe("admitted");
    expect([...storage.entries.keys()].filter((key) => key.startsWith("call:"))).toEqual([`call:${sid("3")}`]);
    expect(await counter.purge(2 * DAY_MS)).toBe(1);
    expect([...storage.entries.keys()].filter((key) => key.startsWith("call:"))).toEqual([]);
  });

  it("stores a salted digest of the caller's number and never the number", async () => {
    const storage = memoryCounterStorage();
    const counter = createDemoLineCounter(storage);
    await counter.admit({ callSid: sid("1"), callerNumber: CALLER, nowMs: 0, callsPerCallerPerDay: 3, callsPerDay: 3 });
    const stored = JSON.stringify([...storage.entries]);
    expect(stored).not.toContain(CALLER);
    expect(stored).not.toContain(CALLER.slice(1));
    expect(stored).not.toContain("5550120");
    const record = storage.entries.get(`call:${sid("1")}`) as { caller: string };
    expect(record.caller).toMatch(/^[0-9a-f]{64}$/);
    // A second counter has its own salt, so the same number gets another digest.
    const other = memoryCounterStorage();
    await createDemoLineCounter(other).admit({ callSid: sid("1"), callerNumber: CALLER, nowMs: 0, callsPerCallerPerDay: 3, callsPerDay: 3 });
    expect((other.entries.get(`call:${sid("1")}`) as { caller: string }).caller).not.toBe(record.caller);
  });

  it("counts a call as running until it ends, or until the longest call and a grace have passed", async () => {
    const counter = createDemoLineCounter(memoryCounterStorage());
    const limits = { callsPerCallerPerDay: 5, callsPerDay: 5 };
    await counter.admit({ callSid: sid("1"), callerNumber: CALLER, nowMs: 0, ...limits });
    await counter.admit({ callSid: sid("2"), callerNumber: OTHER_CALLER, nowMs: 0, ...limits });
    expect(await counter.active(1_000, 240_000)).toBe(2);
    await counter.end(sid("1"), 2_000);
    expect(await counter.active(2_000, 240_000)).toBe(1);
    expect(await counter.active(240_000 + ACTIVE_GRACE_MS, 240_000)).toBe(0);
    await counter.end(sid("9"), 2_000);
  });

  it("refuses malformed requests at the object", async () => {
    const counter = createDemoLineCounter(memoryCounterStorage());
    const post = (path: string, body: unknown) =>
      handleDemoLineRequest(counter, new Request(`https://demo-line${path}`, { method: "POST", body: JSON.stringify(body) }), 0);
    expect((await post("/admit", { callSid: "nope", callerNumber: CALLER, callsPerCallerPerDay: 1, callsPerDay: 1 })).status).toBe(400);
    expect((await post("/admit", { callSid: sid("1"), callerNumber: "anonymous", callsPerCallerPerDay: 1, callsPerDay: 1 })).status).toBe(400);
    expect((await post("/admit", { callSid: sid("1"), callerNumber: CALLER, callsPerCallerPerDay: 0, callsPerDay: 1 })).status).toBe(400);
    expect((await handleDemoLineRequest(counter, new Request("https://demo-line/active"), 0)).status).toBe(400);
    expect((await post("/other", { callSid: sid("1") })).status).toBe(404);
  });

  it("answers the Worker's typed client through the object's routes", async () => {
    const fake = fakeDemoLineNamespace(() => 0);
    const client = demoLineClient(fake.namespace.get(fake.namespace.idFromName("demo-line")));
    expect(await client.admit({ callSid: sid("1"), callerNumber: CALLER, callsPerCallerPerDay: 1, callsPerDay: 5 })).toBe("admitted");
    expect(await client.active(240_000)).toBe(1);
    await client.end(sid("1"));
    expect(await client.active(240_000)).toBe(0);
  });
});

describe("the shared demonstration caller", () => {
  it("replaces the caller's number and drops what Twilio derives from it", () => {
    const fields = { ...incomingCallFields({ callSid: sid("1"), from: CALLER, to: FIRM_A.number }), FromCity: "Somewhere", CallerZip: "00000", FromState: "XX" };
    const shared = withSharedCaller(fields, PERSONA);
    expect(shared["From"]).toBe(PERSONA);
    expect(shared["Caller"]).toBe(PERSONA);
    expect(shared["To"]).toBe(FIRM_A.number);
    expect(Object.keys(shared)).not.toContain("FromCity");
    expect(Object.keys(shared)).not.toContain("CallerZip");
    expect(JSON.stringify(shared)).not.toContain(CALLER);
  });

  it("is each seeded firm's demonstration persona, a fictional number", () => {
    const phone = demonstrationPhoneFor({ slug: "harbor-ridge", keySuffix: "HARBOR_RIDGE", configurationId: "x", phoneNumber: null });
    expect(phone).toMatch(/^\+1\d{3}55501\d{2}$/);
    expect(demonstrationPhoneFor({ slug: "no-such-firm", keySuffix: "NO_SUCH_FIRM", configurationId: "x", phoneNumber: null })).toBeNull();
  });
});

type Forwarded = { path: string; body: { fields: Record<string, string> } };

const harness = (options: { bindings?: Readonly<Record<string, string>>; counter?: DemoLineGate["counter"] | "fake"; persona?: string | null } = {}) => {
  const bindings = options.bindings ?? { ...READY_BINDINGS, DEMO_LINE: "true" };
  const forwarded: Forwarded[] = [];
  const logs: VoiceLogEntry[] = [];
  const fake = fakeDemoLineNamespace(() => 0);
  const counter = options.counter === "fake" || options.counter === undefined ? demoLineClient(fake.namespace.get(fake.namespace.idFromName("demo-line"))) : options.counter;
  const dependencies: VoiceWebhookDependencies = {
    signing: signingConfigurationFrom(bindings),
    accountSid: bindings["TWILIO_ACCOUNT_SID"] ?? "",
    routingTable: buildRoutingTable(bindings),
    firmProblem: firmProblemFor(bindings),
    callObject: () => ({
      fetch: async (request) => {
        forwarded.push({ path: new URL(request.url).pathname, body: JSON.parse(await request.text()) as Forwarded["body"] });
        return new Response("forwarded", { status: 200 });
      },
    }),
    log: (entry) => logs.push(entry),
    demoLine: {
      settings: demoLineSettingsFrom(bindings),
      counter,
      personaPhone: () => (options.persona === undefined ? PERSONA : options.persona),
    },
  };
  return { dependencies, forwarded, logs, fake };
};

const signed = (path: string, fields: Record<string, string>) =>
  new Request(`${ORIGIN}${path}`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": signForm(`${ORIGIN}${path}`, fields) },
    body: new URLSearchParams(fields).toString(),
  });

const call = (digit: string, from = CALLER) => signed("/twiml", incomingCallFields({ callSid: sid(digit), from, to: FIRM_A.number }));

describe("the Worker's gate in front of each call", () => {
  it("answers a closed line with the closed message and creates no call object", async () => {
    const { dependencies, forwarded, logs, fake } = harness({ bindings: { ...READY_BINDINGS, DEMO_LINE_CLOSED: "true" } });
    const response = await handleVoiceWebhook(call("1"), dependencies);
    const twiml = await response.text();
    expect(twiml).toContain("The demo line is closed right now.");
    expect(twiml).toContain("<Hangup/>");
    expect(forwarded).toEqual([]);
    expect(fake.requests).toEqual([]);
    expect(logs.map((entry) => entry.event)).toContain("voice.line_closed");
  });

  it("applies the kill switch even when the demo line is off", async () => {
    const { dependencies, forwarded } = harness({ bindings: { ...READY_BINDINGS, DEMO_LINE_CLOSED: "1" } });
    expect(await (await handleVoiceWebhook(call("1"), dependencies)).text()).toContain(DEMO_LINE_SPOKEN.closed);
    expect(forwarded).toEqual([]);
  });

  it("still checks the signature before the kill switch", async () => {
    const { dependencies } = harness({ bindings: { ...READY_BINDINGS, DEMO_LINE_CLOSED: "true" } });
    const forged = new Request(`${ORIGIN}/twiml`, { method: "POST", body: new URLSearchParams(incomingCallFields({ callSid: sid("1"), from: CALLER, to: FIRM_A.number })).toString() });
    expect((await handleVoiceWebhook(forged, dependencies)).status).toBe(403);
  });

  it("forwards an admitted call with the shared caller's number in place of the caller's", async () => {
    const { dependencies, forwarded, logs } = harness();
    await handleVoiceWebhook(call("1"), dependencies);
    expect(forwarded).toHaveLength(1);
    expect(forwarded[0]?.body.fields["From"]).toBe(PERSONA);
    expect(JSON.stringify(forwarded)).not.toContain(CALLER);
    expect(JSON.stringify(logs)).not.toContain(CALLER);
  });

  it("says the caller's limit is reached once a number has placed its calls for the day", async () => {
    const { dependencies, forwarded, logs } = harness({ bindings: { ...READY_BINDINGS, DEMO_LINE: "true", DEMO_CALLS_PER_CALLER_PER_DAY: "2" } });
    await handleVoiceWebhook(call("1"), dependencies);
    await handleVoiceWebhook(call("2"), dependencies);
    const refused = await (await handleVoiceWebhook(call("3"), dependencies)).text();
    expect(refused).toContain("This number has reached its limit of demo calls for today.");
    expect(forwarded).toHaveLength(2);
    expect(logs.filter((entry) => entry.event === "voice.demo_limit").map((entry) => entry["reason"])).toEqual(["caller_limit"]);
  });

  it("says the demo has reached its limit for today once the line's cap is reached", async () => {
    const { dependencies, forwarded } = harness({ bindings: { ...READY_BINDINGS, DEMO_LINE: "true", DEMO_CALLS_PER_DAY: "1" } });
    await handleVoiceWebhook(call("1"), dependencies);
    const refused = await (await handleVoiceWebhook(call("2", OTHER_CALLER), dependencies)).text();
    expect(refused).toContain("The demo has reached its limit for today.");
    expect(forwarded).toHaveLength(1);
  });

  it("refuses every call when the counter is missing, fails, or the firm has no persona", async () => {
    const missing = harness({ counter: null });
    expect(await (await handleVoiceWebhook(call("1"), missing.dependencies)).text()).toContain("<Hangup/>");
    expect(missing.forwarded).toEqual([]);
    const failing = harness({ counter: { admit: async () => { throw new Error("down"); }, end: async () => undefined } });
    await handleVoiceWebhook(call("1"), failing.dependencies);
    expect(failing.forwarded).toEqual([]);
    expect(failing.logs.map((entry) => entry["reason"])).toContain("demo_line_counter_failed");
    const noPersona = harness({ persona: null });
    await handleVoiceWebhook(call("1"), noPersona.dependencies);
    expect(noPersona.forwarded).toEqual([]);
    expect(noPersona.logs.map((entry) => entry["reason"])).toContain("demo_persona_missing");
  });

  it("leaves calls untouched when the demo line is off", async () => {
    const { dependencies, forwarded, fake } = harness({ bindings: READY_BINDINGS });
    await handleVoiceWebhook(call("1"), dependencies);
    expect(forwarded[0]?.body.fields["From"]).toBe(CALLER);
    expect(fake.requests).toEqual([]);
  });

  it("ends the call at the counter on a final status, and forwards the status with the shared caller", async () => {
    const { dependencies, forwarded, fake } = harness();
    await handleVoiceWebhook(call("1"), dependencies);
    const counterClient = demoLineClient(fake.namespace.get(fake.namespace.idFromName("demo-line")));
    expect(await counterClient.active(240_000)).toBe(1);
    const status = { ...incomingCallFields({ callSid: sid("1"), from: CALLER, to: FIRM_A.number }), CallStatus: "completed", CallDuration: "42" };
    await handleVoiceWebhook(signed("/twilio/call-events/status", status), dependencies);
    expect(await counterClient.active(240_000)).toBe(0);
    expect(forwarded.at(-1)?.body.fields["From"]).toBe(PERSONA);
    const action = { ...incomingCallFields({ callSid: sid("1"), from: CALLER, to: FIRM_A.number }), CallStatus: "in-progress" };
    await handleVoiceWebhook(signed("/conversation-relay-callback", action), dependencies);
    expect(forwarded.at(-1)?.body.fields["From"]).toBe(PERSONA);
    expect(JSON.stringify(forwarded)).not.toContain(CALLER);
  });

  it("is wired from the bindings and the counter namespace", () => {
    const fake = fakeDemoLineNamespace();
    const wired = voiceWebhookDependencies({ ...READY_BINDINGS, DEMO_LINE: "true" }, undefined, fake.namespace);
    expect(wired.demoLine?.settings.enabled).toBe(true);
    expect(wired.demoLine?.counter).not.toBeNull();
    expect(voiceWebhookDependencies(READY_BINDINGS, undefined).demoLine?.counter).toBeNull();
  });
});

describe("texts on the demo line", () => {
  const executionContext = { waitUntil: () => undefined, passThroughOnException: () => undefined } as unknown as ExecutionContext;

  it.each([{ DEMO_LINE: "true" }, { DEMO_LINE_CLOSED: "true" }])("are acknowledged and never read with %o", async (extra) => {
    const request = new Request(`${ORIGIN}/webhook`, { method: "POST", body: "{}" });
    const response = await handleSmsRequest(request, { ...READY_BINDINGS, ...extra }, executionContext);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "ignored" });
  });
});
