// The assistant's misses: places where a caller or a texter said something
// the assistant didn't handle. This is the TypeScript twin of the
// receipt_signals table and its CHECK
// (supabase/migrations/20261217100001_misses.sql).
//
// A receipt signal is a name and a count, stored beside a receipt. It
// never holds what anyone said. The channels write them for the signals
// the turn already raises as flags, or that a call already logs, and that
// receipts had no column for:
//
//   reply_replaced        a screen replaced the model's reply before it was sent
//   unclear_turn          the assistant couldn't tell what the person wanted
//                         and asked again
//   code_reading_missed   the model was asked to do something the code reads
//                         on its own (a plain yes to "does that time still
//                         work?", a choice of an offered time, or a request
//                         for open times), because the code didn't read it
//   conversation_closed   the person said they needed nothing more and got
//                         the fixed closing reply. Not a miss on its own: a
//                         conversation without it and without an action is
//   turn_too_slow         a call's turn passed its time limit, and the caller
//                         was handed to a person
//   call_time_limit       a call reached its length cap and was ended
//
// A voice call has one receipt, so its counts are summed over the call. A
// text message turn has one receipt with a count of 1 for each signal.

/** The receipt_signals.signal CHECK, in its order. */
export const RECEIPT_SIGNALS = [
  "reply_replaced",
  "unclear_turn",
  "code_reading_missed",
  "conversation_closed",
  "turn_too_slow",
  "call_time_limit",
] as const;

export type ReceiptSignal = (typeof RECEIPT_SIGNALS)[number];

/** A receipt's signals, by name. A signal that didn't happen is absent. */
export type SignalCounts = Partial<Record<ReceiptSignal, number>>;

/** The receipt_signals.count CHECK: 1 to 100. */
export const MAX_SIGNAL_COUNT = 100;

export const isReceiptSignal = (value: string): value is ReceiptSignal => (RECEIPT_SIGNALS as readonly string[]).includes(value);

/** The turn flags that are stored as signals of the same name. */
const TURN_FLAG_SIGNALS: readonly ReceiptSignal[] = ["reply_replaced", "unclear_turn", "code_reading_missed", "conversation_closed"];

/** One turn's signals, from its flags. Other flags are logged and not stored. */
export const signalsOfFlags = (flags: readonly string[]): SignalCounts =>
  Object.fromEntries(TURN_FLAG_SIGNALS.filter((signal) => flags.includes(signal)).map((signal) => [signal, 1]));

/** Two sets of counts added, each held at the column's limit. */
export const addSignals = (left: SignalCounts, right: SignalCounts): SignalCounts => {
  const total: SignalCounts = {};
  for (const signal of RECEIPT_SIGNALS) {
    const count = (left[signal] ?? 0) + (right[signal] ?? 0);
    if (count > 0) total[signal] = Math.min(count, MAX_SIGNAL_COUNT);
  }
  return total;
};

export const hasSignals = (counts: SignalCounts | undefined): counts is SignalCounts =>
  counts !== undefined && RECEIPT_SIGNALS.some((signal) => (counts[signal] ?? 0) > 0);

/**
 * What counts as a miss on the Misses page, in its order. Each one comes
 * from a record the app keeps:
 *
 *   unclear_handoff        a handoff with the reason unclear
 *   reply_replaced         the receipt signal of the same name
 *   unclear_turn           the receipt signal of the same name
 *   code_reading_missed    the receipt signal of the same name
 *   ended_without_action   a conversation whose every receipt is no_action or
 *                          abandoned and that none closed with the fixed
 *                          closing reply. A text conversation counts once
 *                          24 hours have passed since its last receipt,
 *                          since until then it may go on.
 *   turn_too_slow          the receipt signal of the same name
 *   call_time_limit        the receipt signal of the same name
 */
export const MISS_KINDS = [
  "unclear_handoff",
  "reply_replaced",
  "unclear_turn",
  "code_reading_missed",
  "ended_without_action",
  "turn_too_slow",
  "call_time_limit",
] as const;

export type MissKind = (typeof MISS_KINDS)[number];
