// What a message says about a time, decided by code. The turn checks a
// model's pick against it before it books anything.
//
// Code can't tell what a sentence means, so it doesn't try. Each function
// answers a narrow question, and says no when it isn't sure.
//
// asksForTime: does the message ask for this exact time? The turn needs a yes
// before it books a time the person was never shown. All of these must hold:
//
// 1. The message has a clock time, and a day: a weekday, a date with its
//    month, "today", or "tomorrow".
// 2. Everything it names matches the slot, in the business's time zone, so
//    two different days or times never do. A weekday alone means one of the
//    next six days.
// 3. Every other word is on the short list below. "Not", "from", "before",
//    "or", and any word nobody listed make the answer no.
// 4. It doesn't describe the visit that's booked now. A weekday and a clock
//    time that are also the current visit's don't count. After "move",
//    "change", "switch", or "put", the time must follow "to": "move it to
//    Tuesday at 9am" asks for it, and "move my visit on Tuesday at 9am"
//    doesn't.
//
// refusesPick: does the message turn down this shown time? It does when it
// says a clear no, or plainly names another number, day, or time. When the
// message has a word nobody listed, only the clear no counts.
//
// A wrong no costs one more message: the person gets the open times and picks.

import { localDateTime } from "../domain/time";

const WEEKDAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const SPOKEN_NUMBERS = ["one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve"];
const POSITIONS = ["first", "second", "third"];

/** Words that can surround a requested time without changing what's asked. Leave out any word that could turn the request around. */
const REQUEST_WORDS = new Set([
  "hi", "hello", "hey", "please", "thanks", "thank", "ok", "okay", "yes", "yeah", "sure", "great", "perfect", "good", "um", "uh",
  "can", "could", "would", "will", "you", "we", "i", "i'd", "i'll", "me", "let's", "lets", "like", "want", "need", "do", "take", "make", "get",
  "move", "reschedule", "change", "switch", "book", "schedule", "put", "it", "my", "our", "the", "this", "inspection", "appointment", "visit",
  "to", "on", "at", "for", "in", "works", "actually", "instead",
]);

/** More words that can surround a choice from a list. */
const CHOICE_WORDS = new Set(["a", "one", "option", "number", "slot", "time", "that", "that's", "go", "with", "then", "pick", "choose", "is", "be", "work", "fine", "sounds", "so", "oh"]);

