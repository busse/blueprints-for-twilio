// What a call keeps in its Durable Object's storage, so an eviction or a
// deploy mid-call doesn't lose the call or write its receipt twice.
//
// The object writes one record under one key after every step that changes
// what the next turn needs: the incoming call, the socket token, the socket
// opening, each turn, an interrupt, the call's ending, and the receipt. A
// restarted object reads it back, routes the call again from the stored
// signed fields with the server-side routing table, and carries on.
//
// The record holds the signed incoming-call form, so it holds the caller's
// number, like the object's memory does. It never holds the socket token
// itself, only its SHA-256 digest. When the call's records are written, the
// record is replaced by a short closed record with no number, state, or
// transcript in it, which is enough to refuse a second receipt.
//
// A call that gets no further callback, such as one whose object restarted
// and that Twilio never reached again, would otherwise keep its live record,
// and the caller's number in it, for as long as the object's storage lasts.
// So every write of a live record also sets the object's alarm to a time
// limit past now. Activity moves the alarm on. When it fires, the call's
// records are closed once and the live record is replaced by the closed
// one. Closing the records removes the alarm.
//
// The storage is injected. The Worker passes the Durable Object's own
// storage and alarm, and tests pass the in-memory one below.

import type { ConversationState } from "../../agent/turn";
import type { CallTotals } from "./call-receipt";
import type { CallEnding } from "./spoken-replies";
import type { OutboundGate } from "../../reminders/outbound-conversation";

export type CallStorage = {
  get: (key: string) => Promise<unknown>;
  put: (key: string, value: unknown) => Promise<void>;
  /**
   * Sets the object's one alarm to fire `delayMs` from now by the host's
   * own clock, replacing any earlier one. A delay, since the call's clock
   * can be a test's fixed clock and the alarm runs on real time.
   */
  setAlarm: (delayMs: number) => Promise<void>;
  deleteAlarm: () => Promise<void>;
};

export const STORED_CALL_KEY = "call";

/** Where the receipt is. "writing" means a write started and its answer wasn't stored, so it's never sent again. */
export type StoredReceipt = "not_written" | "writing" | "recorded" | "skipped" | "failed";

export type StoredLiveCall = {
  version: 1;
  kind: "live";
  /** The signed incoming-call form, read again on restore. */
  fields: Record<string, string>;
  publicHost: string;
  /** The firm routed when the call started. A restore that routes elsewhere refuses the call. */
  firm: string;
  startedAtMs: number;
  /** The socket token's digest, never the token. */
  token: { digest: number[]; expiresAtMs: number; used: boolean } | null;
  failedTokenAttempts: number;
  /** Whether a socket was ever accepted for this call. */
  socketOpened: boolean;
  conversationId: string | null;
  /** The conversation id recorded for the firm, and what recording it answered. */
  conversationRecorded: string | null;
  conversationRecord: string | null;
  state: ConversationState | null;
  stateLoaded: boolean;
  totals: CallTotals;
  spokenCharacters: number;
  firstTokenMs: number[];
  interrupts: number;
  ending: CallEnding | null;
  /** Every flag a turn of this call raised, once each. */
  flags: string[];
  receipt: StoredReceipt;
  /** A reminder call: the reminder, who it's for, and how far the identity check got. Absent on an incoming call. */
  outbound?: StoredOutbound;
};

/** What a reminder call keeps across a restart. */
export type StoredOutbound = {
  reminderId: string;
  policyholderName: string;
  gate: OutboundGate;
  /** The outcome recorded for the attempt, or null before one was. */
  outcome: string | null;
};

export type StoredClosedCall = {
  version: 1;
  kind: "closed";
  firm: string;
  callSid: string;
  ending: CallEnding | null;
  receipt: StoredReceipt;
};

export type StoredCall = StoredLiveCall | StoredClosedCall;

/** A stored record this code can read, or null. */
export const readStoredCall = (value: unknown): StoredCall | null => {
  if (typeof value !== "object" || value === null) return null;
  const record = value as { version?: unknown; kind?: unknown };
  if (record.version !== 1 || (record.kind !== "live" && record.kind !== "closed")) return null;
  return value as StoredCall;
};

/**
 * In-memory storage for tests and for a host that has none. Values are
 * copied, as the real storage does. The alarm is only recorded, on the
 * clock given: nothing fires it, so a test calls the session's alarm()
 * itself.
 */
export const createMemoryCallStorage = (
  clock: () => number = Date.now,
): CallStorage & { entries: Map<string, unknown>; alarmAtMs: () => number | null } => {
  const entries = new Map<string, unknown>();
  let alarmAtMs: number | null = null;
  return {
    entries,
    alarmAtMs: () => alarmAtMs,
    get: async (key) => (entries.has(key) ? structuredClone(entries.get(key)) : undefined),
    put: async (key, value) => {
      entries.set(key, structuredClone(value));
    },
    setAlarm: async (delayMs) => {
      alarmAtMs = clock() + delayMs;
    },
    deleteAlarm: async () => {
      alarmAtMs = null;
    },
  };
};
