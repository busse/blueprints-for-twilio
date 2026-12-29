// The rest of a reminder call, once the customer has confirmed who they
// are: confirm the visit, or offer open times and rebook one.
//
// The model's only job is to read what the customer meant, from a closed
// list (confirm, move, cancel, done, unclear). Code does the rest. It reads a
// choice among offered times ("the second one", "Wednesday", "1pm") with no
// model, the way the working demo does, and the tools are bound to the
// visit the database tied to this call before any model runs, so nothing
// the customer or the model says can point them at another visit. The
// database checks every rebooking against the open times again.
//
// A time is booked only when the customer plainly chose it ("the second
// one", "Tuesday at 9") or said yes after the call read that time back. An
// answer that might be a choice ("the first", "2", "the earlier one") is
// read back first, since "the first" can also be a day of the month. A visit
// is confirmed the same way: an answer that isn't plainly a yes gets a
// question, even when the model reads it as one.
//
// It also has to be a time the customer had heard when they chose it, since
// people talk over a list. A number counts only in the list it was heard
// in: after a time is taken, "the second one" is another time on the new
// list. When it isn't certain which time they mean, the call reads one back
// or offers the list again.
//
// The blueprint ships a rule-based model and no model key. A real model
// goes behind the same IntentModel type.

import { spokenNumber } from "./call-back";
import { hasHeard, lettersOf, lettersUpTo, type HeardLine } from "./heard";
import { formatWhen, localDateTime, WEEKDAY_NAMES } from "./local-time";

export type Intent = "confirm" | "move" | "cancel" | "done" | "unclear";

/** Reads what the customer meant. It sees the message and nothing else, and it can only answer an intent. */
export type IntentModel = (message: string) => Promise<Intent>;

/** The visit the database tied to this call (reminder_visit). */
export type Visit = { appointmentId: string; service: string; engineerName: string; startsAt: string; timeZone: string };

/** The tools a turn may use, already bound to the call's visit. */
export type VisitTools = {
  confirm: () => Promise<void>;
  openTimes: () => Promise<string[]>;
  /** "taken" when the database no longer offers that time. */
  rebook: (startsAt: string) => Promise<"rebooked" | "taken">;
};

/** The call's visit, the times on offer, and the number the call may ask the customer to call. */
export type ConversationState = {
  visit: Visit;
  offered: readonly string[];
  callBackNumber: string;
  /** The time the last reply asked the customer to agree to. A plain yes books it. */
  asked?: string | null;
  /** The time that was waiting for a yes when the customer asked for a moment. It's read out again before a yes counts. */
  paused?: string | null;
  /** Whether the last reply asked if the visit stays as it is. A plain yes confirms it. */
  isChecking?: boolean;
  /** How many answers in a row weren't understood. */
  misses?: number;
  /** The times on offer that the customer has heard, each with its number in this list. */
  heardTimes?: readonly string[];
  /** The last list before this one that the customer heard any of. Their number may be from it. */
  earlier?: { times: readonly string[]; heardTimes: readonly string[] } | null;
  /** How many answers in a row came before the time they're about was heard. */
  cutShort?: number;
};

/** How the call ends after this reply, or null when it goes on. */
export type Ending = "confirmed" | "rebooked" | "no_open_times" | "cancel_requested" | "person_requested" | "not_understood" | "caller_done";

export type TurnResult = { reply: string; state: ConversationState; ends: Ending | null };

/** The visit question asked again after the customer cut it off. */
export const visitQuestionAgain = (visit: Visit): string =>
  `I'm calling to remind you about your ${visit.service} on ${formatWhen(visit.startsAt, visit.timeZone)} with ${visit.engineerName}. Does that time still work for you?`;

/** The only line that names the visit before the customer answers it. */
export const visitQuestion = (visit: Visit): string => `Thank you. ${visitQuestionAgain(visit)}`;

export const NO_VISIT = "Thank you. I don't see an upcoming visit to remind you about anymore. Goodbye.";

/** Speech recognition can write "can't" as "cant". */
const MISSING_APOSTROPHE = /\b(ca|wo|do|does|did|is|are|was|would|could|should|have|has)nt\b/g;

const plain = (text: string): string => text.toLowerCase().replace(/[‘’ʼ]/g, "'").replace(MISSING_APOSTROPHE, "$1n't").replace(/\bthats\b/g, "that's");

