// Picks one of the offered open times from what the policyholder said,
// in code, with no model. A choice can name the position ("the second
// one", "2"), the day ("the Monday one"), the time ("noon", "11"), or both
// ("Friday at 11"). The turn uses it only for a short message that is
// nothing but a choice, so "the first one, but actually can we do
// Saturday" still goes to the model. So does a question about a time, such
// as "is the first one good?".
//
// A plain choice moves the visit at once. Any other that may be one, such
// as "the second" (a position, or a day of the month) or "what about
// Thursday?", isn't plain, and the turn reads the time back before it books.

import { localDateTime } from "../domain/time";
import { resolveTimeOfDay, WEEKDAY_NAMES } from "./dates";
import { withoutPause } from "./plain-intents";
import type { OfferedSlot } from "./prompt";

export type SlotChoice =
  | {
      kind: "one";
      slot: OfferedSlot;
      /** The message is nothing but a clear choice. */
      isPlain: boolean;
      /** It names the time by its place in the list. */
      byPosition: boolean;
      /** The weekday it names with nothing else about the time, 1 for Monday, or null. */
      weekdayAlone: number | null;
    }
  | { kind: "ambiguous"; slots: readonly OfferedSlot[] }
  | { kind: "none" };

const NUMBERS: Record<string, number> = { "1": 1, "2": 2, "3": 3, two: 2, three: 3 };
const POSITIONS: Record<string, number> = { first: 1, "1st": 1, second: 2, "2nd": 2, third: 3, "3rd": 3 };

// "The second one" and "option 2" can only be a place in the list. "The second" can be a day of the month.
const LABELS_AFTER = new Set(["one", "option", "slot", "choice"]);
const LABELS_BEFORE = new Set(["option", "number", "slot"]);

// Words that can surround a choice without changing it.
const FILLER = new Set([
  "the", "a", "one", "ones", "option", "slot", "time", "please", "ok", "okay", "yes", "yeah", "sure", "that", "works",
  "sounds", "good", "great", "fine", "let", "me", "get", "i'll", "ill", "take", "i", "want", "would", "like", "go", "with",
  "do", "can", "we", "book", "it", "is", "for", "on", "at", "lets", "let's", "how", "about", "pick", "choose", "number",
  "in", "thanks", "thank", "you", "best", "perfect", "then", "day", "and", "oh",
  // Speech recognition keeps the hesitations people say around a choice.
  "um", "uh", "er", "erm", "hmm", "so", "alright", "all", "right", "yep", "yup", "guess", "think", "i'd", "id", "prefer",
  "going", "to", "will", "suits", "that's", "thats", "one's",
]);

// Words that can mean they're still deciding, so the time is read back.
const STILL_DECIDING = new Set(["guess", "think", "going", "day", "hmm"]);

// "Will work" is praise for a time. "At work" and "I'll be" aren't.
const WILL_WORK = /\b(?:(?:will|would) (?:work|be)|that'?ll (?:work|be)|it'?ll (?:work|be))(?= (?:good|great|fine|perfect|best|for me|please)\b|$)/g;

const LONGEST_CHOICE_CHARACTERS = 60;

// Hesitations and pleasantries that can come before a question or a request.
const LEAD_IN =
  "^(?:(?:um|uh|er|erm|hmm|oh|ok|okay|so|and|yes|yeah|yep|yup|well|sorry|alright|all right|right|great|good|perfect|fine|sure|thanks|thank you) )*";

// Asks for a time, so it's a choice even with a "?" at the end: "Can we do the second one?".
const REQUEST = new RegExp(
  `${LEAD_IN}(?:(?:can|could|may) (?:we|i|you) (?:please )?(?:do|take|have|get|book|go|pick|choose|make)|how about|what about|let's|lets|let me|i'll|i'd|i want|i would)\\b`,
);

// Starts a question about a time. Speech recognition doesn't always write the "?".
const QUESTION_OPENER = new RegExp(
  `${LEAD_IN}(?:is|isn't|are|was|will(?! take| go| do| be)|would(?! like)|does|do (?:you|we|i|they)|did|has|can|could|may|what|what's|when|when's|which|where|who|why)\\b`,
);

// A choice with a "?" that only asks to be polite: "The first one, okay?".
const POLITE_END = /\b(?:please|okay|ok|thanks|thank you)$/;

// "I guess is Monday good": an "is" ahead of the time asks about it. "Monday is good" doesn't.
const IS_BEFORE_TIME = /\bis (?:.* )?(?:first|second|third|last|[a-z]+day|\d|noon|morning|afternoon)/;

// "I'll think about the first one" chooses nothing yet, and "I work Monday" is a conflict.
const NOT_CHOOSING = /\b(?:think about|to think|i work)\b/;

// A question added to a choice: "What about Monday, is it good?".
const ASKED_AFTER = /\b(?:is|will|does|would) (?:it|that|this)\b/;

/** Whether the message asks about an offered time, or puts off choosing one. */
const asksAboutATime = (text: string, endsWithQuestionMark: boolean): boolean =>
  NOT_CHOOSING.test(text) || ASKED_AFTER.test(text) || IS_BEFORE_TIME.test(text) || (!REQUEST.test(text) && (QUESTION_OPENER.test(text) || (endsWithQuestionMark && !POLITE_END.test(text))));

/**
 * Resolves a choice against the offered slots. `none` means the message
 * isn't only a choice, or names nothing that was offered, and the model
 * should read it.
 */
