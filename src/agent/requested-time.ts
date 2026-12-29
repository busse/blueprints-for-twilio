// Whether a message asks for one exact time, decided by code. The turn uses
// it before it books a time the policyholder was never shown: a model may say
// they asked for it, and this checks.
//
// Code can't tell what a sentence means, so it doesn't try. It says yes only
// when all of these hold:
//
// 1. The message has one clock time, and a day: a weekday, a date with its
//    month, "today", or "tomorrow".
// 2. Everything it names matches the slot, in the firm's time zone. A weekday
//    alone means one of the next six days.
// 3. Every other word is on the short list below. "Not", "from", "before",
//    "or", and any word nobody listed make the answer no.
//
// A no costs one more message: the policyholder gets the open times and picks.

import { localDateTime } from "../domain/time";

const WEEKDAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];

/** Words that can surround a requested time without changing what's asked. Leave out any word that could turn the request around. */
const REQUEST_WORDS = new Set([
  "hi", "hello", "hey", "please", "thanks", "thank", "ok", "okay", "yes", "sure", "great", "perfect", "good",
  "can", "could", "would", "will", "you", "we", "i", "i'd", "i'll", "me", "let's", "lets", "like", "want", "do", "take", "make",
  "move", "reschedule", "change", "switch", "book", "schedule", "put", "it", "my", "our", "the", "this", "inspection", "appointment", "visit",
  "to", "on", "at", "for", "in", "works",
]);

const MONTH_DAY = new RegExp(`\\b(${MONTHS.join("|")}) (\\d{1,2})(?:st|nd|rd|th)?\\b(?!:)`, "g");
const CLOCK = /(?:\bat )?\b(\d{1,2})(?::(\d{2}))? ?(am|pm)\b|(?:\bat )?\b(\d{1,2}):(\d{2})\b|\bat (\d{1,2})\b(?: o'clock)?|\b(noon)\b/g;

/** Minutes since midnight. With no "am" or "pm", 8 to 11 is morning, 12 is noon, and 1 to 6 is afternoon. */
const minutesOf = (hour: number, minute: number, suffix: string | undefined): number | null => {
  if (minute > 59) return null;
  if (suffix) return hour >= 1 && hour <= 12 ? ((hour % 12) + (suffix === "pm" ? 12 : 0)) * 60 + minute : null;
  if (hour >= 8 && hour <= 18) return hour * 60 + minute;
  return hour >= 1 && hour <= 6 ? (hour + 12) * 60 + minute : null;
};

/** Whether the message asks for exactly this start time, in words this file knows. */
export const asksForTime = (message: string, startsAt: string, timeZone: string, now: Date): boolean => {
  const slot = localDateTime(new Date(startsAt), timeZone);
  const today = localDateTime(now, timeZone);
  const daysAhead = Math.round((Date.UTC(slot.year, slot.month - 1, slot.day) - Date.UTC(today.year, today.month - 1, today.day)) / 86_400_000);

  const dates: boolean[] = [];
  const clocks: (number | null)[] = [];
  const rest = message
    .toLowerCase()
    .replace(/[‘’ʼ]/g, "'")
    .replace(/\b([ap])\.m\b\.?/g, "$1m")
    .replace(/[,.!?\s]+/g, " ")
    .replace(MONTH_DAY, (_match, month: string, day: string) => {
      dates.push(MONTHS.indexOf(month) + 1 === slot.month && Number(day) === slot.day);
      return " ";
    })
    .replace(CLOCK, (_match, hour?: string, minute?: string, suffix?: string, plainHour?: string, plainMinute?: string, atHour?: string, noon?: string) => {
      clocks.push(noon ? 12 * 60 : minutesOf(Number(hour ?? plainHour ?? atHour), Number(minute ?? plainMinute ?? 0), suffix));
      return " ";
    })
    .replace(/\b(?:how|what) about\b/g, " ");

  const weekdays: number[] = [];
  const relativeDays: number[] = [];
  for (const word of rest.split(" ").filter(Boolean)) {
    if (WEEKDAYS.includes(word)) weekdays.push(WEEKDAYS.indexOf(word) + 1);
    else if (word === "today") relativeDays.push(0);
    else if (word === "tomorrow") relativeDays.push(1);
    else if (word === "morning" && slot.hour < 12) continue;
    else if (word === "afternoon" && slot.hour >= 12) continue;
    else if (!REQUEST_WORDS.has(word)) return false;
  }

  if (clocks.length !== 1 || clocks[0] !== slot.hour * 60 + slot.minute) return false;
  if (dates.length > 1 || weekdays.length > 1 || relativeDays.length > 1) return false;
  if (dates.length + weekdays.length + relativeDays.length === 0) return false;
  if (dates.includes(false) || weekdays.some((weekday) => weekday !== slot.isoWeekday) || relativeDays.some((days) => days !== daysAhead)) return false;
  // A weekday alone names one of the next six days. On a Tuesday, "Tuesday" could mean today or next week.
  return dates.length + relativeDays.length > 0 || (daysAhead >= 1 && daysAhead <= 6);
};
