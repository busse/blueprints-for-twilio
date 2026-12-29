// A phone call on a fake clock: the real call object and Agent Connect SDK,
// with Twilio's side played here. It speaks each line at a steady rate,
// stops it when the customer talks over it, and reports what was heard, the
// way Twilio's Conversation Relay documentation describes:
//
// - Speech stops a line unless the TwiML or the line says it can't be
//   interrupted, and then the words spoken so far arrive as an interrupt.
// - Speech over a line that can't be interrupted is passed on only when
//   reportInputDuringAgentSpeech allows speech.
// - With partialPrompts, the first words of an answer arrive before the rest.
// - A new line waits for the last one, unless lines are preemptible.
//
// The database is a list of what the call asked for. test/call.test.ts runs
// the same call object against the real one.

import axios, { type InternalAxiosRequestConfig } from "axios";
import { vi } from "vitest";

import { installFakeTwilio } from "../fakes/twilio";
import { FAKE_ACCOUNT_SID, BUSINESS_NUMBER, CUSTOMERS, PUBLIC_HOST, localBindings } from "../fakes/values";
import { createCallSession } from "../src/call-session";
import type { Database } from "../src/database";
import { ruleBasedIntentModel } from "../src/rescheduling";

const CALL_SID = `CA${"a".repeat(32)}`;
const REMINDER_ID = "00000000-0000-4000-8000-000000000001";
/** An ordinary speaking rate, and the time speech recognition takes. */
const VOICE_MS_PER_CHARACTER = 75;
const SPOKEN_DIGIT_EXTRA_MILLISECONDS = 300;
const CALLER_MS_PER_CHARACTER = 65;
const RECOGNITION_MILLISECONDS = 600;

export const OPEN_TIMES = ["2026-12-17T15:00:00Z", "2026-12-17T19:00:00Z", "2026-12-18T15:00:00Z"];

/**
 * The SDK's HTTP client opens its own connections under Node, so replacing
 * fetch isn't enough. Every request it makes goes to the fake Twilio here,
 * and none can leave the machine.
 */
axios.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
  const url = axios.getUri(config);
  if (!/^https:\/\/[a-z]+\.twilio\.com\//.test(url)) throw new Error(`the fake phone refuses ${url}`);
  const response = await globalThis.fetch(url, { method: (config.method ?? "get").toUpperCase(), ...(config.data === undefined ? {} : { body: String(config.data) }) });
  const text = await response.text();
  if (response.status >= 400) throw new Error(`the fake Twilio refused ${url}`);
  return { data: text, status: response.status, statusText: "", headers: {}, config };
};

type Listener = (event: Record<string, unknown>) => void;
type End = { accept: () => void; send: (data: string) => void; close: (code?: number, reason?: string) => void; addEventListener: (type: string, listener: Listener) => void; readyState: number };

/** The two ends of a Workers socket, which Node doesn't have. */
const socketPair = (): { client: End; server: End } => {
  const listeners = [new Map<string, Listener[]>(), new Map<string, Listener[]>()] as const;
  const ends: End[] = [];
  const emit = (side: 0 | 1, type: string, event: Record<string, unknown>) => (listeners[side].get(type) ?? []).forEach((listener) => listener(event));
  const endOf = (side: 0 | 1): End => {
    const other = side === 0 ? 1 : 0;
    return {
      readyState: 1,
      accept: () => undefined,
      send: (data) => queueMicrotask(() => emit(other, "message", { data })),
      close: (code = 1000, reason = "") => {
        if (ends[side]?.readyState !== 1) return;
        for (const end of ends) end.readyState = 3;
        emit(0, "close", { code, reason });
        emit(1, "close", { code, reason });
      },
      addEventListener: (type, listener) => void listeners[side].set(type, [...(listeners[side].get(type) ?? []), listener]),
    };
  };
  ends.push(endOf(0), endOf(1));
  return { client: ends[0]!, server: ends[1]! };
};

