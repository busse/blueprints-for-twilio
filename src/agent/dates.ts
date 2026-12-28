// Days and times of day the way people say them, resolved by code against
// the app's clock in the firm's time zone. The model never does date
// arithmetic: it passes the policyholder's words ("next Saturday", "after
// 4pm") to file_proposal, and these functions turn them into a firm-local
// date and time. Anything they can't read is refused, and the model is
// told to ask.
//
// The rules for relative days, with weeks starting on Monday:
//
//   today, tomorrow        today, and the day after it
//   Saturday               the first Saturday after today
//   this Saturday          the first Saturday on or after today
//   next Saturday          the Saturday of next week (Monday to Sunday)
//   Saturday next week     the same as next Saturday
//   December 19, 12/19     the next December 19 on or after today
//   2026-12-19             that date
//
// "Next Saturday" is ambiguous in English. On a Thursday some people mean
// the Saturday two days away. We chose the Saturday of next week, and every
// reply that reports a filed proposal names the full date, so the
// policyholder hears which day was asked for.

import { addCalendarDays, isoWeekdayOf, type LocalDate } from "../domain/time";

export const WEEKDAY_NAMES = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"] as const;
export type WeekdayName = (typeof WEEKDAY_NAMES)[number];

const MONTH_NAMES = [
  "january", "february", "march", "april", "may", "june",
  "july", "august", "september", "october", "november", "december",
];

const compareDates = (left: LocalDate, right: LocalDate): number =>
  left.year - right.year || left.month - right.month || left.day - right.day;

const isRealDate = (date: LocalDate): boolean => {
  const check = new Date(Date.UTC(date.year, date.month - 1, date.day));
  return check.getUTCFullYear() === date.year && check.getUTCMonth() === date.month - 1 && check.getUTCDate() === date.day;
};

/** 1 for Monday through 7 for Sunday, or null. Accepts "sat", "Saturday", "saturdays". */
const weekdayNumber = (word: string): number | null => {
  const lower = word.toLowerCase().replace(/s$/, "");
  if (lower.length < 3) return null;
  const index = WEEKDAY_NAMES.findIndex((name) => name.toLowerCase().startsWith(lower));
  return index === -1 ? null : index + 1;
};

const monthNumber = (word: string): number | null => {
  const lower = word.toLowerCase().replace(/\.$/, "");
  if (lower.length < 3) return null;
  const index = MONTH_NAMES.findIndex((name) => name.startsWith(lower));
  return index === -1 ? null : index + 1;
};

/** The first date on or after `from` that falls on the weekday. */
const onOrAfter = (from: LocalDate, isoWeekday: number): LocalDate =>
  addCalendarDays(from, (isoWeekday - isoWeekdayOf(from) + 7) % 7);

/** The next occurrence of a month and day, on or after today. */
const nextMonthDay = (today: LocalDate, month: number, day: number): LocalDate | null => {
  for (const year of [today.year, today.year + 1]) {
    const candidate = { year, month, day };
    if (isRealDate(candidate) && compareDates(candidate, today) >= 0) return candidate;
  }
  return null;
};

/**
 * Resolves a day as a person says it, relative to `today` (firm-local).
 * Returns null when the words don't name one day.
 */
