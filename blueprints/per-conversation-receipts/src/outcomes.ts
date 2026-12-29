// How a conversation can end, and which endings count as a success. In your
// own project, change this piano tuner's list here, in 0001_receipts.sql, and
// in 0003_unknown_figures.sql if you run it. Both are in migrations/.

export const OUTCOMES = ["confirmed", "rescheduled", "cancelled", "handed_to_person", "no_action"] as const;
export type Outcome = (typeof OUTCOMES)[number];

/** The report divides cost by successes. Here, a success is an appointment the assistant kept on the calendar: confirmed, or moved to a time that works. */
export const isSuccess = (outcome: Outcome): boolean => outcome === "confirmed" || outcome === "rescheduled";
