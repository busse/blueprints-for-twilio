// How a conversation can end, and which endings count as a success. This is
// the piano tuner's list. In your own project, change it here and in the
// `outcome` rule in migrations/0001_receipts.sql. No other file lists them.

export const OUTCOMES = ["confirmed", "rescheduled", "cancelled", "handed_to_person", "no_action"] as const;
export type Outcome = (typeof OUTCOMES)[number];

/** The report divides cost by successes. Here, a success is an appointment the assistant kept on the calendar: confirmed, or moved to a time that works. */
export const isSuccess = (outcome: Outcome): boolean => outcome === "confirmed" || outcome === "rescheduled";
