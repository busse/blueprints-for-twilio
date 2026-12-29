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
import { YES_OR_NO } from "./heard";
import { TAKE_YOUR_TIME } from "./identity-check";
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
export type Ending = "confirmed" | "rebooked" | "no_open_times" | "cancel_requested" | "person_requested" | "not_understood" | "no_answer" | "caller_done";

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
  if (has(message, /\b(move|change|postpone|push (?:it|that) back|too (?:early|late|soon)|busy|rearrang\w*|something else|reschedul\w*|another|different|other (day|time)|can't|cannot|won't|doesn't work|does not work|no longer|not? good)\b/)) return "move";
  if (has(praise, NOT_GOOD)) return "move";
  if (has(message, /\b(that's all|that is all|bye|goodbye|nothing else|no thanks)\b/)) return "done";
  if (has(message, /^\s*no\b/) && !mentionsCanceling) return "move";
  if (message.trimEnd().endsWith("?") && !has(message, /\b(yes|yeah|yep|confirm)\b/)) return "unclear";
  if (mentionsCanceling || has(message, /\b(forget it|drop it|what|when|which|who|but|unless|except|if)\b/)) return "unclear";
  if (has(praise, /\b(yes|yessir|yeah|yep|yup|sure|absolutely|works|fine|good|great|perfect|confirm|see you|go ahead)\b/)) return "confirm";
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
const NOT_A_CHOICE = /\b(?:no|not|none|neither|never|cannot|without|except|skip|but|cancel\w*|move|change|reschedul\w*|another|different|or|bad|wrong|busy|booked|\w+n't)\b/;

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
      if (word === "middle" && after !== "of") return named(offered.length === 3 && index === 1, false);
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

/** Sounds before an answer, and thanks around it. They answer nothing themselves. */
const HESITATION = "(?:um|uh|oh|well|so|hmm)";
const POLITE = "(?:please|thanks(?: a lot)?|thank you(?: (?:very|so) much)?|sir|ma'am|bye|goodbye)";
const FINE = "(?:fine|good|great|perfect|right|correct)";
const YES = `(?:yes|yeah|yep|yup|yessir|sure(?: thing)?|ok|okay|alright|all right|absolutely|definitely|certainly|of course|uh huh|m+ hm+|mhm+|go ahead|please do|${FINE})`;
const THAT = "(?:(?:that|this)(?: (?:one|time|option|day))?|it)";
/** Whole phrases that say yes to a time. Each is matched from its first word to its last. */
const YES_PHRASE = [
  `${THAT}(?: still)? (?:works|does|sounds ${FINE}|is ${FINE})`,
  `(?:that's|it's) (?:${FINE}|the one)`,
  `(?:that'll|it'll|that will|it will) (?:work|do|be ${FINE})`,
  `sounds ${FINE}`,
  "works",
  `(?:let's|lets|i'll|we'll|i'd like to|you can)(?: (?:do|take|book)) ${THAT}`,
  `(?:book|take|do) ${THAT}`,
  `i'd like ${THAT}`,
  "(?:yes|yeah|yep|yup) (?:that's|it's) (?:ok|okay)",
].join("|");
const SAYS_YES = `(?:${YES}|(?:${YES_PHRASE})(?: (?:fine|great|well|perfectly))?(?: for me)?)`;
/** "Yeah right" can mean no. */
const DOUBTFUL = /^(?:yeah|sure) right$/;
const PLAIN_YES = new RegExp(`^(?:(?:${HESITATION}|${POLITE}) )*${SAYS_YES}(?: (?:and )?(?:${SAYS_YES}|${POLITE}))*$`);

/**
 * A yes and nothing else. The whole answer has to be made of phrases that say
 * yes, so a word outside them means the call asks. A list of small words to
 * ignore isn't enough: "okay so" and "that's okay, thanks" aren't a yes.
 */
export const isPlainYes = (message: string): boolean => {
  const text = answerWords(message).join(" ");
  return !message.trimEnd().endsWith("?") && !DOUBTFUL.test(text) && PLAIN_YES.test(text);
};

/** "That one", with nothing around it but a yes: "Yes, I'll take that one, please". */
const POINTS = new RegExp(`^(?:(?:${HESITATION}|${POLITE}|${YES}) )*(?:(?:i'll|let's|lets|i'd like to|can i) )?(?:(?:take|do|book|have|i'd like) )?(?:(?:that|this)(?: (?:one|time|option))?|(?<=(?:take|do|book|have) )it)(?: (?:works|is ${FINE})(?: for me)?)?(?: (?:${POLITE}|${YES}))*$`);
/** "That one", said as the time is read out. It names no time, so it needs the place where the line stopped. */
const pointsAtATime = (message: string): boolean => {
  const text = answerWords(message).join(" ");
  return POINTS.test(text) && !asksAboutATime(text, message);
};

/** "Yes, Thursday", about a Thursday that was read back. It names a day or an hour, and no number on the list. */
const agreesByName = (message: string, asked: string, timeZone: string): boolean => {
  const text = answerWords(message).join(" ");
  const reading = readChoice(message, [asked], timeZone);
  return /^(?:um |uh |oh )?(?:yes|yeah|yep|yup|sure|correct|right)\b/.test(text) && !/\b(?:one|two|three|first|second|third|last|[123]|option|number)\b/.test(text) && reading !== null && reading.isPlain;
};

const PLAIN_NO = /^(?:um |uh |oh )?(?:(?:no|nope|nah)(?: (?:thanks|thank you|sorry|it isn't|it's not|it doesn't|that's wrong|that's not right))?|it doesn't|that doesn't|that's wrong|wrong)$/;

/** Ways to say the visit stays, besides a plain yes. "No problem" and "No, that's fine" are two of them. */
const KEEPS_TIME = /^(?:(?:yes|yeah|yep|sure|ok|okay|um|uh|oh) )*(?:i'll be there|i will be there|keep it|it does|that does|no problem|(?:no )?(?:that's|that is|it's) (?:fine|good|great|perfect)|no that works|see you then)(?: (?:thanks|thank you|bye|goodbye))*$/;
/** Sounds people make to show they're listening to a list. */
export const isListeningNoise = (message: string): boolean => /^(?:(?:um|hmm|uh huh|oh|ok|okay|m+ hm+|mhm+) ?)+$/.test(answerWords(message).join(" "));

/** "Okay" and "uh huh" can mean "I'm listening". */
const ONLY_LISTENING = /^(?:(?:um|uh huh|uh|oh|ok|okay|right|good|great|m+ hm+|mhm+) ?)+$/;
export const plainlyConfirms = (message: string): boolean => {
  const text = answerWords(message).join(" ");
  return !message.trimEnd().endsWith("?") && (KEEPS_TIME.test(text) || (isPlainYes(message) && !ONLY_LISTENING.test(text)));
};

/** "Yes, we'll be home" opens with a yes. */
const OPENING_YES = /^(?:(?:um|uh|oh|well|hi|hello|hey|good morning|good afternoon) )*(?:yes|yessir|yep|yup|yeah|sure|absolutely)\b/;
const NO_OR_CONTRAST = /\b(?:no|nope|nah|not|never|cannot|but|however|except|wait|actually|unless|if)\b|n't\b/;
/** A change, a delay, or a reason they may not be there. */
const WANTS_CHANGE =
  /\b(?:mov(?:e|ed|ing)|chang(?:e|ed|ing)|cancel\w*|call it off|reschedul\w*|switch\w*|postpone\w*|rearrang\w*|something else|too soon|delay\w*|later|earlier|sooner|another|different|instead|push\w*|put (?:it |that )?off|hold|declin\w*|refus\w*|skip|forget|drop|busy|away|out of town|at work|working|unavailable|on vacation|conflict|problem|sick|hospital|wrong|hate|sold|fixed|already|stop|maybe|perhaps|probably|i guess|whatever|let me|forward|call you|(?:have|need|got) to (?:go|see|work|leave|think|check|ask)|(?:i'm|i'll be|we're|we'll be) (?:\w+ )?(?:out|gone))\b/;
const ASKS_SOMETHING =
  /\b(?:what|what's|when|when's|where|where's|who|who's|why|how|how's|which)\b|(?:^|\b(?:and|so|also) )(?:can|could|would|will|do|does|did|is|are|am|should|may) (?:you|i|we|he|she|they|it|that|this|there|the|my|our|someone|anyone)\b/;
/** "Confirm", "please confirm it", "Can you confirm my visit?". Not "confirm it with my wife first". */
const CONFIRM_REQUEST = new RegExp(
  `^(?:(?:${HESITATION}|${POLITE}|${YES}) )*(?:(?:can|could|would) you |(?:can|could) i |i'd like to |i would like to |i want to |let's )?(?:(?:please|just) )*confirm(?: (?:it|that|this|(?:my|our|the|that) (?:time|(?:appointment|visit)(?: time)?)))?(?: (?:${POLITE}))*$`,
);
/** Ways to agree to a visit that's booked, besides a yes. */
const AGREES = new RegExp(`^(?:(?:${HESITATION}|${POLITE}|${YES}) )*(?:sounds ${FINE} to (?:me|us)|(?:that|it) (?:should|would|will) (?:be ${FINE}|work)|all good|works for us|see you (?:then|there)|we'll be (?:there|home|here)|i'll be home)(?: (?:for (?:me|us)|${POLITE}|${YES}|see you then))*$`);
/** Words for a day or an hour, and those the call can't compare with the visit. */
const NAMES_TIME = /\d|\b(?:\w+day|morning|afternoon|noon|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|second|third)\b|\b(?:after|before|by|until|till|at|around|about|from|past) one\b(?! (?:of|more)\b)/;
const UNREAD_TIME =
  /\b(?:mon|tues?|wed|thurs?|fri|sat|sun|weekends?|weeks?|months?|next|tonight|today|tomorrow|evenings?|nights?|midnight|january|february|march|april|june|july|august|september|october|november|december|\w+(?:teenth|tieth)|fourth|fifth|sixth|seventh|eighth|ninth|tenth|eleventh|twelfth|twenty)\b/;

/** "Yes, this is Becky", said again. It answers the question before. */
const SAYS_WHO = /\b(?:this is|speaking|my name)\b|^(?:yes|yeah|yep) (?:i'm|i am|it's) (?!(?:home|ready|sure|good|fine|free|available|in|ok|okay|great|perfect|happy)\b)\w+$/;

/** Whether an answer names a day or a time that isn't surely the visit's. "See you tomorrow" fits a visit tomorrow. */
const namesOtherTime = (text: string, { startsAt, timeZone }: Visit): boolean => {
  const dayOf = (instant: number): string => formatWhen(new Date(instant).toISOString(), timeZone).replace(/ at .*/, "");
  const day = dayOf(Date.parse(startsAt));
  const now = Date.now();
  const nearby = day === dayOf(now) ? "today" : day === dayOf(now + 24 * 60 * 60_000) ? "tomorrow" : null;
  const rest = nearby ? text.replace(new RegExp(`\\b${nearby}\\b`, "g"), " ").replace(/ +/g, " ").trim() : text;
  return UNREAD_TIME.test(rest) || (NAMES_TIME.test(rest.replace(/\b(?:today|holiday|birthday|everyday)\b/g, " ")) && readChoice(rest, [startsAt], timeZone) === null);
};

/**
 * Whether an answer agrees to the visit as it's booked. This is wider than a
 * yes to "Should I book it?", because the visit is already booked, so a
 * mistake costs less. A sentence in it opens with a clear yes, as "Yes,
 * we'll be home" does, and none of it has a question, no, contrast, change, or other day or time.
 */
export const agreesToVisit = (message: string, visit: Visit): boolean => {
  const text = answerWords(message).join(" ");
  if (CONFIRM_REQUEST.test(text)) return true;
  // "He was here last year, lovely man. Yes, that's perfect": the yes can open a later sentence.
  const opensWithYes = message.split(/[.;!\n]+/).some((sentence) => OPENING_YES.test(answerWords(sentence).join(" ")));
  if (message.includes("?") || DOUBTFUL.test(text) || !(opensWithYes || AGREES.test(text)) || ONLY_LISTENING.test(text)) return false;
  if (NO_OR_CONTRAST.test(text) || WANTS_CHANGE.test(text) || SAYS_WHO.test(text) || /\bconfirm/.test(text) || namesOtherTime(text, visit)) return false;
  const sentences = message.split(/[.,;:!\n]+/).map((sentence) => answerWords(sentence).join(" ")).filter(Boolean);
  return sentences.every((sentence) => !ASKS_SOMETHING.test(sentence.replace(OPENING_YES, "").trim()));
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

/** How many times in a row a line is said again, or a time read back, because the customer answered before they heard it. Then the call asks for a yes or no. */
export const MAX_CUT_SHORT = 2;
/** How many early answers in a row end the call. The last ones answered a plain yes or no question. */
export const MAX_TOO_EARLY = 5;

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
  reply: bookQuestion(startsAt, state.visit),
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

/** Ends a call where nobody has spoken for a while. The visit stays as booked. */
export const nobodySpoke = (state: ConversationState): TurnResult => ({ reply: `I can't hear you, so I'll let you go. ${staysAsBooked(state, "To change your visit")}`, state, ends: "no_answer" });

/** Waits for the answer again after a pause, once the question has been said again. */
export const resumed = (state: ConversationState): ConversationState => (state.paused ? { ...state, asked: state.offered.length > 0 ? state.paused : (state.asked ?? null), paused: null } : state);

/** Asks again after an answer the call couldn't read, and gives up after MAX_MISSES of them. */
const askAgain = (state: ConversationState, question: string): TurnResult => {
  const misses = (state.misses ?? 0) + 1;
  if (misses >= MAX_MISSES) return giveUp(state);
  const wayOut = state.asked || state.isChecking ? `${YES_OR_NO} ` : misses > 1 && state.offered.length > 0 ? "To leave your visit as it is, say keep it. " : "";
  return { reply: `Sorry, I didn't catch that. ${wayOut}${question}`, state: { ...state, misses, isChecking: false }, ends: null };
};

const bookQuestion = (startsAt: string, { timeZone }: Visit): string => `That's ${formatWhen(startsAt, timeZone)}. ${BOOK_IT}`;

/** A short question about the visit as it stands, for a customer whose yes came too early. */
export const keepVisitYesOrNo = (state: ConversationState): TurnResult => ({
  reply: `${YES_OR_NO} Should I keep your visit on ${formatWhen(state.visit.startsAt, state.visit.timeZone)} as it is?`,
  state: { ...state, offered: [], asked: null, paused: null, isChecking: true, heardTimes: [], earlier: null },
  ends: null,
});

/** Answers a customer who spoke before they heard the time. After a few times it asks for a yes or no, and it gives up only when that doesn't help. */
const heardTooLittle = (turn: TurnResult): TurnResult => {
  const cutShort = turn.state.cutShort ?? 0;
  const { asked, visit } = turn.state;
  if (cutShort >= MAX_TOO_EARLY) return giveUp(turn.state);
  const next = cutShort < MAX_CUT_SHORT ? turn : asked ? { ...turn, reply: `${YES_OR_NO} ${bookQuestion(asked, visit)}` } : keepVisitYesOrNo(turn.state);
  return { ...next, state: { ...next.state, cutShort: cutShort + 1 } };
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
  const isYes = isPlainYes(message) || (Boolean(asked) && agreesByName(message, asked ?? "", visit.timeZone));
  const points = pointsAtATime(message);
  if (asked && (isYes || points)) {
    if (hasHeard(heard, formatWhen(asked, visit.timeZone))) return book(asked, understood, tools);
    // With no report that they cut the line off, the voice may only be a fast one.
    return heardTooLittle({ reply: heard.isReported ? heard.line : `${YES_OR_NO} ${bookQuestion(asked, visit)}`, state: understood, ends: null });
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
    // "Yes, Friday" to a Thursday says two things.
    const isMixed = Boolean(asked) && startsAt !== asked && /^(?:yes|yeah|yep|yup)\b/.test(answerWords(message).join(" "));
    return !isPlain || isMixed || (isVisitDay && namesDay && startsAt !== asked) ? readBack(startsAt, understood) : book(startsAt, understood, tools);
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
    const again = askAgain({ ...state, isChecking: true }, `Should I keep your visit on ${formatWhen(visit.startsAt, visit.timeZone)} as it is?`);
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
  if (text.replace(PAUSE, "") !== text && (intent !== "move" || offered.length > 0)) return { reply: TAKE_YOUR_TIME, state: { ...state, asked: null, paused: offered.length === 0 ? visit.startsAt : (state.asked ?? state.paused ?? null), isChecking: false }, ends: null };
  // "No." and then "That doesn't work": the rest of the last answer, said over the start of the list.
  if (intent === "move" && !state.heardTimes?.length && offered.length > 0) return heardTooLittle({ reply: offer(visit, offered), state: offering(state, offered), ends: null });
  if (intent === "move" && state.asked && offered.length > 1) return { reply: `All right. ${offer(visit, offered)}`, state: offering({ ...state, misses: 0 }, offered), ends: null };
  if (intent === "move" && offered.length === 0) return offerOpenTimes({ ...state, misses: 0 }, tools);
  // The model heard a yes. Code confirms only when the words agree, and asks when they hold more.
  if (intent === "confirm" && offered.length === 0 && !state.paused && agreesToVisit(message, visit)) return confirmVisit();
  if (intent === "confirm" && offered.length === 0) return checkVisit();
  if (intent === "done") return { reply: "Thank you. Your visit stays as it is. Goodbye.", state, ends: "caller_done" };
  // A time read back is asked about again, so a yes to it still books it.
  if (state.asked && offered.length > 1) {
    const line = bookQuestion(state.asked, visit);
    return WANTS_REPEAT.test(text) ? { reply: line, state, ends: null } : askAgain(state, line);
  }
  // An unclear answer gets a yes or no question.
  if (offered.length === 0 && !WANTS_REPEAT.test(text)) return checkVisit();
  const question = offered.length > 0 ? offer(visit, offered) : `I can confirm your visit on ${formatWhen(visit.startsAt, visit.timeZone)} or move it to another open time. Which would you like?`;
  if (WANTS_REPEAT.test(text)) return { reply: question, state: offering(state, offered), ends: null };
  return askAgain(offering(state, offered), question);
};
