// Limits for a phone line anyone can call. The hosted demo turns them on
// with DEMO_LINE="true". docs/deploying.md lists each one and what it
// protects against.
//
// Every value lives in the Worker's configuration and has a safe default
// here. A value that isn't a whole number falls back to its default, and a
// number outside its range is clamped into it, so a typo can never lift a
// cap.
//
// Variables, all optional:
//   DEMO_LINE                        "true" turns on the demo line's limits
//                                    and the shared demonstration caller
//   DEMO_LINE_CLOSED                 the kill switch. Empty or "false" leaves
//                                    the line open. Any other value closes it,
//                                    on every firm's number, demo or not.
//   VOICE_MAX_CALL_SECONDS           the longest a call may run, every call.
//                                    10 minutes by default, 4 on the demo line
//   DEMO_CALLS_PER_CALLER_PER_DAY    calls one number may place in 24 hours
//   DEMO_CALLS_PER_DAY               calls the whole line takes in 24 hours
//   DEMO_RESET_INTERVAL_MINUTES      how often the data returns to the seed
//
// The shared demonstration caller: on the demo line, every caller is
// treated as the routed firm's demonstration persona, a seeded, fictional
// policyholder. The Worker replaces the caller's number with the persona's
// before the call's Durable Object sees the call, so the call, its
// conversation state, its receipt, and any handoff hold the persona's
// fictional number. The real number reaches only the demo line counter
// (demo-line-counter.ts), as a salted digest that's deleted after a day.

type Bindings = Readonly<Record<string, unknown>>;

/** A whole-number setting: its default and the range it's clamped to. */
export type NumericLimit = { variable: string; defaultValue: number; minimum: number; maximum: number };

export const MAX_CALL_SECONDS: NumericLimit = { variable: "VOICE_MAX_CALL_SECONDS", defaultValue: 600, minimum: 60, maximum: 600 };
/** The longest call's default on the demo line, where anyone can call. Four minutes covers the caller script. */
export const DEMO_MAX_CALL_SECONDS = 240;
export const CALLS_PER_CALLER_PER_DAY: NumericLimit = { variable: "DEMO_CALLS_PER_CALLER_PER_DAY", defaultValue: 3, minimum: 1, maximum: 20 };
export const CALLS_PER_DAY: NumericLimit = { variable: "DEMO_CALLS_PER_DAY", defaultValue: 25, minimum: 1, maximum: 500 };
export const RESET_INTERVAL_MINUTES: NumericLimit = { variable: "DEMO_RESET_INTERVAL_MINUTES", defaultValue: 60, minimum: 15, maximum: 1440 };

export const NUMERIC_LIMITS: readonly NumericLimit[] = [MAX_CALL_SECONDS, CALLS_PER_CALLER_PER_DAY, CALLS_PER_DAY, RESET_INTERVAL_MINUTES];

/** The window both daily caps count over, and how long a caller's digest is kept. */
export const DAY_MS = 24 * 60 * 60 * 1000;

export type DemoLineSettings = {
  /** DEMO_LINE is "true": the caps and the shared demonstration caller apply. */
  enabled: boolean;
  /** The kill switch. Applies on every number, whether or not the demo line is on. */
  closed: boolean;
  maxCallSeconds: number;
  callsPerCallerPerDay: number;
  callsPerDay: number;
  resetIntervalMinutes: number;
};

const text = (bindings: Bindings, key: string): string => {
  const value = bindings[key];
  return typeof value === "string" ? value.trim() : "";
};

/** Reads a whole-number setting. Not a whole number: the default. Out of range: clamped. */
export const readLimit = (bindings: Bindings, limit: NumericLimit, defaultValue = limit.defaultValue): number => {
  const raw = text(bindings, limit.variable);
  if (!/^\d+$/.test(raw)) return defaultValue;
  return Math.min(limit.maximum, Math.max(limit.minimum, Number(raw)));
};

/** The kill switch fails closed: only an empty value or "false" leaves the line open. */
export const isLineClosed = (bindings: Bindings): boolean => {
  const value = text(bindings, "DEMO_LINE_CLOSED").toLowerCase();
  return value !== "" && value !== "false";
};

export const demoLineSettingsFrom = (bindings: Bindings): DemoLineSettings => {
  const enabled = text(bindings, "DEMO_LINE") === "true";
  return {
    enabled,
    closed: isLineClosed(bindings),
    maxCallSeconds: readLimit(bindings, MAX_CALL_SECONDS, enabled ? DEMO_MAX_CALL_SECONDS : MAX_CALL_SECONDS.defaultValue),
    callsPerCallerPerDay: readLimit(bindings, CALLS_PER_CALLER_PER_DAY),
    callsPerDay: readLimit(bindings, CALLS_PER_DAY),
    resetIntervalMinutes: readLimit(bindings, RESET_INTERVAL_MINUTES),
  };
};

/** What the demo line counter answers for a new call. */
export type Admission = "admitted" | "caller_limit" | "line_limit";

/** What a caller hears when the line doesn't take the call. Each ends the call, and none runs a model. */
export const DEMO_LINE_SPOKEN = {
  closed: "Thank you for calling the Visitline demo. The demo line is closed right now. Please try again another day. Goodbye.",
  lineLimit: "Thank you for calling the Visitline demo. The demo has reached its limit for today. Please try again tomorrow. Goodbye.",
  callerLimit:
    "Thank you for calling the Visitline demo. This number has reached its limit of demo calls for today. Please try again tomorrow. Goodbye.",
} as const;

export const spokenRefusalFor = (admission: Exclude<Admission, "admitted">): string =>
  admission === "line_limit" ? DEMO_LINE_SPOKEN.lineLimit : DEMO_LINE_SPOKEN.callerLimit;

/** Twilio's fields about the caller: the number and where it's registered (FromCity, CallerZip, and so on). */
const CALLER_FIELD = /^(From|Caller)/;

/**
 * The form with the caller's number replaced by the shared demonstration
 * caller's. The fields Twilio derives from the caller's number, such as
 * FromCity and CallerState, are dropped.
 */
export const withSharedCaller = (fields: Readonly<Record<string, string>>, personaPhone: string): Record<string, string> => ({
  ...Object.fromEntries(Object.entries(fields).filter(([key]) => !CALLER_FIELD.test(key))),
  From: personaPhone,
  ...(fields["Caller"] !== undefined ? { Caller: personaPhone } : {}),
});
