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
// 3. The rest is one of a few plain ways to ask, such as "can you move it to"
//    or "how about". "Do I need to be there Tuesday at 9am?" and "move my
//    visit on Tuesday at 9am" aren't, and neither is a sentence nobody listed.
// 4. A weekday and a clock time aren't also the current visit's. "Tuesday at
//    9am" may then mean the visit that's booked.
//
// refusesPick: is there a reason not to book this shown time?
//
// - "no": the whole message says no.
// - "unsure": it says no and something else, or it plainly names another
//   number, day, or time.
//
// When code isn't sure, the person gets the open times and picks. An extra
// message costs little, and a wrong booking doesn't. So make a rule here
// stricter before you add an exception to it.

import { localDateTime } from "../domain/time";

const WEEKDAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const SPOKEN_NUMBERS = ["one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve"];
const POSITIONS = ["first", "second", "third"];
/** The last time on the list, whatever its number. */
const LAST = -1;

/** Words that change nothing about a request. */
const FILLER = /\b(?:hi|hello|hey|please|thanks|thank you|ok|okay|yes|yeah|sure|great|perfect|good|um|uh|actually|instead)\b/g;

const VISIT = "(?:my|our|the) (?:inspection|appointment|visit)";

/** The plain ways to ask for a time. "#" stands for the day and the clock time. */
const REQUESTS = [
  /^(?:on |for )?#(?: works(?: for (?:me|us))?)?$/,
  /^(?:how|what) about #$/,
  /^(?:can|could) (?:i|we) (?:get|have) #$/,
  /^(?:i'd like|i would like|we'd like|we would like|i want|we want|i'll take|we'll take|let's do|lets do|let's make it|lets make it|make it) (?:on |for )?#$/,
  new RegExp(
    "^(?:(?:can|could) (?:i|we|you) |(?:i'd|i would|we'd|we would) like to |(?:i|we) want to |let's |lets )?" +
      `(?:(?:do|take|make it) #|(?:move|change|switch|reschedule)(?: (?:it|this|${VISIT}))? to #|reschedule (?:it|${VISIT}) for #|(?:book|schedule)(?: (?:it|this|me|us|${VISIT}))? (?:on |for )?#)$`,
  ),
];

/** Words that can surround a choice from a list. When the message has only these, a number, day, or time in it is taken as the choice. */
const CHOICE_WORDS = new Set([
  "hi", "hello", "hey", "please", "thanks", "thank", "ok", "okay", "yes", "yeah", "sure", "great", "perfect", "good", "um", "uh", "so", "oh",
  "can", "could", "would", "will", "you", "we", "i", "i'd", "i'll", "me", "let's", "lets", "like", "want", "need", "do", "take", "make", "get", "go", "pick", "choose",
  "move", "reschedule", "change", "switch", "book", "schedule", "put", "it", "my", "our", "the", "this", "that", "that's", "a", "inspection", "appointment", "visit",
  "to", "on", "at", "for", "in", "with", "is", "be", "work", "works", "fine", "sounds", "then", "actually", "instead", "one", "option", "number", "slot", "time",
]);

/** Phrases that turn down every time, or ask to leave the visit alone. */
const NO_PHRASE = new RegExp(
  [
    "\\b(?:no|nope|nah) (?:thanks|thank you)\\b",
    "\\b(?:none|neither) of (?:those|these|them|the times)\\b",
    "\\b(?:never ?mind|forget it|not interested)\\b",
    "\\b(?:that|those|these|they) (?:doesn't|don't|won't|do not|does not|will not) work\\b",
    "\\b(?:can't|cannot|can not) (?:do|make) any of (?:those|these|them)\\b",
    `\\bleave (?:it|things|everything|${VISIT})(?: alone| there| (?:where|as|how) (?:it|they) (?:is|are|was)\\b|(?= |$))`,
    `(?<!(?:n't|not) )\\bkeep (?:it (?:there|(?:where|as|how) it (?:is|was))|(?:the|my|our) (?:original|current|existing)(?: (?:time|inspection|appointment|visit|one))?|${VISIT}|(?:the|my|our)(?: same)? time)\\b`,
    `\\b(?:don't|do not) (?:move|change|book|reschedule|switch) (?:it|anything|${VISIT})\\b`,
  ].join("|"),
  "g",
);

/** What can stand around a no without adding to it. */
const AROUND_A_NO = new Set(["no", "nope", "nah", "none", "neither", "sorry", "please", "thanks", "thank", "you", "ok", "okay", "um", "uh", "oh", "actually", "i", "for", "me", "us", "one", "work", "works", "and", "then"]);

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
    });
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
        else if (word === "last") reading.numbers.push(LAST);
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

/** Whether the words around the day and the time are one of the plain ways to ask. */
const isPlainRequest = (text: string): boolean => {
  const bare = text
    .replace(FILLER, " ")
    .replace(/(?:\b(?:in|on) (?:the )?)?\b(?:morning|afternoon)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/(?:this )?#(?: (?:(?:on|at|for) )?(?:this )?#)*/g, "#");
  return REQUESTS.some((request) => request.test(bare));
};

/** Whether the message asks for exactly this start time, in one of the plain ways. */
export const asksForTime = (message: string, startsAt: string, currentStartsAt: string, timeZone: string, now: Date): boolean => {
  const reading = readTimes(message);
  if (!isPlainRequest(reading.text)) return false;
  const slot = localSlot(startsAt, timeZone, now);
  if (comparisons(reading, slot).flat().includes(false)) return false;
  if (reading.clocks.length === 0) return false;
  if (reading.dates.length + reading.daysAhead.length > 0) return true;
  // A weekday alone names one of the next six days. On a Tuesday, "Tuesday" could mean today or next week.
  if (reading.weekdays.length === 0 || slot.daysAhead < 1 || slot.daysAhead > 6) return false;
  const current = localSlot(currentStartsAt, timeZone, now);
  return !(current.isoWeekday === slot.isoWeekday && current.hour === slot.hour && current.minute === slot.minute);
};

/** Why the message is no reason to book this shown time, or null. The shown times are in the order of their numbers. */
export const refusesPick = (message: string, startsAt: string, shown: readonly { startsAt: string }[], timeZone: string, now: Date): "no" | "unsure" | null => {
  const words = normalize(message);
  const aroundNo = words.replace(NO_PHRASE, " ").split(" ").filter(Boolean);
  const saysNo = words.search(NO_PHRASE) !== -1;
  if ((saysNo || aroundNo.some((word) => ["no", "nope", "nah", "none", "neither"].includes(word))) && aroundNo.every((word) => AROUND_A_NO.has(word))) return "no";
  if (saysNo) return "unsure";

  const reading = readTimes(message);
  if (reading.numbers.length > 1 || reading.otherWords.some((word) => !CHOICE_WORDS.has(word))) return null;
  const slot = localSlot(startsAt, timeZone, now);
  // A number that was on the list means that time. Any other is read as an hour, as in "the 9 one".
  const isNumber = (number: number): boolean => {
    const named = number === LAST ? shown.at(-1) : shown[number - 1];
    return named ? Date.parse(named.startsAt) === Date.parse(startsAt) : number % 12 === slot.hour % 12;
  };
  // Two of a kind, such as "Monday to Thursday", can be a range, so they aren't compared.
  const compared = comparisons(reading, slot).filter((matches) => matches.length === 1).flat();
  if (reading.numbers.length === 0) return compared.includes(false) ? "unsure" : null;
  // "The first Thursday one" may not be number 1, so a day or time that fits is enough.
  return reading.numbers.every(isNumber) || (compared.length > 0 && !compared.includes(false)) ? null : "unsure";
};