export const resolveDay = (phrase: string, today: LocalDate): LocalDate | null => {
  const text = phrase
    .toLowerCase()
    .replace(/[,.]/g, " ")
    .replace(/\b(the|on|of|for|coming|day|please)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (text.length === 0) return null;

  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (iso) {
    const date = { year: Number(iso[1]), month: Number(iso[2]), day: Number(iso[3]) };
    return isRealDate(date) ? date : null;
  }
  if (text === "today") return today;
  if (text === "tomorrow") return addCalendarDays(today, 1);
  if (text === "after tomorrow") return addCalendarDays(today, 2);

  const numeric = /^(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?$/.exec(text);
  if (numeric) {
    const month = Number(numeric[1]);
    const day = Number(numeric[2]);
    if (numeric[3]) {
      const year = numeric[3].length === 2 ? 2000 + Number(numeric[3]) : Number(numeric[3]);
      const date = { year, month, day };
      return isRealDate(date) ? date : null;
    }
    return nextMonthDay(today, month, day);
  }

  // An optional weekday, then a month and a day: "Saturday December 19th".
  const named = /^(?:([a-z]+) )?([a-z]+) (\d{1,2})(?:st|nd|rd|th)?(?: (\d{4}))?$/.exec(text);
  if (named && named[2] && monthNumber(named[2]) !== null) {
    const month = monthNumber(named[2]) ?? 0;
    const day = Number(named[3]);
    const date = named[4] ? { year: Number(named[4]), month, day } : nextMonthDay(today, month, day);
    if (!date || !isRealDate(date)) return null;
    if (named[1]) {
      const weekday = weekdayNumber(named[1]);
      if (weekday === null || weekday !== isoWeekdayOf(date)) return null;
    }
    return date;
  }

  const relative = /^(this|next)? ?([a-z]+)( next week)?$/.exec(text);
  if (relative && relative[2]) {
    const weekday = weekdayNumber(relative[2]);
    if (weekday === null) return null;
    if (relative[1] === "next" || relative[3]) {
      const nextMonday = addCalendarDays(today, 8 - isoWeekdayOf(today));
      return addCalendarDays(nextMonday, weekday - 1);
    }
    if (relative[1] === "this") return onOrAfter(today, weekday);
    return onOrAfter(addCalendarDays(today, 1), weekday);
  }
  return null;
};

export type TimeOfDay = { time: string; spokenAs: "exact" | "after" | "part_of_day" };

const PARTS_OF_DAY: Record<string, string> = { morning: "09:00", afternoon: "13:00", evening: "17:00", noon: "12:00", midday: "12:00" };

/**
 * Resolves a time of day: "16:00", "4pm", "4:30 p.m.", "after 4pm",
 * "after 16:00", "anytime after 4", "morning", "afternoon", "evening", or
 * "noon". A bare hour from 1 to 7 is read as afternoon or evening, since
 * nobody books an inspection at 4 in the morning. Returns `HH:MM`, or null.
 */
export const resolveTimeOfDay = (phrase: string): TimeOfDay | null => {
  const text = phrase
    .toLowerCase()
    .replace(/\b(any ?time|in the|the|at|around|about|or so|o'?clock)\b/g, " ")
    .replace(/a\.m\.?/g, "am")
    .replace(/p\.m\.?/g, "pm")
    .replace(/\s+/g, " ")
    .trim();
  const after = /^(after|from|later than) /.exec(text);
  const rest = after ? text.slice(after[0].length) : text;
  const part = PARTS_OF_DAY[rest];
  if (part) return { time: part, spokenAs: after ? "after" : rest === "noon" || rest === "midday" ? "exact" : "part_of_day" };
  const clock = /^(\d{1,2})(?:[: ](\d{2}))? ?(am|pm)?$/.exec(rest);
  if (!clock) return null;
  let hour = Number(clock[1]);
  const minute = clock[2] ? Number(clock[2]) : 0;
  const suffix = clock[3];
  if (minute > 59) return null;
  if (suffix) {
    if (hour < 1 || hour > 12) return null;
    if (suffix === "pm" && hour !== 12) hour += 12;
    if (suffix === "am" && hour === 12) hour = 0;
  } else if (!clock[2] && hour >= 1 && hour <= 7) {
    hour += 12;
  }
  if (hour > 23) return null;
  return { time: `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`, spokenAs: after ? "after" : "exact" };
};

/** "Saturday, December 19, 2026", for the trusted record. */
export const describeDate = (date: LocalDate): string => {
  const month = MONTH_NAMES[date.month - 1] ?? "";
  return `${WEEKDAY_NAMES[isoWeekdayOf(date) - 1]}, ${month.charAt(0).toUpperCase()}${month.slice(1)} ${date.day}, ${date.year}`;
};

/** `YYYY-MM-DD`. */
export const isoDate = (date: LocalDate): string =>
  `${date.year}-${String(date.month).padStart(2, "0")}-${String(date.day).padStart(2, "0")}`;

export const weekdayOf = (date: LocalDate): WeekdayName => WEEKDAY_NAMES[isoWeekdayOf(date) - 1] ?? "Monday";

export const isBefore = (left: LocalDate, right: LocalDate): boolean => compareDates(left, right) < 0;