const has = (text: string, pattern: RegExp): boolean => pattern.test(plain(text));

/** "I don't want to cancel", and canceling something other than the visit, such as other plans. */
const NOT_A_CANCELLATION = /\b(?:(?:don't|do not|didn't|not|never|no need to)(?: \w+){0,3} cancel\w*|cancel\w* (?:my|our|some)(?: other)? plans)\b/g;

/** "Good morning" says nothing about the visit. */
const GREETING = /\bgood (?:morning|afternoon|evening|day)\b/g;

/** "That's not a good time", "I don't think that works". "Why not" isn't one. */
const NOT_GOOD = /(?<!\bwhy )\b(?:not|never|hardly|\w+n't)(?: \w+){0,3} (?:good|great|fine|perfect|ideal|convenient|works?|best)\b/;

/**
 * A deterministic stand-in for a model. Canceling and moving win over a yes,
 * so "yes, please cancel it" never confirms. "I don't want to cancel" isn't a
 * cancellation, but a message that mentions one never confirms either, since
 * "why don't you cancel it" looks the same. The call asks instead. A question confirms only when it
 * says yes or confirm.
 */
export const ruleBasedIntentModel: IntentModel = async (original) => {
  const message = plain(original).replace(NOT_A_CANCELLATION, " ");
  const mentionsCanceling = message !== plain(original);
  const praise = message.replace(GREETING, " ");
  if (has(message, /\b(cancel\w*|call it off)\b/)) return "cancel";
  if (has(message, /\b(?:don't|do not|no need to|never) (?:move|change|reschedule)\b/)) return "unclear";
  if (has(message, /\b(move|change|postpone|push (?:it|that) back|too (?:early|late)|busy|reschedul\w*|another|different|other (day|time)|can't|cannot|won't|doesn't work|does not work|no longer|not good)\b/)) return "move";
  if (has(praise, NOT_GOOD)) return "move";
  if (has(message, /\b(that's all|that is all|bye|goodbye|nothing else|no thanks)\b/)) return "done";
  if (has(message, /^\s*no\b/) && !mentionsCanceling) return "move";
  if (message.trimEnd().endsWith("?") && !has(message, /\b(yes|yeah|yep|confirm)\b/)) return "unclear";
  if (mentionsCanceling || has(message, /\b(forget it|drop it|what|when|which|who|but|unless|except|if)\b/)) return "unclear";
  if (has(praise, /\b(yes|yeah|yep|works|fine|good|great|perfect|confirm|see you)\b/)) return "confirm";
  return "unclear";
};

const POSITIONS: Record<string, number> = { "1": 1, "1st": 1, first: 1, "2": 2, "2nd": 2, two: 2, second: 2, "3": 3, "3rd": 3, three: 3, third: 3 };
const HOURS = ["one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve"];

const LEAD_IN = "^(?:(?:um|uh|oh|ok|okay|so|and|yes|yeah|well|alright|right|great|good|perfect|fine|sure|sorry|thanks|thank you) )*";
/** Asks for a time, so it's a choice even with a "?" at the end: "Can we do the first one?". */
const REQUEST = new RegExp(`${LEAD_IN}(?:(?:can|could|may) (?:we|i|you) (?:please )?(?:do|take|have|get|book|go|pick|choose|make)|how about|what about|(?:let's|lets)(?: do)?|i'll take)\\b`);
/** Starts a question about a time. Speech recognition doesn't always write the "?". */
const QUESTION_OPENER = new RegExp(`${LEAD_IN}(?:is|are|was|will(?! take| go| do| be)|would(?! like)|does|do (?:you|we|i|they)|did|has|can|could|may|what|what's|when|which|where|who|why)\\b`);
/** A choice with a "?" that only asks to be polite: "The first one, please?". */
const POLITE_END = /\b(?:please|okay|ok|thanks|thank you)$/;

/** "So is Monday good": an "is" ahead of the time asks about it. "Monday is good" doesn't. */
const IS_BEFORE_TIME = /\bis (?:.* )?(?:first|second|third|last|[a-z]+day|\d|noon|morning|afternoon)/;

/** A question added to a choice: "What about Monday, is it good?". */
const ASKED_AFTER = /\b(?:is|will|does|would) (?:it|that|this)\b/;

/** Whether the message asks about an offered time instead of choosing one. */
const asksAboutATime = (text: string, message: string): boolean =>
  ASKED_AFTER.test(text) || IS_BEFORE_TIME.test(text) || (!REQUEST.test(text) && (QUESTION_OPENER.test(text) || (message.trimEnd().endsWith("?") && !POLITE_END.test(text))));

/** Words around a choice that choose nothing themselves, so "um" alone never books a time. */
const CHOICE_FILLER = /^(the|a|one|please|ok|okay|yes|yeah|sure|that|works|i'll|i'd|like|take|let's|lets|go|with|on|at|in|i|um|uh|time|option|number|is|fine|good|great|for|me|thanks|thank|you)$/;

/** Words that turn a named time down, or ask for something else. The model reads these messages. */
const NOT_A_CHOICE = /\b(?:no|not|none|neither|never|cannot|without|except|but|cancel\w*|move|change|reschedul\w*|another|different|or|bad|wrong|busy|booked|\w+n't)\b/;

/** "One second, please" asks for a moment. "The second one" doesn't. */
const PAUSE = /\b(?:(?:one|two|a|a few|just|another) (?:seconds?|secs?|moments?|minutes?)|hold on|hang on)\b(?! (?:one|option|time)\b)/g;

/** The words of an answer, with every way to say an hour written as "1pm", "1:30pm", or "1oclock". */
const answerWords = (message: string): string[] =>
  plain(message)
    .replace(/\b([ap])\.? ?m\b\.?/g, "$1m")
    .replace(new RegExp(`\\b(${HOURS.join("|")})(?= (?:am|pm|o'clock)\\b)|(?<=\\bat )(${HOURS.join("|")})\\b`, "g"), (word) => String(HOURS.indexOf(word) + 1))
    .replace(/(\d) ?o'clock\b/g, "$1oclock")
    .replace(/(\d)\s*(am|pm)\b/g, "$1$2")
    .replace(/[^a-z0-9': ]+/g, " ")
    .split(/\s+/)
    .filter(Boolean);

/** The offered times an answer fits. A choice fits one. */
type Reading = { matching: readonly string[]; isPlain: boolean };

/**
 * Finds the offered time an answer names, in code: by position, weekday,
 * date, or hour. A plain choice holds nothing but the choice. Any other
 * may be one, so the call reads the time back before it books. Null when
 * the answer names no offered time, asks about one, or turns one down.
 */
const readChoice = (message: string, offered: readonly string[], timeZone: string): Reading | null => {
  const words = answerWords(message);
  if (offered.length === 0 || words.length === 0 || words.length > 12) return null;
  const text = words.join(" ");
  if (asksAboutATime(text, message) || NOT_A_CHOICE.test(text)) return null;
  const answer = text.replace(REQUEST, "").trim();
  const chosen = answer.replace(PAUSE, " ").split(" ").filter(Boolean);
  // "What about Tuesday?" may be a question or a choice.
  let isPlain = chosen.join(" ") === answer && !/\b(?:how|what) about\b/.test(text);
  let names = false;
  const matching = offered.filter((startsAt, index) => {
    const local = localDateTime(new Date(startsAt), timeZone);
    return chosen.every((word, wordIndex) => {
      const [before, after] = [chosen[wordIndex - 1], chosen[wordIndex + 1]];
      const named = (matches: boolean, sure = true): boolean => {
        names = true;
        isPlain &&= sure;
        return matches;
      };
      const isLabeled = before === "option" || before === "number" || after === "one" || after === "option" || after === "time";
      if (word === "last") return named(index === offered.length - 1, isLabeled && after !== "time");
      if (word === "middle") return named(offered.length === 3 && index === 1, false);
      if (word === "one" && (before === "option" || before === "number" || chosen.length === 1)) return named(index === 0, chosen.length > 1);
      // "At 1" is a time of day. "1" alone may be the first time offered, or 1pm.
      if (word in POSITIONS && !(before === "at" && /^\d$/.test(word))) {
        const isDay = /^\d(?:st|nd|rd)$/.test(word) && local.day === parseInt(word, 10);
        return named(POSITIONS[word] === index + 1 || isDay, isLabeled);
      }
      const weekday = WEEKDAY_NAMES.findIndex((name) => name.toLowerCase() === word.replace(/'s$/, ""));
      if (weekday !== -1) return named(local.isoWeekday === weekday + 1);
      const clock = /^(\d{1,2})(?::(\d{2}))?(am|pm|oclock)?$/.exec(word);
      if (clock) {
        const [, hour, minute, half] = clock;
        const isHalf = half === undefined || half === "oclock" || (half === "pm") === local.hour >= 12;
        return named(local.hour % 12 === Number(hour) % 12 && (minute === undefined || Number(minute) === local.minute) && isHalf);
      }
      const day = /^(\d{1,2})th$/.exec(word);
      if (day) return named(local.day === Number(day[1]), false);
      if (word === "morning" || word === "afternoon") return named((word === "morning") === local.hour < 12);
      if (word === "earlier" || word === "earliest") return named(index === 0, false);
      if (word === "later" || word === "latest") return named(index === offered.length - 1, false);
      // "Tuesday, thank you" is a choice. "Tuesday good for you" may be a question.
      if (!CHOICE_FILLER.test(word) || (word === "you" && before !== "thank")) isPlain = false;
      return true;
    });
  });
  return names && matching.length > 0 ? { matching, isPlain } : null;
};

/** The offered time an answer plainly chooses, which the call books at once if the customer heard it. */
export const resolveChoice = (message: string, offered: readonly string[], timeZone: string): string | "ambiguous" | null => {
  const reading = readChoice(message, offered, timeZone);
  if (reading === null) return null;
  return reading.matching.length > 1 ? "ambiguous" : reading.isPlain ? (reading.matching[0] ?? null) : null;
};

/** The offered time an answer may mean, which the call reads back before it books. */
export const possibleChoice = (message: string, offered: readonly string[], timeZone: string): string | null => {
  const reading = readChoice(message, offered, timeZone);
  return reading === null || reading.matching.length > 1 || reading.isPlain ? null : (reading.matching[0] ?? null);
};

const YES_WORDS = new Set(["yes", "yeah", "yep", "yup", "sure", "ok", "okay", "correct", "right", "works", "good", "great", "fine", "perfect", "take", "book", "yessir", "absolutely", "definitely", "certainly", "alright"]);
const YES_FILLER = new Set(["that", "that's", "it", "it's", "is", "one", "the", "a", "time", "please", "i", "i'll", "i'd", "like", "would", "for", "me", "do", "sounds", "thanks", "thank", "you", "oh", "um", "uh", "and", "so", "well", "very", "to", "much"]);
/** Phrases that mean yes, as answers to "Should I book it?". */
const YES_PHRASES = /\b(?:go ahead|do it|of course|all right|that'll work|that will work)\b/g;

/** "Okay, is that right" asks, though speech recognition may leave out the "?". */
const ASKS_BACK = /\b(?:is (?:that|it|this)|do (?:i|you)|would (?:i|you|that|it))\b|^is\b/;

/** A yes and nothing else. "Yes?" and "Yes, but" aren't. */
export const isPlainYes = (message: string): boolean => {
  const words = answerWords(answerWords(message).join(" ").replace(YES_PHRASES, "yes"));
  return words.length <= 10 && !ASKS_BACK.test(words.join(" ")) && !message.trimEnd().endsWith("?") && words.some((word) => YES_WORDS.has(word)) && words.every((word) => YES_WORDS.has(word) || YES_FILLER.has(word));
};

const POINTS = /^(?:that|this)$|\b(?:that|this) (?:one|time|option)\b|\b(?:take|do|book) (?:that|this|it)\b/;
/** "That one", said as the time is read out. It names no time, so it needs the place where the line stopped. */
const pointsAtATime = (message: string): boolean => {
  const words = answerWords(message);
  const text = words.join(" ");
  const isOnlyThat = words.every((word) => word === "this" || CHOICE_FILLER.test(word) || YES_WORDS.has(word) || YES_FILLER.has(word));
  return POINTS.test(text) && isOnlyThat && !asksAboutATime(text, message);
};

const PLAIN_NO = /^(?:um |uh |oh )?(?:(?:no|nope|nah)(?: (?:thanks|thank you|sorry|it isn't|it's not|it doesn't|that's wrong|that's not right))?|it doesn't|that doesn't|that's wrong|wrong)$/;

/** Ways to say the visit stays, besides a plain yes. "No problem" and "No, that's fine" are two of them. */
const KEEPS_TIME = /^(?:(?:yes|yeah|yep|sure|ok|okay|um|uh|oh) )*(?:i'll be there|i will be there|keep it|it does|that does|no problem|(?:no )?(?:that's|that is|it's) (?:fine|good|great|perfect|okay|ok)|no that works|see you then)(?: (?:thanks|thank you|bye|goodbye))*$/;
/** "Okay" and "yeah, go ahead" can mean "I'm listening". */
const ONLY_LISTENING = /^(?:(?:um|uh|oh|ok|okay|right|good|great) ?)+$|\bgo ahead\b/;
export const plainlyConfirms = (message: string): boolean => {
  const text = answerWords(message).join(" ");
  return !message.trimEnd().endsWith("?") && (KEEPS_TIME.test(text) || (isPlainYes(message) && !ONLY_LISTENING.test(text)));
};

/** "No, the second one": a no to the last line, then a choice. */
const NO_THEN = /^\s*(?:no|nope|nah|wait)\b[\s,.]*(?:(?:no|wait|sorry|actually|i said|i meant)\b[\s,.]*)*(?=\S)/i;
/** Any refusal of a time read back: "I can't", "Don't book it", "Okay, no". */
const REFUSES = /\b(?:no|nope|not|never|cannot|wrong|\w+n't)\b/;
const KEEPS_VISIT = /\b(?:never ?mind|keep (?:it|my|the|what)|leave it|forget it)\b/;
const NONE_OF_THEM = /\b(?:none (?:of|work)|neither|(?:don't|do not|can't|cannot|won't) (?:\w+ )?(?:(?:any|either) of|those|them|these))\b/;
const WANTS_PERSON = /\b(?:speak|talk|connect me|transfer me|put me through) (?:to|with) (?:a |an |the )?(?:person|human|someone|somebody|agent|operator|representative|manager|real)\b|\b(?:real person|representative|operator)\b/;
const WANTS_REPEAT = /\b(?:repeat|say (?:that|it|them|those) again|one more time|come again|pardon)\b/;

/** How many answers in a row the call can't read before it stops asking. */
const MAX_MISSES = 3;

/** How many times in a row a line is said again, or a time read back, because the customer answered before they heard it. */
export const MAX_CUT_SHORT = 2;

const ordinals = ["first", "second", "third"];

/** Asked in every line that a plain yes answers with a booking. */
const BOOK_IT = "Should I book it?";

/** One time as the list says it. "The first option" can't be taken for a day of the month, the way "the first" can. */
const optionIn = ({ timeZone }: Visit, times: readonly string[], index: number): string => {
  const when = formatWhen(times[index] ?? "", timeZone);
  return times.length === 1 ? `one open time: ${when}` : `The ${ordinals[index]} option is ${when}`;
};

/** The open times as a list to hear. */
const offer = (visit: Visit, times: readonly string[]): string => {
  if (times.length === 1) return `${visit.engineerName} has ${optionIn(visit, times, 0)}. ${BOOK_IT}`;
  const options = times.map((_, index) => `${optionIn(visit, times, index)}.`).join(" ");
  return `${visit.engineerName} has ${times.length === 2 ? "two" : "three"} open times. ${options} Which one works for you?`;
};

/** Waits for a choice among these times. With one time, a plain yes books it. A new list has been heard by nobody yet, and the last one heard is kept. */
const offering = (state: ConversationState, times: readonly string[]): ConversationState => {
  const waiting = { ...state, offered: times, asked: times.length === 1 ? (times[0] ?? null) : null, paused: null, isChecking: false };
  if (times.join() === state.offered.join()) return waiting;
  const heardTimes = state.heardTimes ?? [];
  return { ...waiting, heardTimes: [], earlier: heardTimes.length > 0 ? { times: state.offered, heardTimes } : (state.earlier ?? null) };
};

/** Adds the times heard in the last line, when it was the list. */
const noteHeard = (state: ConversationState, heard: HeardLine): ConversationState => ({
  ...state,
  heardTimes: state.offered.filter((time, index) => state.heardTimes?.includes(time) || hasHeard(heard, optionIn(state.visit, state.offered, index))),
});

/** Reads a time back. Only a plain yes books it. */
const readBack = (startsAt: string, state: ConversationState): TurnResult => ({
  reply: `That's ${formatWhen(startsAt, state.visit.timeZone)}. ${BOOK_IT}`,
  state: { ...state, asked: startsAt, paused: null, misses: 0 },
  ends: null,
});

/** Where the visit stands and what to call for help, for a call that ends with the visit unchanged. */
const staysAsBooked = ({ visit, callBackNumber }: ConversationState, purpose: string): string =>
  `${purpose}, please call us at ${spokenNumber(callBackNumber)}. Until then, your ${visit.service} stays on ${formatWhen(visit.startsAt, visit.timeZone)}. Goodbye.`;

const offerOpenTimes = async (state: ConversationState, tools: VisitTools, apology = ""): Promise<TurnResult> => {
  const times = (await tools.openTimes()).slice(0, 3);
  if (times.length === 0) {
    return { reply: `${apology}I don't see another open time in the next two weeks. ${staysAsBooked(state, "To find one")}`, state, ends: "no_open_times" };
  }
  return { reply: `${apology}${offer(state.visit, times)}`, state: offering(state, times), ends: null };
};

const book = async (startsAt: string, state: ConversationState, tools: VisitTools): Promise<TurnResult> => {
  const { visit } = state;
  if ((await tools.rebook(startsAt)) === "taken") return offerOpenTimes(state, tools, "Sorry, that time was just taken. ");
  return {
    reply: `Done. Your ${visit.service} is now on ${formatWhen(startsAt, visit.timeZone)} with ${visit.engineerName}. Thank you, goodbye.`,
    state: { ...state, visit: { ...visit, startsAt }, offered: [], asked: null },
    ends: "rebooked",
  };
};

/** Ends a call that can't tell what the customer wants. The visit stays as booked. */
export const giveUp = (state: ConversationState): TurnResult => ({ reply: `Sorry, I'm having trouble understanding. ${staysAsBooked(state, "To change your visit")}`, state, ends: "not_understood" });

/** Asks again after an answer the call couldn't read, and gives up after MAX_MISSES of them. */
const askAgain = (state: ConversationState, question: string): TurnResult => {
  const misses = (state.misses ?? 0) + 1;
  if (misses >= MAX_MISSES) return giveUp(state);
  const wayOut = misses > 1 && state.offered.length > 0 ? "To leave your visit as it is, say keep it. " : "";
  return { reply: `Sorry, I didn't catch that. ${wayOut}${question}`, state: { ...state, misses, isChecking: false }, ends: null };
};

/** Answers a customer who spoke before they heard the time, and gives up when it keeps happening. */
const heardTooLittle = (turn: TurnResult): TurnResult => {
  const cutShort = turn.state.cutShort ?? 0;
  return cutShort >= MAX_CUT_SHORT ? giveUp(turn.state) : { ...turn, state: { ...turn.state, cutShort: cutShort + 1 } };
};

/** The time an answer means, and whether it's certain: the customer had heard it, under the number they used. */
type Meant = { startsAt: string; isPlain: boolean; isHeard: boolean };

/**
 * Reads a choice against what the customer heard. A time heard in the list
 * on offer is certain. If they've heard none of that list, their number is
 * from the last one they did hear. "gone" is a time from that list that isn't
 * open anymore.
 */
const meantTime = (message: string, state: ConversationState, heard: HeardLine): Meant | "ambiguous" | "gone" | null => {
  const { visit, offered, heardTimes = [], earlier } = state;
  const now = readChoice(message, offered, visit.timeZone);
  const isPlain = now?.isPlain ?? false;
  const heardNow = now?.matching.filter((time) => heardTimes.includes(time)) ?? [];
  if (now && heardNow.length === 1) return { startsAt: heardNow[0] ?? "", isPlain: isPlain && now.matching.length === 1, isHeard: true };
  const inEarlier = earlier ? readChoice(message, earlier.times, visit.timeZone) : null;
  const before = inEarlier?.matching.length === 1 && earlier?.heardTimes.includes(inEarlier.matching[0] ?? "") ? inEarlier.matching[0] : undefined;
  const only = now?.matching.length === 1 ? now.matching[0] : undefined;
  if (before !== undefined && before === only) return { startsAt: before, isPlain, isHeard: true };
  if (before !== undefined && (heardTimes.length === 0 || now === null)) {
    if (!offered.includes(before)) return "gone";
    // The call has just read this time back, and they chose it again.
    const isAgreed = before === state.asked && hasHeard(heard, formatWhen(before, visit.timeZone));
    return { startsAt: before, isPlain: inEarlier?.isPlain ?? false, isHeard: isAgreed };
  }
  if (now === null) return null;
  if (only === undefined) return "ambiguous";
  return { startsAt: only, isPlain, isHeard: only === state.asked && hasHeard(heard, formatWhen(only, visit.timeZone)) };
};

/** What the list says before it names the next day. Anything heard past that may be about the next time. */
const NEXT_OPTION = lettersOf("The second option is");

/** The time being read out when an interrupt stopped the list, and whether "that one" can only mean it. */
const timeAtTheCut = ({ visit, offered }: ConversationState, heard: HeardLine): Meant | null => {
  if (!heard.isReported || offered.length < 2) return null;
  const dayOf = (option: number): string => optionIn(visit, offered, option).replace(/,.*/, "");
  const index = offered.filter((_, option) => hasHeard(heard, dayOf(option))).length - 1;
  const startsAt = offered[index];
  if (startsAt === undefined) return null;
  const option = optionIn(visit, offered, index);
  const end = lettersUpTo(heard.line, option) ?? 0;
  return { startsAt, isPlain: heard.letters - end <= NEXT_OPTION.length, isHeard: hasHeard(heard, option) };
};

/** An answer after open times were offered, read in code. Null leaves it to the model. */
const answerToOffer = async (message: string, state: ConversationState, tools: VisitTools, heard: HeardLine): Promise<TurnResult | null> => {
  const { visit, offered, asked } = state;
  if (offered.length === 0) return null;
  const understood = { ...state, misses: 0 };
  const hasHeardAll = state.heardTimes?.length === offered.length;
  const isYes = isPlainYes(message);
  const points = pointsAtATime(message);
  if (asked && (isYes || points)) {
    return hasHeard(heard, formatWhen(asked, visit.timeZone)) ? book(asked, understood, tools) : heardTooLittle({ reply: heard.line, state: understood, ends: null });
  }
  if ((isYes || points) && !state.paused) {
    const cut = timeAtTheCut(state, heard);
    if (cut && !cut.isHeard) return heardTooLittle(readBack(cut.startsAt, understood));
    if (cut) return points && cut.isPlain ? book(cut.startsAt, understood, tools) : readBack(cut.startsAt, understood);
    if (!hasHeardAll) return heardTooLittle({ reply: offer(visit, offered), state: offering(understood, offered), ends: null });
  }
  const corrected = message.replace(NO_THEN, "");
  const meant = meantTime(message, state, heard);
  if (meant === "ambiguous") {
    const names = offered.length === 2 ? "the first one or the second one" : "the first one, the second one, or the third one";
    return askAgain(offering(state, offered), hasHeardAll ? `Which one did you mean? Please say ${names}.` : offer(visit, offered));
  }
  const correction = meant === null && corrected !== message ? meantTime(corrected, state, heard) : null;
  if (meant === "gone" || correction === "gone") return heardTooLittle({ reply: `Sorry, that time isn't open anymore. ${offer(visit, offered)}`, state: offering(understood, offered), ends: null });
  if (meant !== null) {
    const { startsAt, isPlain, isHeard } = meant;
    if (!isHeard) return heardTooLittle(readBack(startsAt, understood));
    // "Tuesday is fine" may mean the Tuesday the visit is already on.
    const isVisitDay = localDateTime(new Date(startsAt), visit.timeZone).isoWeekday === localDateTime(new Date(visit.startsAt), visit.timeZone).isoWeekday;
    const namesDay = WEEKDAY_NAMES.some((name) => answerWords(message).join(" ").includes(name.toLowerCase()));
    return !isPlain || (isVisitDay && namesDay && startsAt !== asked) ? readBack(startsAt, understood) : book(startsAt, understood, tools);
  }
  // "No, the second one" about the second one means another list, so they hear the times again.
  if (correction !== null && correction !== "ambiguous" && correction.startsAt !== asked) return correction.isHeard ? readBack(correction.startsAt, understood) : heardTooLittle(readBack(correction.startsAt, understood));
  if (state.paused && isPlainYes(message)) return readBack(state.paused, understood);
  const text = answerWords(message).join(" ");
  if (/\bcancel/.test(text)) return null;
  if (KEEPS_VISIT.test(text)) return { reply: "Thank you. Your visit stays as it is. Goodbye.", state, ends: "caller_done" };
  // "Hold on, no" is a no.
  const isNo = PLAIN_NO.test(text.replace(PAUSE, " ").trim()) || (Boolean(asked) && REFUSES.test(text));
  if (isNo && asked && offered.length > 1) return { reply: `All right. ${offer(visit, offered)}`, state: offering(understood, offered), ends: null };
  if (isNo || NONE_OF_THEM.test(text)) return { reply: `All right. ${staysAsBooked(state, "To find another time")}`, state, ends: "caller_done" };
  return null;
};

/** One turn after the visit question. `heard` is how much of the last reply the customer had heard when they answered. */
export const rescheduleTurn = async (message: string, before: ConversationState, tools: VisitTools, model: IntentModel, heard: HeardLine): Promise<TurnResult> => {
  const turn = await takeTurn(message, noteHeard(before, heard), tools, model, heard);
  // An answer to something they heard starts the count again.
  const cutShort = turn.state.cutShort ?? 0;
  return { ...turn, state: { ...turn.state, cutShort: cutShort > (before.cutShort ?? 0) ? cutShort : 0 } };
};

const takeTurn = async (message: string, state: ConversationState, tools: VisitTools, model: IntentModel, heard: HeardLine): Promise<TurnResult> => {
  const { visit, offered } = state;
  const answered = await answerToOffer(message, state, tools, heard);
  if (answered) return answered;
  const text = answerWords(message).join(" ");
  const confirmVisit = async (): Promise<TurnResult> => {
    await tools.confirm();
    return { reply: `Thank you. Your ${visit.service} on ${formatWhen(visit.startsAt, visit.timeZone)} is confirmed. Goodbye.`, state, ends: "confirmed" };
  };
  const checkVisit = (): TurnResult => {
    const again = askAgain(state, `Should I keep your visit on ${formatWhen(visit.startsAt, visit.timeZone)} as it is?`);
    return again.ends ? again : { ...again, reply: again.reply.replace("Sorry, I didn't catch that.", "Just to check."), state: { ...again.state, isChecking: true, paused: null } };
  };
  if (offered.length === 0) {
    if (state.paused && isPlainYes(message)) return checkVisit();
    if (plainlyConfirms(message) || (state.isChecking && isPlainYes(message))) return confirmVisit();
    if (PLAIN_NO.test(text)) return offerOpenTimes({ ...state, misses: 0 }, tools);
  }
  const intent = await model(message);
  if (intent === "cancel") return { reply: `I can't cancel a visit on this call. ${staysAsBooked(state, "To cancel it")}`, state, ends: "cancel_requested" };
  if (WANTS_PERSON.test(text)) return { reply: `I can't connect you to a person on this call. ${staysAsBooked(state, "To talk to one")}`, state, ends: "person_requested" };
  if (text.replace(PAUSE, "") !== text && (intent !== "move" || offered.length > 0)) return { reply: "Of course. Take your time.", state: { ...state, asked: null, paused: offered.length === 0 ? visit.startsAt : (state.asked ?? state.paused ?? null), isChecking: false }, ends: null };
  if (intent === "move" && offered.length === 0) return offerOpenTimes({ ...state, misses: 0 }, tools);
  // The model heard a yes, and the words hold more than one. The call checks.
  if (intent === "confirm" && offered.length === 0) return checkVisit();
  if (intent === "done") return { reply: "Thank you. Your visit stays as it is. Goodbye.", state, ends: "caller_done" };
  const question = offered.length > 0 ? offer(visit, offered) : `I can confirm your visit on ${formatWhen(visit.startsAt, visit.timeZone)} or move it to another open time. Which would you like?`;
  if (WANTS_REPEAT.test(text)) return { reply: question, state: offering(state, offered), ends: null };
  return askAgain(offering(state, offered), question);
};
