// Picks one of the offered open times from what the policyholder said,
// in code, with no model. A choice can name the position ("the second
// one", "2"), the day ("the Monday one"), the time ("noon", "11"), or both
// ("Friday at 11"). The turn uses it only for a short message that is
// nothing but a choice, so "the first one, but actually can we do
// Saturday" still goes to the model. So does a question about a time, such
// as "is the first one good?", because a choice moves the visit at once.

import { localDateTime } from "../domain/time";
import { resolveTimeOfDay, WEEKDAY_NAMES } from "./dates";
import type { OfferedSlot } from "./prompt";

export type SlotChoice =
  | { kind: "one"; slot: OfferedSlot }
  | { kind: "ambiguous"; slots: readonly OfferedSlot[] }
  | { kind: "none" };

const POSITION_WORDS: Record<string, number> = {
  "1": 1, one: 1, first: 1, "1st": 1,
  "2": 2, two: 2, second: 2, "2nd": 2,
  "3": 3, three: 3, third: 3, "3rd": 3,
};

// Words that can surround a choice without changing it.
const FILLER = new Set([
  "the", "a", "one", "ones", "option", "slot", "time", "please", "ok", "okay", "yes", "yeah", "sure", "that", "works",
  "sounds", "good", "great", "fine", "let", "me", "get", "i'll", "ill", "take", "i", "want", "would", "like", "go", "with",
  "do", "can", "we", "book", "it", "is", "for", "on", "at", "lets", "let's", "how", "about", "pick", "choose", "number",
  "in", "thanks", "thank", "you", "best", "perfect", "then", "day", "and", "oh",
  // Speech recognition keeps the hesitations people say around a choice.
  "um", "uh", "er", "erm", "hmm", "so", "alright", "all", "right", "yep", "yup", "guess", "think", "i'd", "id", "prefer",
  "going", "to", "be", "will", "work", "that'll", "thatll", "suits", "that's", "thats", "one's",
]);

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
export const resolveSlotChoice = (message: string, offered: readonly OfferedSlot[], timeZone: string): SlotChoice => {
  if (offered.length === 0 || message.length > LONGEST_CHOICE_CHARACTERS) return { kind: "none" };
  const text = message
    .toLowerCase()
    .replace(/[‘’ʼ]/g, "'")
    .replace(/a\.m\.?/g, "am")
    .replace(/p\.m\.?/g, "pm")
    .replace(/[^a-z0-9:']+/g, " ")
    .replace(/\b(\d{1,2}) (am|pm)\b/g, "$1$2")
    .trim();
  if (asksAboutATime(text, message.trimEnd().endsWith("?"))) return { kind: "none" };
  const words = text.replace(REQUEST, "").split(/\s+/).filter(Boolean);
  if (words.length === 0) return { kind: "none" };

  let position: number | null = null;
  let weekday: number | null = null;
  let time: string | null = null;
  let partOfDay: "morning" | "afternoon" | null = null;
  const lastWords = new Set(["last", "final"]);
  for (const [index, word] of words.entries()) {
    if (lastWords.has(word)) {
      position = offered.length;
      continue;
    }
    const weekdayIndex = WEEKDAY_NAMES.findIndex((name) => name.toLowerCase() === word.replace(/'s$/, ""));
    if (weekdayIndex !== -1) {
      weekday = weekdayIndex + 1;
      continue;
    }
    if (word === "noon" || word === "midday") {
      time = "12:00";
      continue;
    }
    if (/^\d{1,2}(:\d{2})?(am|pm)?$/.test(word)) {
      // A bare 1, 2, or 3 is a position, unless a day was named with it or
      // it follows "at": "at 1" is 1:00pm.
      if (/^[123]$/.test(word) && words[index - 1] !== "at" && weekday === null && position === null && time === null) {
        position = POSITION_WORDS[word] ?? null;
        continue;
      }
      const resolved = resolveTimeOfDay(/am|pm|:/.test(word) ? word : Number(word) >= 8 && Number(word) <= 11 ? `${word}am` : word);
      if (!resolved) return { kind: "none" };
      time = resolved.time;
      continue;
    }
    if (word in POSITION_WORDS && !/^\d$/.test(word) && word !== "one") {
      position = POSITION_WORDS[word] ?? null;
      continue;
    }
    if (word === "morning" || word === "afternoon") {
      partOfDay = word;
      continue;
    }
    if (FILLER.has(word)) continue;
    // Any other word means the message says more than a choice.
    return { kind: "none" };
  }
  if (position === null && weekday === null && time === null && partOfDay === null) return { kind: "none" };

  const candidates = offered.filter((slot, index) => {
    const local = localDateTime(new Date(slot.startsAt), timeZone);
    const slotTime = `${String(local.hour).padStart(2, "0")}:${String(local.minute).padStart(2, "0")}`;
    if (position !== null && index !== position - 1) return false;
    if (weekday !== null && local.isoWeekday !== weekday) return false;
    if (time !== null && slotTime !== time) return false;
    if (partOfDay === "morning" && local.hour >= 12) return false;
    if (partOfDay === "afternoon" && local.hour < 12) return false;
    return true;
  });
  if (candidates.length === 1 && candidates[0]) return { kind: "one", slot: candidates[0] };
  if (candidates.length > 1) return { kind: "ambiguous", slots: candidates };
  return { kind: "none" };
};