export const resolveSlotChoice = (message: string, offered: readonly OfferedSlot[], timeZone: string, channel: "sms" | "voice" = "sms"): SlotChoice => {
  if (offered.length === 0 || message.length > LONGEST_CHOICE_CHARACTERS) return { kind: "none" };
  const waited = withoutPause(message);
  const text = waited
    .toLowerCase()
    .replace(/[‘’ʼ]/g, "'")
    .replace(/a\.m\.?/g, "am")
    .replace(/p\.m\.?/g, "pm")
    .replace(/[^a-z0-9:']+/g, " ")
    .replace(/\b(\d{1,2}) (am|pm)\b/g, "$1$2")
    .trim()
    .replace(WILL_WORK, "works");
  if (asksAboutATime(text, message.trimEnd().endsWith("?"))) return { kind: "none" };
  const words = text.replace(REQUEST, "").split(/\s+/).filter(Boolean);
  if (words.length === 0) return { kind: "none" };

  let position: number | null = null;
  let weekday: number | null = null;
  let time: string | null = null;
  let partOfDay: "morning" | "afternoon" | null = null;
  /** A number with nothing to say whether it's a place in the list or an hour. */
  let bareNumber: number | null = null;
  let dayOfMonth: number | null = null;
  /** "The Thursday one" is on the list. "Thursday" can be the day the visit is already on. */
  let dayLabeled = false;
  // "What about Thursday?" may ask. "Hold on, Thursday" may not be decided.
  let isPlain = waited === message && !/\b(?:how|what) about\b/.test(text);
  const localOf = (slot: OfferedSlot) => localDateTime(new Date(slot.startsAt), timeZone);
  const lastWords = new Set(["last", "final"]);
  for (const [index, word] of words.entries()) {
    const isLabeled = LABELS_AFTER.has(words[index + 1] ?? "") || LABELS_BEFORE.has(words[index - 1] ?? "");
    if (lastWords.has(word)) {
      position = offered.length;
      isPlain &&= isLabeled;
      continue;
    }
    const weekdayIndex = WEEKDAY_NAMES.findIndex((name) => name.toLowerCase() === word.replace(/'s$/, ""));
    if (weekdayIndex !== -1) {
      weekday = weekdayIndex + 1;
      dayLabeled = LABELS_AFTER.has(words[index + 1] ?? "");
      continue;
    }
    if (word === "noon" || word === "midday") {
      time = "12:00";
      continue;
    }
    // "At 1" is 1:00pm. "Option 1" is a position. "1" alone is settled below.
    if (word in NUMBERS && words[index - 1] !== "at") {
      if (isLabeled) position = NUMBERS[word] ?? null;
      else bareNumber = NUMBERS[word] ?? null;
      continue;
    }
    if (/^\d{1,2}(:\d{2})?(am|pm)?$/.test(word)) {
      const resolved = resolveTimeOfDay(/am|pm|:/.test(word) ? word : Number(word) >= 8 && Number(word) <= 11 ? `${word}am` : word);
      if (!resolved) return { kind: "none" };
      time = resolved.time;
      continue;
    }
    if (word in POSITIONS) {
      const place = POSITIONS[word] ?? 0;
      // "The 3rd" is a date. "The third" can be either.
      if (/^\d/.test(word) && !isLabeled) dayOfMonth = place;
      else position = place;
      isPlain &&= isLabeled;
      continue;
    }
    if (word === "morning" || word === "afternoon") {
      partOfDay = word;
      continue;
    }
    if (STILL_DECIDING.has(word)) isPlain = false;
    if (FILLER.has(word)) continue;
    // Any other word means the message says more than a choice.
    return { kind: "none" };
  }
  if (bareNumber !== null) {
    // A number can be a place in the list or an hour. A text answers a
    // numbered list, so it's the place. On a call, it's the hour when an
    // offered time has it. Either way the time is read back when both fit.
    const asHour = resolveTimeOfDay(String(bareNumber))?.time ?? null;
    const fitsHour = offered.some((slot) => localOf(slot).hour % 12 === bareNumber);
    const alone = weekday === null && position === null && time === null && partOfDay === null && dayOfMonth === null;
    if (fitsHour && (channel === "voice" || !alone)) time ??= asHour;
    else position ??= bareNumber;
    if (channel === "voice" || fitsHour || !alone) isPlain = false;
  }
  if (position === null && weekday === null && time === null && partOfDay === null && dayOfMonth === null) return { kind: "none" };

  const candidates = offered.filter((slot, index) => {
    const local = localOf(slot);
    const slotTime = `${String(local.hour).padStart(2, "0")}:${String(local.minute).padStart(2, "0")}`;
    if (position !== null && index !== position - 1) return false;
    if (dayOfMonth !== null && local.day !== dayOfMonth) return false;
    if (weekday !== null && local.isoWeekday !== weekday) return false;
    if (time !== null && slotTime !== time) return false;
    if (partOfDay === "morning" && local.hour >= 12) return false;
    if (partOfDay === "afternoon" && local.hour < 12) return false;
    return true;
  });
  const [only] = candidates;
  if (candidates.length === 1 && only) {
    return { kind: "one", slot: only, isPlain, byPosition: position !== null, weekdayAlone: time === null && partOfDay === null && position === null && !dayLabeled ? weekday : null };
  }
  if (candidates.length > 1) return { kind: "ambiguous", slots: candidates };
  return { kind: "none" };
};
