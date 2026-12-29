// Plain intents the turn resolves in code, with no model call, the way
// it already resolves a greeting and a choice of an offered time.
//
// 1. A plain yes to "does that time still work?". After the assistant has
//    stated the inspection's current time and asked whether it still works,
//    a reply that is only an affirmation confirms the inspection. The
//    question is recognized from the assistant's own last reply
//    (asksWhetherTimeStillWorks), and the answer from a fixed list of whole
//    phrases (saysTimeWorks). Anything else goes to the model.
// 2. A request to move to a named day. "Can I move it to Tuesday?" names a
//    day and asks to move, so the turn lists open times from that day
//    itself (readMoveToDay). The day is read by resolveDay in dates.ts, the
//    same rules file_proposal uses. Anything it can't read, or a message
//    with any other word in it, goes to the model.
// 3. A move to a weekend the firm doesn't allow. The same reader finds the
//    day. With a morning or an afternoon, the turn files the proposal
//    itself. Without one, the turn asks which, with a fixed question
//    (MESSAGES.weekendPartOfDay), and reads the answer to it
//    (readWeekendQuestion and readPartOfDayAnswer).
// 4. A request for open times with no day ("Can you move my inspection?
//    What open times do you have?"). The turn lists them itself, with the
//    call the model makes (readOpenTimesRequest).
// 5. Nothing more ("No, I'm good", "That's all, thanks"). After an action,
//    or a reply that asks "anything else?" (invitesNothingElse), the turn
//    sends the fixed closing reply, and a call ends (isNothingElse).
// 6. A question about the inspection's own time ("Does my inspection time
//    still work?", "When is my inspection?"). The turn states the time and
//    offers to confirm it, and writes nothing (asksAboutOwnTime). A wider
//    reader (onlyAsks) stops a model that calls confirm_appointment for a
//    message that only asks.
//
// Both decisions are deterministic and err toward the model: a message they
// don't account for word by word is an ordinary turn. The turn calls them
// only after the inbound checks have cleared the message and the topic
// classifier has answered (src/agent/turn.ts).

import { isoWeekdayOf, type LocalDate } from "../domain/time";
import { wordsOf } from "./closed-vocabulary";
import { resolveDay, WEEKDAY_NAMES } from "./dates";

// ------------------------------------------------------------ a request to wait

/** "One second", "hold on". "The second one" and "one second option" aren't. */
const PAUSE =
  /\b(?:(?:one|1|a|just a|another) (?:second|sec|moment|minute)|(?:two|three|2|3|a few|a couple of|a couple) (?:seconds|secs|moments|minutes)|hold on|hang on)\b(?! (?:one|option|time|slot|choice)\b)/gi;

const AROUND_A_PAUSE = new Set(["please", "ok", "okay", "um", "uh", "oh", "sorry", "just", "wait", "give", "me", "need", "i", "yes", "yeah", "for", "thanks", "let", "check", "look", "see", "think", "my", "calendar"]);

/** The message with any request to wait taken out. The same text when there's none. */
export const withoutPause = (message: string): string => (message.search(PAUSE) === -1 ? message : message.replace(PAUSE, " "));

/** Whether the message only asks for a moment: "One second, please", "Hold on, let me check". */
export const asksToWait = (message: string): boolean =>
  withoutPause(message) !== message && wordsOf(withoutPause(message)).every((word) => AROUND_A_PAUSE.has(word));

// ------------------------------------------------------------ a plain yes or no

