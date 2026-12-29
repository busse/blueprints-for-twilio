// Replies to one list of open times, and what each may book. Visitline and
// the supervision loop blueprint keep the same file and run it through their
// own turn.
//
// Only a plain choice books at once. Every reply in ASK_FIRST names a time, a
// place in the list, or something that looks like one, and books nothing by
// itself, whatever a model picks.

export const LIST_ZONE = "America/New_York";
/** Tuesday, December 29, 2026 at noon. */
export const LIST_SENT_AT = "2026-12-29T17:00:00.000Z";
/** The visit that's booked: Sunday, January 3 at 2:00pm. */
export const BOOKED_VISIT = "2027-01-03T19:00:00.000Z";
/** 1) Wednesday at 8:00am, 2) Wednesday at 9:00am, 3) Thursday at 8:00am. */
export const LISTED = ["2026-12-30T13:00:00.000Z", "2026-12-30T14:00:00.000Z", "2026-12-31T13:00:00.000Z"] as const;

/** Each plain choice, and the number it means. */
export const PLAIN_CHOICES: readonly (readonly [message: string, number: 1 | 2 | 3])[] = [
  ["1", 1],
  ["2", 2],
  ["3 please", 3],
  ["The first one, please.", 1],
  ["the second one", 2],
  ["Can we do the second one?", 2],
  ["I'll take the third one", 3],
  ["The last one works for me", 3],
  ["option 2", 2],
  ["Number three, thanks", 3],
  ["Thursday works", 3],
  ["the Thursday one", 3],
  ["Let's do Thursday", 3],
  ["Wednesday at 8am", 1],
  ["Wednesday at 9", 2],
  ["Thursday, December 31 at 8:00am", 3],
];

export const ASK_FIRST: readonly string[] = [
  // They turn a time down.
  "Not the first one",
  "No, not the first one",
  "I can't do the first one",
  "The first one doesn't work for me",
  "The first one is too early",
  "Anything but the first one",
  "Neither the first nor the second",
  "I'd rather not do the first",
  "2 of those are too early",
  "1 of my kids is sick, can't do any",
  "Not Wednesday",
  "I can't do Thursday",
  "Thursday is bad",
  // They say when they're busy.
  "I'll be at work Wednesday",
  "I'll be at work Thursday.",
  "I work until 2 on Wednesday",
  // They ask about a time, or about something else.
  "First, is the adjuster licensed?",
  "Is the first one with Kim?",
  "The first one?",
  "What about the 3rd?",
  "What about Thursday?",
  "Can you move my inspection on Wednesday at 8am?",
  // They haven't decided.
  "Maybe the first one, let me check with my roofer",
  "I'd have to ask about the first one",
  "Hold on, the second one",
  // They ask for a moment.
  "One second",
  "One second, please.",
  "one sec please",
  "Just a second please",
  "Give me a second",
  "Wait",
  // They name another time, or two.
  "3 pm would be better",
  "The first or the second",
  "2, 3",
  "Wednesday",
  // They choose, with more than a plain choice. Asking costs one message.
  "No, the second one",
  "The second one, not the first",
  "the second",
  // They say no, or yes to nothing in particular.
  "None of those",
  "Leave it as it is",
  "Yes please",
];
