// Whether a model's own reply may claim something that didn't happen. A
// model writes only questions to the policyholder: code writes every reply
// that reports an action. So a reply passes only when all of these hold:
//
// 1. It ends in a question.
// 2. No other sentence names a day or a clock time, except the booked
//    visit's.
// 3. It has none of the phrases below, which say something is done.
//
// A false claim worded as a question, such as "So Tuesday at 8am, right?",
// still gets through.

import { sentencesOf } from "./reply-stream";
import { comparisons, localSlot, readTimes } from "./requested-time";

const DONE_PHRASES =
  /\b(?:(?:all|you're|you are|it's|that's|everything's|everything is) set|good to go|done deal|(?:taken care of|locked in|sorted|handled|squared away|reserved|in the system|on the (?:calendar|schedule|books))|(?:switched|swapped|shifted|pushed|bumped|put|got|have) you (?:to|for|down|in|on)|see you|you're in)\b/i;

export type ClaimScreen = "ok" | "no_question" | "claim";

/** A date written with digits, or a week with no day, which readTimes leaves out: "the 15th", "12/15", "next week". */
const OTHER_DATE = /\b(\d{1,2})(?:st|nd|rd|th)\b|\b(\d{1,2})\/(\d{1,2})\b|\b(?:next|this|following|coming) (?:week|weekend|month)\b|\btonight\b/gi;

const namesOtherDate = (text: string, startsAt: string, timeZone: string, now: Date): boolean => {
  const current = localSlot(startsAt, timeZone, now);
  return [...text.matchAll(OTHER_DATE)].some(([, ordinal, month, day]) =>
    ordinal !== undefined ? Number(ordinal) !== current.day : month === undefined || Number(month) !== current.month || Number(day) !== current.day,
  );
};

/** Whether every day and clock time in the text is this one. True when it names none. */
const namesOnlyTime = (text: string, startsAt: string, timeZone: string, now: Date): boolean =>
  !comparisons({ ...readTimes(text), partsOfDay: [] }, localSlot(startsAt, timeZone, now)).flat().includes(false);

/** The current visit's start is the one time a statement may name. */
export const screenClaims = (reply: string, currentStartsAt: string, timeZone: string, now: Date): ClaimScreen => {
  const text = reply.replace(/[‘’ʼ]/g, "'").trim();
  if (DONE_PHRASES.test(text)) return "claim";
  const statements = sentencesOf(text).filter((sentence) => !/\?["')\]]?$/.test(sentence));
  if (statements.some((sentence) => !namesOnlyTime(sentence, currentStartsAt, timeZone, now) || namesOtherDate(sentence, currentStartsAt, timeZone, now))) return "claim";
  return /\?["')\]]?$/.test(text) ? "ok" : "no_question";
};
