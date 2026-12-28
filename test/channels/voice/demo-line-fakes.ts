// Fakes for the demo line counter: its storage in a map, and a Durable
// Object namespace whose one object runs the real counter on that storage.
import { createDemoLineCounter, handleDemoLineRequest, type CounterStorage, type DemoLineCounter } from "../../../src/channels/voice/demo-line-counter";

export type MemoryCounterStorage = CounterStorage & { entries: Map<string, unknown>; alarmAtMs: number | null };

export const memoryCounterStorage = (): MemoryCounterStorage => {
  const entries = new Map<string, unknown>();
  const storage: MemoryCounterStorage = {
    entries,
    alarmAtMs: null,
    get: async <Value>(key: string) => entries.get(key) as Value | undefined,
    put: async (key, value) => {
      entries.set(key, structuredClone(value));
    },
    delete: async (keys) => keys.map((key) => entries.delete(key)),
    list: async <Value>(options: { prefix: string }) =>
      new Map([...entries].filter(([key]) => key.startsWith(options.prefix)).map(([key, value]) => [key, value as Value])),
    setAlarm: async (atMs) => {
      storage.alarmAtMs = atMs;
    },
  };
  return storage;
};

/** A namespace whose one object is the real counter, with a clock the test sets. */
export const fakeDemoLineNamespace = (clock: () => number = Date.now) => {
  const storage = memoryCounterStorage();
  const counter: DemoLineCounter = createDemoLineCounter(storage);
  const requests: string[] = [];
  const namespace = {
    idFromName: (name: string) => name,
    get: () => ({
      fetch: (request: Request) => {
        requests.push(new URL(request.url).pathname);
        return handleDemoLineRequest(counter, request, clock());
      },
    }),
  } as unknown as DurableObjectNamespace;
  return { namespace, counter, storage, requests };
};