// Each question has its own list of whole phrases. A message is a yes or a no
// only when these phrases, and nothing else, make up all of it, so any word
// nobody listed means it isn't one. "That's still work time for me" isn't.
const WORKS = "(?:works|will work|is fine|is good|is great|is perfect)(?: for (?:me|us))?";
const YES_PHRASES = [
  "yes", "yeah", "yea", "yep", "yup", "ya", "y", "ok", "okay", "k", "sure", "sure thing", "absolutely", "definitely", "of course", "correct", "exactly", "right",
  "that's right", "that's correct", "perfect", "great", "fine", "alright", "all right", "sounds (?:good|great|perfect|fine)(?: to me)?", "uh huh", "mm hmm", "mhm", "please do",
  "go ahead", "go for it", "do it", "let's do it", "works for me", "works for us", "(?:that'd|that would|that will) be (?:fine|good|great|perfect)", `(?:that|it|that time) ${WORKS}`,
];
/** To "Should I book it?". "It still works" could mean the time that's booked now, so it isn't here. */
const BOOK_IT_PHRASES = [
  ...YES_PHRASES, "do that", "do that one", "let's do that", "let's do that one", "book it", "book that", "book that one", "i'll take it", "i'll take that one", "that one", "that's the one",
];
/** To "Does that time still work for you?" and "Would you like me to confirm it?". */
const TIME_WORKS_PHRASES = [
  ...YES_PHRASES, "works", `(?:(?:that|it|that time) )?still ${WORKS}`, "(?:that|it|that time) is still (?:fine|good)", "it does", "all good", "(?:i'll|we'll|i will|we will) be there", "see you then",
];
const NO_PHRASES = [
  "no", "nope", "nah", "not that one", "not that day", "not that time", "don't", "please don't", "don't book it", "that's wrong", "never mind", "nevermind",
  "i can't", "i can't do that", "i can't make it", "i can't make that", "that doesn't work", "that doesn't work for me", "that won't work", "that won't work for me", "it doesn't work", "it doesn't work for me",
];
const POLITE = "(?:please|sorry|thanks|thank you|ma'am|sir)";
const OPENERS = "(?:(?:um|uh|oh|well|hi|hello|hey|good (?:morning|afternoon)) )*";
const wholePhrases = (phrases: readonly string[]): RegExp => {
  // The longest first, so "that works for me" isn't read as "that works" and two words left over.
  const phrase = `(?:${[...phrases].sort((left, right) => right.length - left.length).join("|")})`;
  return new RegExp(`^${OPENERS}${phrase}(?: ${POLITE}| (?:and )?${phrase})*$`);
};
const BOOK_IT = wholePhrases(BOOK_IT_PHRASES);
/** "Confirm", "please confirm it", "I'd like to confirm my inspection". */
const CONFIRM_REQUEST =
  "(?:(?:actually|then) )?(?:(?:(?:can|could|would) you|(?:can|could) i|i'd like to|i would like to|i want to|i just want to|we'd like to|let's|i) )?(?:(?:please|just) )*confirm(?: (?:it|that|this|mine|(?:my|our|the|that) (?:time|(?:inspection|appointment|visit)(?: time)?)))?(?: for (?:me|us))?";
const TIME_WORKS = wholePhrases([...TIME_WORKS_PHRASES, CONFIRM_REQUEST]);
const NO = wholePhrases(NO_PHRASES);