const attribute = (twiml: string, name: string): string | null =>
  new RegExp(`<ConversationRelay[^>]* ${name}="([^"]*)"`).exec(twiml)?.[1]?.replace(/&apos;|&#39;|&#x27;/g, "'").replace(/&amp;/g, "&") ?? null;

type Line = { text: string; startedAt: number; canInterrupt: boolean; stoppedAt: number | null };

/** Answers Becky Turner's reminder call. `refuse`, `hang` and `slow` name database functions that fail, never answer, or take that many milliseconds. `voice` is how fast the assistant speaks, in milliseconds a character. */
export const answerPhone = async (options: { refuse?: string[]; hang?: string[]; slow?: Record<string, number>; openTimes?: string[]; voice?: number; reminderPhone?: string; setupCallSid?: string; keepOptOut?: (phone: string) => Promise<void>; keepDeath?: (call: { reminderId: string; callSid: string }) => Promise<void> } = {}) => {
  const msPerCharacter = options.voice ?? VOICE_MS_PER_CHARACTER;
  vi.useFakeTimers({ now: new Date("2026-12-15T16:00:00Z") });
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  installFakeTwilio();
  const pair = socketPair();
  vi.stubGlobal("WebSocketPair", class { 0 = pair.client; 1 = pair.server; });
  // Node's Response refuses the status that opens a socket.
  const PlainResponse = globalThis.Response;
  vi.stubGlobal("Response", class extends PlainResponse {
    constructor(body?: BodyInit | null, init?: ResponseInit) { super(body, init?.status === 101 ? { status: 200 } : init); }
  });

  const asked: { name: string; parameters: Record<string, unknown> }[] = [];
  const answers: Record<string, unknown> = {
    reminder_call_answered: { phone: options.reminderPhone ?? CUSTOMERS.becky.phone, full_name: CUSTOMERS.becky.name, business_name: "Ottersby Boiler Service" },
    reminder_visit: { appointment_id: "a", service: "annual boiler service", engineer_name: "Rick Dawson", starts_at: "2026-12-16T16:00:00Z", time_zone: "America/Chicago" },
    open_times: (options.openTimes ?? OPEN_TIMES).map((startsAt) => ({ starts_at: startsAt })),
    reminder_call_outcome: "recorded",
    contact_opt_out_by_phone: 1,
  };
  const database: Database = {
    call: async <Result>(name: string, parameters: Record<string, unknown> = {}): Promise<Result> => {
      asked.push({ name, parameters });
      if (options.hang?.includes(name)) return new Promise<Result>(() => undefined);
      const delay = options.slow?.[name];
      if (delay !== undefined) await new Promise((resolve) => setTimeout(resolve, delay));
      if (options.refuse?.includes(name)) throw new Error("refused");
      return (answers[name] ?? null) as Result;
    },
  };
  const session = createCallSession(localBindings(), { database, model: ruleBasedIntentModel, ...(options.keepOptOut ? { keepOptOut: options.keepOptOut } : {}), ...(options.keepDeath ? { keepDeath: options.keepDeath } : {}) });
  const post = (path: string, body: unknown) => session.fetch(new Request(`https://call-session${path}`, { method: "POST", body: JSON.stringify(body) }));
  const answered = await post("/answered", { fields: { CallSid: CALL_SID, To: CUSTOMERS.becky.phone, From: BUSINESS_NUMBER }, publicHost: PUBLIC_HOST, reminderId: REMINDER_ID });
  const twiml = await answered.text();
  if (!twiml.includes("<ConversationRelay")) throw new Error(twiml);
  const socketUrl = new URL(attribute(twiml, "url") ?? "");

  const startedAt = Date.now();
  const lines: Line[] = [];
  const events: { at: number; text: string }[] = [];
  const canPreempt = attribute(twiml, "preemptible") === "true";
  const reportsSpeech = ["any", "speech"].includes(attribute(twiml, "reportInputDuringAgentSpeech") ?? "none");
  const partials = attribute(twiml, "partialPrompts") === "true";
  let endedAt: number | null = null;
  let closedAt: number | null = null;
  pair.client.addEventListener("close", () => void (closedAt ??= Date.now()));
  let draft = "";
  // Each digit of a phone number is a word of its own.
  const lengthOf = (text: string): number => text.length * msPerCharacter + (text.match(/(?<![\w:])\d(?![\w:])/g) ?? []).length * SPOKEN_DIGIT_EXTRA_MILLISECONDS;
  const finishOf = (line: Line): number => line.stoppedAt ?? line.startedAt + lengthOf(line.text);
  const spokenOf = (line: Line, at = Date.now()): string => {
    const spoken = Math.max(0, Math.min(at, finishOf(line)) - line.startedAt);
    return [...line.text].reduce((said, _, index) => (lengthOf(line.text.slice(0, index + 1)) <= spoken ? line.text.slice(0, index + 1) : said), "");
  };
  const speak = (text: string, canInterrupt: boolean): void => {
    const now = Date.now();
    for (const line of lines) if (canPreempt && finishOf(line) > now) line.stoppedAt = Math.max(now, line.startedAt);
    lines.push({ text, canInterrupt, startedAt: Math.max(now, ...lines.map(finishOf)) + 300, stoppedAt: null });
  };
  pair.client.addEventListener("message", (event) => {
    const message = JSON.parse(String(event["data"])) as { type: string; token?: string; last?: boolean; interruptible?: boolean };
    if (message.type === "end") endedAt ??= Date.now();
    if (message.type !== "text") return;
    draft += message.token ?? "";
    if (message.last !== true) return;
    if (draft.trim() !== "") speak(draft.trim(), message.interruptible !== false);
    draft = "";
  });
  await session.fetch(new Request(`https://call-session/socket${socketUrl.search}`));
  const send = (message: object) => pair.client.send(JSON.stringify(message));
  const customParameters = Object.fromEntries([...twiml.matchAll(/<Parameter name="([^"]+)" value="([^"]+)"\/>/g)].map((match) => [match[1] ?? "", match[2] ?? ""]));
  send({ type: "setup", sessionId: `VX${"0".repeat(32)}`, accountSid: FAKE_ACCOUNT_SID, callSid: options.setupCallSid ?? CALL_SID, from: BUSINESS_NUMBER, to: CUSTOMERS.becky.phone, direction: "outbound-api", callType: "PSTN", callStatus: "IN-PROGRESS", customParameters });
  speak(attribute(twiml, "welcomeGreeting") ?? "", !["none", "dtmf"].includes(attribute(twiml, "welcomeGreetingInterruptible") ?? "any"));

  const wait = (milliseconds: number) => vi.advanceTimersByTimeAsync(milliseconds);
  const playing = (): Line | undefined => lines.find((line) => line.startedAt <= Date.now() && finishOf(line) > Date.now());
  /** Says something now. Resolves when the call has had a moment to answer. */
  const say = async (text: string): Promise<void> => {
    if (endedAt !== null) throw new Error(`the call ended before ${text}`);
    events.push({ at: Date.now(), text });
    const over = playing();
    const isLost = over !== undefined && !over.canInterrupt && !reportsSpeech;
    if (over?.canInterrupt) {
      const heard = spokenOf(over);
      for (const line of lines) if (finishOf(line) > Date.now()) line.stoppedAt = Math.max(Date.now(), line.startedAt);
      send({ type: "interrupt", utteranceUntilInterrupt: heard, durationUntilInterruptMs: Date.now() - over.startedAt });
    }
    // Their first words arrive while they're still talking.
    const firstWords = Math.min(500, text.length * CALLER_MS_PER_CHARACTER);
    await wait(firstWords);
    if (!isLost && partials) send({ type: "prompt", voicePrompt: text.slice(0, Math.floor(firstWords / CALLER_MS_PER_CHARACTER)), lang: "en-US", last: false });
    await wait(text.length * CALLER_MS_PER_CHARACTER - firstWords + RECOGNITION_MILLISECONDS);
    if (!isLost) send({ type: "prompt", voicePrompt: text, lang: "en-US", last: true });
    await wait(400);
  };
  const lastLine = (): string => lines.at(-1)?.text ?? "";
  /** Waits until the last line has been spoken up to these words, or to its end. */
  const hear = async (words?: string): Promise<void> => {
    const line = lines.at(-1)!;
    const end = words === undefined ? line.text.length : line.text.indexOf(words) + words.length;
    if (words !== undefined && !line.text.includes(words)) throw new Error(`"${words}" isn't in "${line.text}"`);
    await wait(Math.max(0, line.startedAt + lengthOf(line.text.slice(0, end)) - Date.now()) + (words === undefined ? 500 : 0));
  };
  /** The call as both people heard it, with the time each one began, in seconds. */
  const transcript = (): string => {
    const spoken = lines.map((line) => ({ at: line.startedAt, text: `Assistant: ${spokenOf(line)}${spokenOf(line) === line.text ? "" : " --"}` })).filter(({ text }) => text !== "Assistant:  --");
    const ended = endedAt === null ? [] : [{ at: endedAt, text: "(the call ends)" }];
    return [...spoken, ...events.map(({ at, text }) => ({ at, text: `Caller:    ${text}` })), ...ended]
      .sort((one, other) => one.at - other.at)
      .map(({ at, text }) => `${((at - startedAt) / 1000).toFixed(1).padStart(5)}s  ${text}`)
      .join("\n");
  };
  /** The longest time nobody spoke, up to now or the end of the call. */
  const longestSilence = (): number => {
    const until = endedAt ?? Date.now();
    const spans = [...lines.map((line) => [line.startedAt, finishOf(line)] as const), ...events.map(({ at, text }) => [at, at + text.length * CALLER_MS_PER_CHARACTER] as const)].sort((one, other) => one[0] - other[0]);
    let quietFrom = startedAt;
    let longest = 0;
    for (const [from, to] of spans) {
      longest = Math.max(longest, from - quietFrom);
      quietFrom = Math.max(quietFrom, to);
    }
    return Math.max(longest, until - quietFrom);
  };
  return {
    say, hear, wait, lastLine, transcript, longestSilence, asked, send,
    did: (name: string) => asked.filter((call) => call.name === name).length,
    outcomes: () => asked.filter((call) => call.name === "reminder_call_outcome").map((call) => call.parameters["p_outcome"]),
    hasEnded: () => endedAt !== null,
    /** Whether the call has closed the socket itself. */
    hasClosed: () => closedAt !== null,
    /** Speech Twilio reports late: the words, and only then the interrupt. */
    sayWithLateReport: async (text: string, heard: string): Promise<void> => {
      events.push({ at: Date.now(), text });
      for (const line of lines) if (finishOf(line) > Date.now()) line.stoppedAt = Math.max(Date.now(), line.startedAt);
      send({ type: "prompt", voicePrompt: text, lang: "en-US", last: true });
      await wait(100);
      send({ type: "interrupt", utteranceUntilInterrupt: heard, durationUntilInterruptMs: 400 });
      await wait(400);
    },
    /** Whether the end message arrived while a line was still being spoken. */
    endCutALine: () => endedAt !== null && lines.some((line) => finishOf(line) > endedAt!),
    hangUp: () => pair.client.close(1000, "done"),
  };
};
