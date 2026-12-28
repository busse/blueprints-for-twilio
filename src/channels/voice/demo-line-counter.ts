// The demo line counter: one Durable Object for the whole line, named
// DEMO_LINE_OBJECT_NAME, that admits or refuses each new call against the
// two daily caps and knows how many admitted calls are still running. The
// Worker asks it before a call's own Durable Object is created, so a
// refused call builds nothing and spends nothing on a model.
//
// One object serializes every admission, so two calls arriving together
// can't both take the last place under a cap.
//
// What it keeps, per call, for 24 hours: the CallSid, when the call
// started and ended, and a salted SHA-256 digest of the caller's number.
// The salt is random, made once, and kept only in this object. The number
// itself is never stored. Records older than a day are deleted on every
// admission and by the object's alarm, so a digest never outlives the
// rate limit that needs it.

import { DAY_MS, type Admission } from "./demo-line";

export const DEMO_LINE_OBJECT_NAME = "demo-line";

/** The object's routes. Only the Worker calls them, through the namespace. */
export const DEMO_LINE_PATHS = { admit: "/admit", end: "/end", active: "/active" } as const;

/** The storage the counter needs: the Durable Object's key-value storage, or a map in tests. */
export type CounterStorage = {
  get: <Value>(key: string) => Promise<Value | undefined>;
  put: (key: string, value: unknown) => Promise<void>;
  delete: (keys: string[]) => Promise<unknown>;
  list: <Value>(options: { prefix: string }) => Promise<Map<string, Value>>;
  setAlarm: (atMs: number) => Promise<void>;
};

export type CallRecord = {
  /** Salted SHA-256 of the caller's number, in hex. */
  caller: string;
  startedAtMs: number;
  endedAtMs: number | null;
};

const CALL_PREFIX = "call:";
const SALT_KEY = "salt";

/** The grace past the longest call before an unended call stops counting as running. */
export const ACTIVE_GRACE_MS = 60_000;