/** Phrases that turn down every time, or ask to leave the visit alone. */
const CLEAR_NO = [
  /^(?:no|nope|nah|none)(?: sorry)?$/,
  /\bno (?:thanks|thank you)\b/,
  /\bnone of (?:those|these|them|the times)\b/,
  /\bneither\b/,
  /\b(?:that|those|these|they) (?:doesn't|don't|won't|do not|does not|will not) work\b/,
  /\b(?:can't|cannot|can not) (?:do|make) any of (?:those|these|them)\b/,
  /\bnot interested\b/,
  /\b(?:never ?mind|forget it)\b/,
  /\bleave (?:it|things|everything|my \w+|the \w+|our \w+)(?: (?:where|as|alone|there|how)\b|$)/,
  /(?<!(?:n't|not) )\bkeep (?:it (?:where|as|there|how)|(?:the|my|our) (?:original|current|existing|old|same|appointment|visit|inspection|time))\b/,
  /\b(?:don't|do not) (?:move|change|book|reschedule|switch)\b/,
];

const MONTH_DAY = new RegExp(`\\b(${MONTHS.join("|")}) (\\d{1,2})(?:st|nd|rd|th)?\\b(?!:)`, "g");
const CLOCK = /(?:\bat )?\b(\d{1,2})(?::(\d{2}))? ?(am|pm)\b|(?:\bat )?\b(\d{1,2}):(\d{2})\b|\bat (\d{1,2})\b|\b(noon)\b/g;

/** Minutes since midnight. With no "am" or "pm", 8 to 11 is morning, 12 is noon, and 1 to 6 is afternoon. */
const minutesOf = (hour: number, minute: number, suffix: string | undefined): number | null => {
  if (minute > 59) return null;
  if (suffix) return hour >= 1 && hour <= 12 ? ((hour % 12) + (suffix === "pm" ? 12 : 0)) * 60 + minute : null;
  if (hour >= 8 && hour <= 18) return hour * 60 + minute;
  return hour >= 1 && hour <= 6 ? (hour + 12) * 60 + minute : null;
};

/** Lowercase words with plain apostrophes, no punctuation, and hours in digits. "One" stays a word unless it's plainly an hour. */
const normalize = (message: string): string =>
  message
    .toLowerCase()
    .replace(/[‘’ʼ]/g, "'")
    .replace(/\b([ap])\.m\b\.?/g, "$1m")
    .replace(/[,.!?\s]+/g, " ")
    .trim()
    .replace(/\bone(?= (?:am|pm|o'clock)\b)|(?<=\bat )one\b/g, "1")
    .replace(new RegExp(`\\b(?:${SPOKEN_NUMBERS.slice(1).join("|")})\\b`, "g"), (word) => String(SPOKEN_NUMBERS.indexOf(word) + 1))
    .replace(/(?:\bat )?\b(\d{1,2}) o'clock\b/g, "at $1")
    .replace(/\bgood (?:morning|afternoon)\b/g, "hello");

export type Reading = {
  /** The message with "#" in place of each day and clock time. */
  text: string;
  dates: { month: number; day: number }[];
  clocks: (number | null)[];
  weekdays: number[];
  daysAhead: number[];
  partsOfDay: ("morning" | "afternoon")[];
  numbers: number[];
  otherWords: string[];
};

export const readTimes = (message: string): Reading => {
  const reading: Reading = { text: "", dates: [], clocks: [], weekdays: [], daysAhead: [], partsOfDay: [], numbers: [], otherWords: [] };
  const withoutTimes = normalize(message)
    .replace(MONTH_DAY, (_match, month: string, day: string) => {
      reading.dates.push({ month: MONTHS.indexOf(month) + 1, day: Number(day) });
      return " # ";
    })
    .replace(CLOCK, (_match, hour?: string, minute?: string, suffix?: string, plainHour?: string, plainMinute?: string, atHour?: string, noon?: string) => {
      reading.clocks.push(noon ? 12 * 60 : minutesOf(Number(hour ?? plainHour ?? atHour), Number(minute ?? plainMinute ?? 0), suffix));
      return " # ";
    })
    .replace(/\b(?:how|what) about\b/g, " ");
  const kept = withoutTimes
    .split(" ")
    .filter(Boolean)
    .map((word) => {
      if (word === "#") return word;
      if (WEEKDAYS.includes(word)) reading.weekdays.push(WEEKDAYS.indexOf(word) + 1);
      else if (word === "today" || word === "tomorrow") reading.daysAhead.push(word === "today" ? 0 : 1);
      else {
        if (word === "morning" || word === "afternoon") reading.partsOfDay.push(word);
        else if (/^\d{1,2}$/.test(word)) reading.numbers.push(Number(word));
        else if (POSITIONS.includes(word)) reading.numbers.push(POSITIONS.indexOf(word) + 1);
        else reading.otherWords.push(word);
        return word;
      }
      return "#";
    });
  reading.text = kept.join(" ");
  // "One" is a number only when nothing else says which: "one", "option one please".
  if (/^(?:(?:yes|yeah|ok|okay|um|uh|option|number|slot) )*one(?: please| thanks)?$/.test(reading.text)) reading.numbers.push(1);
  return reading;
};

export type LocalSlot = { month: number; day: number; hour: number; minute: number; isoWeekday: number; daysAhead: number };

export const localSlot = (startsAt: string, timeZone: string, now: Date): LocalSlot => {
  const slot = localDateTime(new Date(startsAt), timeZone);
  const today = localDateTime(now, timeZone);
  return { ...slot, daysAhead: Math.round((Date.UTC(slot.year, slot.month - 1, slot.day) - Date.UTC(today.year, today.month - 1, today.day)) / 86_400_000) };
};

/** For each kind of thing the message names about a time, whether each one matches the slot. */
export const comparisons = (reading: Reading, slot: LocalSlot): boolean[][] => [
  reading.dates.map((date) => date.month === slot.month && date.day === slot.day),
  reading.weekdays.map((weekday) => weekday === slot.isoWeekday),
  reading.daysAhead.map((days) => days === slot.daysAhead),
  reading.partsOfDay.map((part) => (part === "morning") === slot.hour < 12),
  reading.clocks.map((clock) => clock === slot.hour * 60 + slot.minute),
];

/** Whether the words around the time describe the visit that's booked instead of asking for a time. */
const describesTheVisit = (text: string): boolean => {
  if (/\b(?:move|change|switch|put)\b/.test(text)) return !/\bto (?:this )?#/.test(text);
  if (/\breschedule\b/.test(text)) return !/\b(?:to|for) (?:this )?#/.test(text);
  if (/\b(?:my|our) #/.test(text)) return true;
  return /\b(?:inspection|appointment|visit)\b/.test(text) && !/\b(?:book|schedule|want|need|like|get|do|make|take)\b/.test(text);
};

/** Whether the message asks for exactly this start time, in words this file knows. */
export const asksForTime = (message: string, startsAt: string, currentStartsAt: string, timeZone: string, now: Date): boolean => {
  const reading = readTimes(message);
  if (reading.numbers.length > 0 || reading.otherWords.some((word) => !REQUEST_WORDS.has(word))) return false;
  const slot = localSlot(startsAt, timeZone, now);
  if (comparisons(reading, slot).flat().includes(false)) return false;
  if (describesTheVisit(reading.text)) return false;
  if (reading.clocks.length === 0) return false;
  if (reading.dates.length + reading.daysAhead.length > 0) return true;
  // A weekday alone names one of the next six days. On a Tuesday, "Tuesday" could mean today or next week.
  if (reading.weekdays.length === 0 || slot.daysAhead < 1 || slot.daysAhead > 6) return false;
  const current = localSlot(currentStartsAt, timeZone, now);
  return !(current.isoWeekday === slot.isoWeekday && current.hour === slot.hour && current.minute === slot.minute);
};

/** Whether the message says a clear no, or plainly names another time than this one. The shown times are in the order of their numbers. */
export const refusesPick = (message: string, startsAt: string, shown: readonly { startsAt: string }[], timeZone: string, now: Date): "no" | "another_time" | null => {
  const reading = readTimes(message);
  const slot = localSlot(startsAt, timeZone, now);
  // A number that was on the list means that time. Any other is read as an hour, as in "the 9 one".
  const isNumber = (number: number): boolean => {
    const named = shown[number - 1];
    return named ? Date.parse(named.startsAt) === Date.parse(startsAt) : number % 12 === slot.hour % 12;
  };
  const numbers = reading.numbers.map(isNumber);
  const times = comparisons(reading, slot);
  const words = normalize(message);
  if (CLEAR_NO.some((phrase) => phrase.test(words)) && ![...numbers, ...times.flat()].includes(true)) return "no";

  const known = reading.otherWords.every((word) => REQUEST_WORDS.has(word) || CHOICE_WORDS.has(word));
  if (!known || numbers.length > 1) return null;
  // Two of a kind, such as "Monday to Thursday", can be a range, so they aren't compared.
  const compared = times.filter((matches) => matches.length === 1).flat();
  if (numbers.length === 0) return compared.includes(false) ? "another_time" : null;
  // "The first Thursday one" may not be number 1, so a day or time that fits is enough.
  return numbers[0] || (compared.length > 0 && !compared.includes(false)) ? null : "another_time";
};