/** The words of an answer, with short forms written out and a thumbs up as a yes. */
const answerWords = (message: string): string =>
  wordsOf(message.replace(/\u{1F44D}\p{Emoji_Modifier}?/gu, " yes "))
    .join(" ")
    .replace(/\blets\b/g, "let's")
    .replace(/\b(that|it)(?:'s|s)(?= (?:still )?(?:fine|good|great|perfect)\b)/g, "$1 is")
    .replace(/\b(that|it)'?ll\b/g, "$1 will");

/** "Yeah right" can mean no. */
const DOUBTFUL = /^(?:yeah|yea|sure) right$/;

const isAll = (phrases: RegExp, message: string): boolean => {
  const words = answerWords(message);
  return !message.includes("?") && !DOUBTFUL.test(words) && phrases.test(words);
};

/** Whether the whole message is a yes to "Should I book it?". */
export const saysBookIt = (message: string): boolean => isAll(BOOK_IT, message);

/** Whether the whole message is a yes to "Does that time still work for you?" or "Would you like me to confirm it?". */
export const saysTimeWorks = (message: string): boolean => isAll(TIME_WORKS, message);

/** Whether the whole message asks to confirm the visit, with nothing else but a plain yes around it. "Don't confirm it" doesn't. */
export const asksToConfirm = (message: string): boolean => {
  const words = answerWords(message);
  return /\bconfirm\b/.test(words) && TIME_WORKS.test(words);
};

const OPENING_YES = new RegExp(`^${OPENERS}(?:yes|yessir|yep|yup|yeah|yea|sure|absolutely)\\b`);
const NO_OR_CONTRAST = /\b(?:no|nope|nah|not|never|cannot|cant|dont|wont|but|however|except|wait|actually|unless|if)\b|n't\b/;
const WANTS_CHANGE = /\b(?:mov(?:e|ed|ing)|chang(?:e|ed|ing)|cancel\w*|reschedul\w*|switch\w*|postpone\w*|later|earlier|sooner|another|different|instead)\b/;
const SUBJECT = "(?:you|i|we|he|she|they|it|that|this|there|the|my|our|someone|anyone)";
const ASKS_SOMETHING = new RegExp(`\\b(?:what|what's|whats|when|when's|where|where's|who|who's|why|how|how's|which)\\b|(?:^|\\b(?:and|so|also) )(?:can|could|would|will|do|does|did|is|are|am|should|may) ${SUBJECT}\\b`);

/**
 * Whether the message lets the model confirm the visit. This is wider than a
 * yes to "Should I book it?", because the visit is already booked, so a
 * mistake costs less. "Yes, we'll be home" does. Without an opening yes, the
 * whole message must be a plain yes or a plain request to confirm. The turn
 * also checks that it names no other day or time (namesOtherTime).
 */
export const agreesToVisit = (message: string): boolean => {
  if (asksToConfirm(message) || saysTimeWorks(message)) return true;
  const words = answerWords(message);
  if (message.includes("?") || DOUBTFUL.test(words) || !OPENING_YES.test(words)) return false;
  if (NO_OR_CONTRAST.test(words) || WANTS_CHANGE.test(words)) return false;
  const clauses = message.split(/[.,;:!\n]+/).map(answerWords).filter(Boolean);
  // "Yes, confirm it with my wife first" has more than a plain request to confirm.
  return clauses.every((clause) => !ASKS_SOMETHING.test(clause.replace(OPENING_YES, "").trim()) && (!/\bconfirm/.test(clause) || TIME_WORKS.test(clause)));
};

/** What follows a yes that opens the message: "Thursday" in "Yes, Thursday". Null when it doesn't open with one, or nothing follows. */
export const afterYes = (message: string): string | null => /^\s*(?:yes|yeah|yea|yep|yup|ok|okay|sure|right|correct)\b[\s,.]*(\S.*)$/is.exec(message)?.[1] ?? null;

/** Whether the whole message is a no to it. */
export const saysDoNotBook = (message: string): boolean => isAll(NO, message);

const MONTH_WORDS = /\b(january|february|march|april|may|june|july|august|september|october|november|december)\b/i;
const WEEKDAY_WORDS = new RegExp(`\\b(${WEEKDAY_NAMES.join("|")}|today|tomorrow|tonight)\\b`, "i");
const CLOCK_TIME = /\b\d{1,2}(:\d{2})?\s?(am|pm|a\.m\.|p\.m\.)/i;

/** A yes-or-no question about whether the time still works, or whether to confirm it. */
const STILL_WORKS_QUESTION = /^(does|do|will|would|is) (that|this|the|it|your)\b.*\b(still )?(work|works|suit|suits|good|okay|ok)\b[^?]*\?$/i;
const CONFIRM_QUESTION = /^(would|do|shall|should) (you like|you want|i|we) (me )?(to )?confirm\b[^?]*\?$/i;

/**
 * Whether the assistant's reply ends by asking if the inspection's current
 * time still works. The reply must name the current time exactly as the
 * templates write it (`currentWhen`, from formatWhen), name no other day or
 * time, and end with one yes-or-no question about that time: "Does that
 * time still work for you?" or "Would you like me to confirm it?". The
 * reminder call's visit question is one. A question that offers a choice
 * ("confirm it or move it?") is not.
 */
export const asksWhetherTimeStillWorks = (reply: string, currentWhen: string): boolean => {
  const text = reply.trim();
  if (!text.includes(currentWhen)) return false;
  const rest = text.split(currentWhen).join(" ");
  if (WEEKDAY_WORDS.test(rest) || MONTH_WORDS.test(rest) || CLOCK_TIME.test(rest)) return false;
  const sentences = text.match(/[^.?!]+[.?!]*/g) ?? [];
  const last = (sentences.at(-1) ?? "").trim();
  if (!last.endsWith("?") || /\b(or|which|what|when|how)\b/i.test(last)) return false;
  return STILL_WORKS_QUESTION.test(last) || CONFIRM_QUESTION.test(last);
};

// ------------------------------------------------------------ a question about the inspection's own time

const OPENING_FILLER = /^((hi|hello|hey|um|uh|oh|so|well|ok|okay|sorry|and|there|just|please|can you tell me|could you tell me|do you know) )+/;
const OWN_VISIT = "(my|the|our|this|that|it|its|it's)( (inspection|appointment|visit))?( (time|date|day))?";
const OWN_TIME_QUESTIONS: readonly RegExp[] = [
  new RegExp(`^(does|will) ${OWN_VISIT} still work( (for )?(me|us|you))?$`),
  new RegExp(`^is ${OWN_VISIT} (still )?(good|ok|okay|fine|on|scheduled|booked|confirmed|happening|the same)( (for )?(me|us|you))?$`),
  /^(am i|are we) still (on|good|scheduled|booked|confirmed)$/,
  /^(when|what time|what day|what date) (is|was) (my|the|our) (inspection|appointment|visit)( (again|scheduled|scheduled for|for))?$/,
  /^(when|what time|what day|what date) (my|the|our) (inspection|appointment|visit) is$/,
];

/** The longest message read as a question about the inspection's own time, in characters. */
const LONGEST_TIME_QUESTION_CHARACTERS = 80;

/**
 * Whether a message only asks about the inspection's own time: "Does my
 * inspection time still work?", "Is my appointment still on?", "What time is
 * my inspection?". It reads one sentence, with or without its question mark,
 * since a phone call's transcript may have none. A second sentence ("Please
 * confirm it."), a digit, a named day, or any other word means the message
 * says more, and the model reads it.
 */
export const asksAboutOwnTime = (message: string): boolean => {
  const trimmed = message.trim();
  if (trimmed.length === 0 || trimmed.length > LONGEST_TIME_QUESTION_CHARACTERS || /\d/.test(trimmed)) return false;
  if (/[.?!].*[a-z]/i.test(trimmed)) return false;
  const words = wordsOf(trimmed).join(" ").replace(OPENING_FILLER, "").replace(/( (please|again|though))+$/, "");
  return OWN_TIME_QUESTIONS.some((question) => question.test(words));
};

/** Whether such a question says "that" or "it" and not whose visit, as in "Is that okay?". After another time was read back, it's about that time. */
export const pointsAtTime = (message: string): boolean => !/\b(?:inspection|appointment|visit|my|our|am i|are we|we|i)\b/i.test(message);

const QUESTION_OPENERS = new Set(["does", "do", "is", "are", "am", "will", "when", "what", "what's", "whats", "when's", "whens", "which", "where", "who", "how", "why"]);
/** Words that agree, or ask for the confirmation, so a message that holds one says more than a question. */
const AGREEMENT_WORDS = new Set(["yes", "yeah", "yea", "yep", "yup", "ya", "sure", "correct", "absolutely", "definitely", "perfect", "confirm", "confirming", "confirmation"]);

/**
 * Whether a message only asks something: every sentence opens with a
 * question word, and no word agrees or asks to confirm. Nothing in such a
 * message says the time works, so it can't confirm the inspection.
 */
export const onlyAsks = (message: string): boolean => {
  const sentences = message.split(/[.?!]+/).map((sentence) => wordsOf(sentence).join(" ").replace(OPENING_FILLER, "").split(" ").filter(Boolean)).filter((words) => words.length > 0);
  return (
    sentences.length > 0 &&
    sentences.every((words) => QUESTION_OPENERS.has(words[0] ?? "") && words.length > 2 && !words.some((word) => AGREEMENT_WORDS.has(word)))
  );
};

// ------------------------------------------------------------ a move to a named day

export type MoveToDay =
  | {
      kind: "day";
      date: LocalDate;
      partOfDay: "morning" | "afternoon" | "any";
      /** The day in the policyholder's words, such as "saturday" or "next saturday", as resolveDay read it. */
      dayWords: string;
    }
  | { kind: "none" };

/** Words that ask to move. A move request holds at least one. */
const MOVE_WORDS = new Set(["move", "moved", "moving", "reschedule", "rescheduled", "rescheduling", "change", "switch", "push", "instead"]);

/** Words that may sit around the request and the day without changing either. */
const MOVE_FILLER = new Set([
  "can", "could", "would", "i", "we", "you", "it", "my", "the", "inspection", "appointment", "visit", "to", "on", "for",
  "please", "is", "be", "possible", "that", "a", "do", "me", "us", "it's", "its", "i'd", "id", "like", "want", "um", "uh",
  "oh", "so", "ok", "okay", "actually", "hi", "hello", "hey", "sorry", "this", "if", "that's", "thats",
]);

const DAY_WORDS = new Set([...WEEKDAY_NAMES.map((name) => name.toLowerCase()), "today", "tomorrow"]);
const PART_OF_DAY_WORDS = new Set(["morning", "afternoon"]);

/** The longest message read as a move to a named day, in characters. */
const LONGEST_MOVE_CHARACTERS = 100;

/**
 * Reads "Can I move it to Tuesday?", "Could you move my inspection to
 * Tuesday morning instead?", or "Reschedule to next Thursday afternoon" as
 * a move to one day, resolved against `today` (firm-local) by resolveDay.
 * The message must ask to move, name exactly one day (a weekday, with
 * "this" or "next" before it or "next week" after it, or today or
 * tomorrow), and at most one part of the day, morning or afternoon. Any
 * other word, a digit, a second day, an evening, or a day resolveDay can't
 * read means `none`, and the model reads the message.
 */
export const readMoveToDay = (message: string, today: LocalDate): MoveToDay => {
  const trimmed = message.trim();
  if (trimmed.length === 0 || trimmed.length > LONGEST_MOVE_CHARACTERS || /\d/.test(trimmed)) return { kind: "none" };
  const words = wordsOf(trimmed);
  if (!words.some((word) => MOVE_WORDS.has(word))) return { kind: "none" };

  const dayIndexes = words.flatMap((word, index) => (DAY_WORDS.has(word) ? [index] : []));
  if (dayIndexes.length !== 1) return { kind: "none" };
  const dayIndex = dayIndexes[0] ?? -1;
  const dayWord = words[dayIndex] ?? "";
  const isWeekday = dayWord !== "today" && dayWord !== "tomorrow";
  const before = words[dayIndex - 1];
  const prefix = isWeekday && (before === "this" || before === "next") ? before : null;
  const suffixed = isWeekday && words[dayIndex + 1] === "next" && words[dayIndex + 2] === "week";
  const used = new Set<number>([dayIndex]);
  if (prefix) used.add(dayIndex - 1);
  if (suffixed) {
    used.add(dayIndex + 1);
    used.add(dayIndex + 2);
  }

  const parts = words.filter((word) => PART_OF_DAY_WORDS.has(word));
  if (parts.length > 1) return { kind: "none" };
  for (const [index, word] of words.entries()) {
    if (used.has(index) || MOVE_WORDS.has(word) || PART_OF_DAY_WORDS.has(word)) continue;
    // "next" belongs only to the day. "this" may also mean the inspection.
    if (word === "next" || !MOVE_FILLER.has(word)) return { kind: "none" };
  }

  const phrase = [prefix, dayWord, suffixed ? "next week" : null].filter(Boolean).join(" ");
  const date = resolveDay(phrase, today);
  if (!date) return { kind: "none" };
  return { kind: "day", date, partOfDay: (parts[0] as "morning" | "afternoon" | undefined) ?? "any", dayWords: phrase };
};

// ------------------------------------------------------------ a request for open times with no day

/**
 * Words that ask for open times, or ask to move with no day: each sentence
 * of the request holds at least one. "time" alone isn't one, so "What time
 * is my inspection?" isn't a request for open times.
 */
const OPEN_TIMES_HEADS = new Set([
  "move", "moving", "reschedule", "rescheduling", "change", "switch", "push", "open", "available", "availability", "slots",
  "options", "times",
]);

/** "another time", "a different time", "a new time": a request for times without a head word. */
const ANOTHER_TIME = /\b(another|other|different|new) (time|slot|option)\b/;

/**
 * Words that may sit around the request. The list holds no day, part of
 * the day, clock word, "earlier" or "later", insurance word, person, or
 * reason ("because"), and no joining word that opens a second request
 * ("also", "and").
 */
const OPEN_TIMES_FILLER = new Set([
  "can", "could", "would", "will", "you", "i", "we", "me", "us", "my", "the", "it", "inspection", "appointment", "visit",
  "to", "please", "what", "what's", "whats", "which", "are", "is", "there", "there's", "theres", "any", "some", "do", "does",
  "have", "has", "got", "time", "slot", "other", "another", "different", "new", "like", "want", "need", "i'd", "id", "hi",
  "hello", "hey", "um", "uh", "so", "ok", "okay", "yeah", "actually", "sorry", "a", "an", "of", "for", "your", "that",
  "this", "let", "see", "know", "tell", "show", "find", "look", "up", "else", "be", "possible", "if", "it's", "its",
]);

/** The longest message read as a request for open times, in characters and in sentences. */
const LONGEST_OPEN_TIMES_CHARACTERS = 120;
const MOST_OPEN_TIMES_SENTENCES = 3;

/**
 * Reads "Can you move my inspection? What open times do you have?" as one
 * request for open times with no day. The message is split into sentences
 * at ".", "?", and "!", and every sentence must be the same request on its
 * own: all its words from the fixed lists, and at least one asking for
 * times or to move. So a second sentence that repeats the request in other
 * words is accepted, and a second sentence with any other word ("Who is
 * the adjuster?", "It's because the roof collapsed.") is a different
 * question, and the model reads the message. No digit, no day, no part of
 * the day, at most 3 sentences and 120 characters.
 */
export const readOpenTimesRequest = (message: string): boolean => {
  const trimmed = message.trim();
  if (trimmed.length === 0 || trimmed.length > LONGEST_OPEN_TIMES_CHARACTERS || /\d/.test(trimmed)) return false;
  const sentences = trimmed
    .split(/[.?!]+/)
    .map((sentence) => sentence.trim())
    .filter(Boolean);
  if (sentences.length === 0 || sentences.length > MOST_OPEN_TIMES_SENTENCES) return false;
  return sentences.every((sentence) => {
    const words = wordsOf(sentence);
    if (words.length === 0) return false;
    if (!words.every((word) => OPEN_TIMES_HEADS.has(word) || OPEN_TIMES_FILLER.has(word))) return false;
    return words.some((word) => OPEN_TIMES_HEADS.has(word)) || ANOTHER_TIME.test(words.join(" "));
  });
};

// ------------------------------------------------------------ the part of a weekend day

const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** "Saturday, December 19": the day as the fixed weekend question names it, and as readWeekendQuestion reads it back. */
export const weekendDayWords = (date: LocalDate): string =>
  `${WEEKDAY_NAMES[isoWeekdayOf(date) - 1] ?? ""}, ${MONTH_NAMES[date.month - 1] ?? ""} ${date.day}`;

/**
 * The weekend day the assistant's last reply asked about, when that reply
 * ends with MESSAGES.weekendPartOfDay, or null. The day is read back from
 * the question's own words ("Saturday, December 19") against `today`, and
 * must fall on the weekday the question names.
 */
export const readWeekendQuestion = (reply: string, today: LocalDate): LocalDate | null => {
  const match = /A supervisor needs to approve a weekend visit\. Would you like (Saturday|Sunday), ([A-Z][a-z]+) (\d{1,2}) in the morning or the afternoon\?$/.exec(reply.trim());
  if (!match || !MONTH_NAMES.includes(match[2] ?? "")) return null;
  const date = resolveDay(`${match[2]} ${match[3]}`, today);
  if (!date || WEEKDAY_NAMES[isoWeekdayOf(date) - 1] !== match[1]) return null;
  return date;
};

/** Words that may sit around the answer to "morning or afternoon?". */
const PART_OF_DAY_FILLER = new Set([
  "the", "in", "um", "uh", "oh", "please", "ok", "okay", "yes", "yeah", "sure", "thanks", "thank", "you", "one", "is", "fine",
  "works", "that", "that's", "thats", "i", "i'd", "id", "i'll", "ill", "like", "prefer", "would", "be", "do", "go", "with",
  "let's", "lets", "time", "great", "good", "a", "of", "them", "guess", "think", "either's",
]);

const PART_ANSWERS: Readonly<Record<string, "morning" | "afternoon" | "either">> = {
  morning: "morning",
  afternoon: "afternoon",
  either: "either",
  whichever: "either",
};

/**
 * Reads the answer to the fixed weekend question: "Morning", "The
 * afternoon, please", "Either one", or "Saturday morning" when the weekday
 * is the one asked about. Exactly one of morning, afternoon, either, or
 * whichever, and nothing but filler around it. Anything else is null, and
 * the model reads the message.
 */
export const readPartOfDayAnswer = (message: string, weekday: string): "morning" | "afternoon" | "either" | null => {
  const trimmed = message.trim();
  if (trimmed.length === 0 || trimmed.length > 60 || /\d/.test(trimmed)) return null;
  const words = wordsOf(trimmed);
  const answers = words.flatMap((word) => (word in PART_ANSWERS ? [PART_ANSWERS[word]] : []));
  if (new Set(answers).size !== 1) return null;
  const allowed = words.every((word) => word in PART_ANSWERS || PART_OF_DAY_FILLER.has(word) || word === weekday.toLowerCase());
  return allowed ? (answers[0] ?? null) : null;
};

/** Whether a firm-local date falls on a Saturday or a Sunday. */
export const isWeekend = (date: LocalDate): boolean => isoWeekdayOf(date) >= 6;

// ------------------------------------------------------------ nothing else

/**
 * Phrases that say the person needs nothing more, read on the words joined
 * by single spaces. Each becomes one marker word before the rest is read.
 */
const NOTHING_ELSE_PHRASES: readonly RegExp[] = [
  /\b(that's|thats|that is) (it|all|everything)\b/g,
  /\b(i'm|im|i am|we're|were|we are) (all )?(good|fine|set|done|okay|ok)\b/g,
  /\b(all )?(good|set) (here|now|for now|for today)\b/g,
  /\ball (set|good|done)\b/g,
  /\bnot (right now|today|at the moment)\b/g,
  /\b(have a) (good|nice|great) (day|one|afternoon|evening|night)\b/g,
  /\b(you too|same to you)\b/g,
];

const NOTHING_ELSE_MARKER = "\u0001";

/** Words that say no more on their own. A message that needs nothing more holds at least one, or a phrase above. */
const NOTHING_ELSE_HEADS = new Set(["no", "nope", "nah", "nothing", "thanks", "thank", "thx", "goodbye", "bye", "cheers"]);

/**
 * Words that may sit around them. The list has no day, time, request verb,
 * "but", question word, or insurance word, and no "good" or "fine" outside
 * a phrase, so "no good" and "I'm good with Thursday" aren't read as done.
 */
const NOTHING_ELSE_FILLER = new Set([
  "else", "more", "much", "very", "you", "so", "for", "now", "right", "today", "that's", "thats", "it", "all", "ok", "okay",
  "alright", "great", "perfect", "awesome", "cool", "um", "uh", "oh", "well", "sir", "ma'am", "maam", "really", "appreciate",
  "i", "we", "the", "help", "and", "then", "that", "was", "is", "need", "needed", "i'll", "ill", "talk", "later", "see", "ya",
  "your", "a", "lot", "again", "anyway", "anyways", "otherwise", "think", "guess", "good",
]);

/** The longest message read as needing nothing more, in characters and in words. */
const LONGEST_NOTHING_ELSE_CHARACTERS = 80;
const MOST_NOTHING_ELSE_WORDS = 12;

/**
 * Whether a message says the person needs nothing more: "No", "No, I'm
 * good", "Nope, that's all", "I'm all set", "That's it, thanks", "No thank
 * you", "Thanks", "Goodbye". Every word must be on the fixed lists above,
 * and at least one must say no more. A question mark, a digit, or any
 * other word ("move", "Thursday", "but", "doesn't", "with", "time") means
 * the message asks for something, and it isn't one. "Good" counts only
 * inside a phrase such as "I'm good" or "all good", and "need" only after
 * a no ("no, I need to move it" has "move", so it isn't one either way).
 */
export const isNothingElse = (message: string): boolean => {
  const trimmed = message.trim();
  if (trimmed.length === 0 || trimmed.length > LONGEST_NOTHING_ELSE_CHARACTERS) return false;
  if (/[?\d]/.test(trimmed)) return false;
  const original = wordsOf(trimmed);
  if (original.length === 0 || original.length > MOST_NOTHING_ELSE_WORDS) return false;
  let joined = original.join(" ");
  for (const phrase of NOTHING_ELSE_PHRASES) joined = joined.replace(phrase, NOTHING_ELSE_MARKER);
  const words = joined.split(" ").filter(Boolean);
  const hasPhrase = words.includes(NOTHING_ELSE_MARKER);
  if (!hasPhrase && !words.some((word) => NOTHING_ELSE_HEADS.has(word))) return false;
  // "good" alone, outside a phrase, is too loose: "no good" means the time doesn't work.
  if (words.includes("good") && !words.some((word) => word === "thanks" || word === "thank" || word === NOTHING_ELSE_MARKER)) return false;
  // "need" only in "no need" or "nothing I need".
  if (words.includes("need") && !words.some((word) => word === "no" || word === "nothing")) return false;
  return words.every((word) => word === NOTHING_ELSE_MARKER || NOTHING_ELSE_HEADS.has(word) || NOTHING_ELSE_FILLER.has(word));
};

/**
 * Whether the assistant's reply invites the person to say they need
 * nothing more: it ends by asking what else it can help with ("Is there
 * anything else I can help with?", "What else can I help with?"), or it's a
 * fixed reply that reports an action and ends the exchange ("Reply here if
 * you need to change it.", "... stays booked.").
 */
export const invitesNothingElse = (reply: string): boolean => {
  const text = reply.trim();
  return (
    /\b(anything|something) else\b[^.?!]*\?$/i.test(text) ||
    /\bwhat else can i (help|do)\b[^.?!]*\?$/i.test(text) ||
    /Reply here if you need to change it\.$/.test(text) ||
    /stays booked\.$/.test(text)
  );
};