const hex = (bytes: ArrayBuffer | Uint8Array): string =>
  Array.from(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");

export type AdmitInput = { callSid: string; callerNumber: string; nowMs: number; callsPerCallerPerDay: number; callsPerDay: number };

export type DemoLineCounter = {
  /** Admits or refuses a new call. A call already admitted (a retried webhook) is admitted again without counting twice. */
  admit: (input: AdmitInput) => Promise<Admission>;
  /** Marks an admitted call as ended. Unknown calls are ignored. */
  end: (callSid: string, nowMs: number) => Promise<void>;
  /** Admitted calls that haven't ended and started within the longest call plus a grace. */
  active: (nowMs: number, maxCallMs: number) => Promise<number>;
  /** Deletes records older than a day. The alarm runs it. */
  purge: (nowMs: number) => Promise<number>;
};

export const createDemoLineCounter = (storage: CounterStorage): DemoLineCounter => {
  const saltOf = async (): Promise<string> => {
    const existing = await storage.get<string>(SALT_KEY);
    if (existing) return existing;
    const salt = hex(crypto.getRandomValues(new Uint8Array(32)));
    await storage.put(SALT_KEY, salt);
    return salt;
  };

  const digestOf = async (callerNumber: string): Promise<string> => {
    const salt = await saltOf();
    return hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${salt}:${callerNumber}`)));
  };

  const records = () => storage.list<CallRecord>({ prefix: CALL_PREFIX });

  const purge = async (nowMs: number): Promise<number> => {
    const expired = [...(await records())].filter(([, record]) => nowMs - record.startedAtMs >= DAY_MS).map(([key]) => key);
    if (expired.length > 0) await storage.delete(expired);
    return expired.length;
  };

  return {
    admit: async (input) => {
      await purge(input.nowMs);
      const key = `${CALL_PREFIX}${input.callSid}`;
      if (await storage.get<CallRecord>(key)) return "admitted";
      const recent = [...(await records()).values()];
      if (recent.length >= input.callsPerDay) return "line_limit";
      const caller = await digestOf(input.callerNumber);
      if (recent.filter((record) => record.caller === caller).length >= input.callsPerCallerPerDay) return "caller_limit";
      const record: CallRecord = { caller, startedAtMs: input.nowMs, endedAtMs: null };
      await storage.put(key, record);
      await storage.setAlarm(input.nowMs + DAY_MS);
      return "admitted";
    },
    end: async (callSid, nowMs) => {
      const key = `${CALL_PREFIX}${callSid}`;
      const record = await storage.get<CallRecord>(key);
      if (!record || record.endedAtMs !== null) return;
      await storage.put(key, { ...record, endedAtMs: nowMs });
    },
    active: async (nowMs, maxCallMs) =>
      [...(await records()).values()].filter((record) => record.endedAtMs === null && nowMs - record.startedAtMs < maxCallMs + ACTIVE_GRACE_MS).length,
    purge,
  };
};

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const CALL_SID = /^CA[0-9a-f]{32}$/;
const E164 = /^\+[1-9]\d{6,14}$/;

/** The object's fetch handler. Input is checked here, though only the Worker can reach the object. */
export const handleDemoLineRequest = async (counter: DemoLineCounter, request: Request, nowMs: number): Promise<Response> => {
  const path = new URL(request.url).pathname;
  if (path === DEMO_LINE_PATHS.active) {
    const maxCallMs = Number(new URL(request.url).searchParams.get("maxCallMs"));
    if (!Number.isFinite(maxCallMs) || maxCallMs <= 0) return json({ error: "maxCallMs" }, 400);
    return json({ active: await counter.active(nowMs, maxCallMs) });
  }
  if (request.method !== "POST") return json({ error: "method" }, 405);
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  const callSid = typeof body?.["callSid"] === "string" ? body["callSid"] : "";
  if (!CALL_SID.test(callSid)) return json({ error: "callSid" }, 400);
  if (path === DEMO_LINE_PATHS.end) {
    await counter.end(callSid, nowMs);
    return json({ ended: true });
  }
  if (path === DEMO_LINE_PATHS.admit) {
    const callerNumber = typeof body?.["callerNumber"] === "string" ? body["callerNumber"] : "";
    const perCaller = Number(body?.["callsPerCallerPerDay"]);
    const perDay = Number(body?.["callsPerDay"]);
    if (!E164.test(callerNumber) || !Number.isInteger(perCaller) || !Number.isInteger(perDay) || perCaller < 1 || perDay < 1) {
      return json({ error: "input" }, 400);
    }
    return json({ admission: await counter.admit({ callSid, callerNumber, nowMs, callsPerCallerPerDay: perCaller, callsPerDay: perDay }) });
  }
  return json({ error: "not found" }, 404);
};

/** A Durable Object stub, or anything else that answers fetch. */
export type DemoLineStub = { fetch: (request: Request) => Promise<Response> };

const OBJECT_ORIGIN = "https://demo-line";

/** The Worker's side: typed calls to the one counter object. Each throws when the object doesn't answer as expected. */
export const demoLineClient = (stub: DemoLineStub) => ({
  admit: async (input: Omit<AdmitInput, "nowMs">): Promise<Admission> => {
    const response = await stub.fetch(
      new Request(`${OBJECT_ORIGIN}${DEMO_LINE_PATHS.admit}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) }),
    );
    const body = (await response.json()) as { admission?: unknown };
    if (body.admission === "admitted" || body.admission === "caller_limit" || body.admission === "line_limit") return body.admission;
    throw new Error(`the demo line counter answered ${response.status}`);
  },
  end: async (callSid: string): Promise<void> => {
    const response = await stub.fetch(
      new Request(`${OBJECT_ORIGIN}${DEMO_LINE_PATHS.end}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ callSid }) }),
    );
    if (!response.ok) throw new Error(`the demo line counter answered ${response.status}`);
  },
  active: async (maxCallMs: number): Promise<number> => {
    const response = await stub.fetch(new Request(`${OBJECT_ORIGIN}${DEMO_LINE_PATHS.active}?maxCallMs=${maxCallMs}`));
    const body = (await response.json()) as { active?: unknown };
    if (typeof body.active !== "number") throw new Error(`the demo line counter answered ${response.status}`);
    return body.active;
  },
});

export type DemoLineClient = ReturnType<typeof demoLineClient>;

/** The client for the namespace's one object, or null when the binding is missing. */
export const demoLineClientOf = (namespace: DurableObjectNamespace | undefined): DemoLineClient | null =>
  namespace ? demoLineClient(namespace.get(namespace.idFromName(DEMO_LINE_OBJECT_NAME))) : null;
