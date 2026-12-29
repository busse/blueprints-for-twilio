// The start of a reminder call, decided in code before any model or any
// visit detail is involved. The call's Durable Object runs it for each
// answer until the customer confirms who they are.
//
// 1. The opening says who is calling and why in one breath, and asks for
//    the customer by name. It names no visit, date, time, or engineer.
// 2. What people say when they pick up ("Hello?", "Hi", "Yes, hello?",
//    "Hello, who's this?") isn't an answer. Talking doesn't stop the opening,
//    so one said over it is dropped, and the opening goes on to its question.
//    Before the opening has asked for the customer, nothing counts as an
//    answer. "Hi, this is Becky" that early may be a voicemail greeting, and
//    one that asks for a message gets the voicemail line. After the opening, "Who is this?" gets one short line
//    that says who is calling and asks again.
// 3. Each answer is read by classifyIdentityAnswer, which is code. Only a
//    plain yes ("Yes", "Speaking", "This is Becky") confirms. Anything
//    that names someone else ("I'm her husband", "she's out") is someone
//    else. Anything else is asked once more, then treated as unconfirmed.
//    A yes asked as a question ("Yes?", "Yes, hello?") is how people pick
//    up, so the first one gets the short line from step 2. A second one
//    answers a question that was asked twice, and confirms. This depends on
//    the question mark, which speech recognition can leave out.
//    Words outside the short list, such as an instruction to the
//    assistant, never confirm. "One second" gets time, and isn't counted,
//    however often they say it.
// 4. A yes hands the call on. The gate holds no visit, so it can't say one.
// 5. Someone else, an unconfirmed answer, or a voicemail gets a short
//    message with no visit details, and the call ends.
// 6. When nobody speaks, the question is asked again, and then the call says
//    goodbye (call-session.ts).
// 7. "Stop calling me" at any point is an opt-out (opt-out.ts).

import { spokenNumber } from "./call-back";
import { SLOWEST_MS_PER_CHARACTER, YES_OR_NO } from "./heard";
import { isSpokenOptOut, spokenOptOutReply } from "./opt-out";

export type IdentityGate = { unclearAnswers: number; whoAnswers: number; repeats?: number; earlyYeses?: number };

export const initialIdentityGate: IdentityGate = { unclearAnswers: 0, whoAnswers: 0 };

/** What the identity check may say. It holds no visit. */
export type IdentityContext = { businessName: string; customerName: string; callBackNumber: string };

/** How many unclear answers to the identity question before the call ends. */
export const MAX_UNCLEAR_IDENTITY_ANSWERS = 2;

/** How many times "Who is this?" gets the short line before it counts as an unclear answer. */
export const MAX_WHO_ANSWERS = 2;

/** How many times "What?" gets the question again before the call says goodbye. */
const MAX_REPEATS = 4;

/** How many times a yes that came before the question was heard gets the question again. */
const MAX_EARLY_YESES = 5;

/** Said when someone asks for a moment. */
export const TAKE_YOUR_TIME = "Of course. Take your time.";

/** The outcomes the gate decides, as reminder_call_outcome stores them. */
export type GateOutcome = "wrong_person" | "unconfirmed" | "voicemail" | "opted_out";

export type GateStep =
  /** The customer confirmed who they are. The call may now read the visit. */
  | { kind: "confirmed" }
  /** A pickup greeting over the opening. Nothing is said, and the call waits for an answer. */
  | { kind: "wait" }
  /** The gate answered. When `outcome` is set, the call ends after the reply. */
  | { kind: "reply"; gate: IdentityGate; reply: string; outcome: GateOutcome | null };

/** The first words on a reminder call, short enough to say in one breath. No visit details. */
export const outboundOpening = (businessName: string, customerName: string): string =>
  `Hello, this is ${businessName}'s automated assistant, calling for ${customerName} about a visit. Is this ${customerName}?`;

/** Left on an answering machine. No name and no visit details, since anyone may hear it. The number is said twice, for someone writing it down. */
export const outboundVoicemail = (businessName: string, callBackNumber: string): string =>
  `Hello, this is the automated scheduling assistant for ${businessName}, with a message for the person we were trying to reach. Please call ${businessName} at ${spokenNumber(callBackNumber)}. Again, that's ${spokenNumber(callBackNumber)}. Goodbye.`;

/** Asked again after an unclear answer, with no apology and no second introduction. */
const askAgain = (customerName: string): string => `I need to check who I'm speaking with before I go on. Is this ${customerName}? Please say yes or no.`;

/** The answer to "Who is this?" after the opening. */
export const whoIsCalling = (businessName: string, customerName: string): string => `This is ${businessName}'s automated assistant. Is this ${customerName}?`;

/**
 * The fastest rate a line is likely to be spoken, in milliseconds per
 * character, about 18 characters a second. A yes sooner than the question's
 * length at this rate was spoken over it.
 */
export const FASTEST_MS_PER_CHARACTER = 55;

/** Said when nobody has answered. Anyone may be listening, so it names no visit. */
export const nobodyAnswered = ({ businessName, customerName, callBackNumber }: IdentityContext): string =>
  `Sorry, I can't hear anyone. If this is ${customerName}, please call ${businessName} at ${spokenNumber(callBackNumber)}. Goodbye.`;

/** Where the opening was when someone began to talk: before it asked for the customer, still playing, or finished. */
export type OpeningMoment = "before_question" | "playing" | "finished";

/** An ordinary brisk voice. Most voices have said the customer's name by the time the opening's question would end at this rate. */
const BRISK_MS_PER_CHARACTER = 60;

/** Counted from when the call's socket opened, which is when Twilio starts the opening. */
export const openingMoment = (businessName: string, customerName: string, elapsedMs: number): OpeningMoment => {
  const opening = outboundOpening(businessName, customerName);
  if (elapsedMs < opening.lastIndexOf(customerName) * BRISK_MS_PER_CHARACTER) return "before_question";
  return elapsedMs < opening.length * SLOWEST_MS_PER_CHARACTER ? "playing" : "finished";
};

/** Said when the answers don't settle who this is. It may be the customer, so it doesn't treat them as someone else. */
const couldNotTell = ({ businessName, customerName, callBackNumber }: IdentityContext): string =>
  `Sorry, I couldn't tell who I'm speaking with. If this is ${customerName}, please call ${businessName} at ${spokenNumber(callBackNumber)}. Goodbye.`;

const wrongPerson = ({ businessName, customerName, callBackNumber }: IdentityContext): string =>
  `Thank you, and sorry to bother you. Please ask ${customerName} to call ${businessName} at ${spokenNumber(callBackNumber)}. Goodbye.`;

const AFFIRMATIVES = new Set(["yes", "yeah", "yep", "yup", "yah", "speaking", "correct", "sure", "affirmative"]);

/** Words a plain yes may hold besides the affirmative and the customer's name. */
const YES_FILLER = new Set([
  "this", "is", "it", "it's", "its", "that's", "thats", "that", "me", "i", "am", "i'm", "im", "she", "he", "her", "him",
  "um", "uh", "oh", "hello", "hi", "hey", "ok", "okay", "well", "the", "one", "and", "good", "morning", "afternoon", "evening",
  "right", "you", "are", "you're", "youre", "with", "speak", "thank", "thanks", "sorry", "so", "there", "here", "back", "now",
  "just", "sir", "ma'am", "please",
]);

/** "One second", "Hang on, let me get her". Not "Just a second, wrong number". */
const ASKS_FOR_TIME = /\b(?:(?:one|two|a|just) (?:seconds?|secs?|moments?|minutes?)|hold on|hang on|hold please|let me (?:get|grab|find)|(?:i'll|i will) (?:get|grab|find))\b/;
const SAYS_WHO = /\b(?:not|wrong|out|away|unavailable|isn't|speaking|this is)\b/;
const asksForTime = (text: string): boolean => {
  const words = wordsOf(text).join(" ");
  return ASKS_FOR_TIME.test(words) && !SAYS_WHO.test(words);
};

/** "Sorry, what?", "I can't hear you". Nothing is wrong, so the question is asked again. */
const NOT_HEARD = /^(?:(?:um|uh|oh|sorry|hello|hi|yes|please|excuse me|i'm|i) )*(?:what|(?<!uh )huh|pardon(?: me)?|sorry|come again|excuse me|what was that|what did you say|(?:can you |could you )?(?:repeat|say) (?:that|it)(?: again)?)(?: (?:please|sorry|what|again|hello))*$|\b(?:can't|cannot|can not|couldn't|didn't|cant|couldnt|didnt) (?:really |quite )?(?:hear|catch|understand)\b|\bbreaking up\b/;

/** What an answering machine says. A person who answers the question doesn't. */
const MACHINE = /\b(?:leave (?:a|me a|us a|your|your name and) (?:\w+ )?(?:message|number|name)|after the (?:tone|beep)|at the (?:tone|beep)|you've reached|you have reached|(?:can't|cannot|unable to|not able to) (?:come|get|answer|take) (?:to )?(?:the|your|my) (?:phone|call)|voice ?mail(?: box)?|mailbox)\b/;

/** Any of these means the person isn't the customer, or is speaking for them. */
const SOMEONE_ELSE = new Set([
  "no", "nope", "not", "wrong", "isn't", "isnt", "he's", "hes", "she's", "shes", "they're", "theyre", "out", "away", "busy",
  "unavailable", "wife", "husband", "son", "daughter", "mother", "mom", "mum", "father", "dad", "brother", "sister",
  "partner", "roommate", "neighbor", "neighbour", "friend", "tenant", "landlord", "babysitter", "nanny", "assistant",
  "colleague", "cousin", "aunt", "uncle", "grandmother", "grandfather", "grandma", "grandpa", "boyfriend", "girlfriend",
  "caregiver", "secretary", "spouse", "family", "relative", "behalf",
]);

/** Words people say when they pick up, and words that ask who is calling. */
const GREETINGS = new Set(["hello", "hi", "hey", "hiya", "howdy", "morning", "afternoon", "evening"]);
const WHO_WORDS = new Set(["who", "who's", "whos"]);
const PICKUP_FILLER = new Set([
  "yes", "yeah", "yep", "um", "uh", "oh", "good", "there", "is", "this", "it", "calling", "speaking", "are", "you", "sorry", "please",
  "may", "i", "ask", "the", "that",
]);

const wordsOf = (text: string): string[] =>
  text
    .toLowerCase()
    .replace(/[’`]/g, "'")
    .replace(/[^a-z' ]+/g, " ")
    .split(/\s+/)
    .map((word) => word.replace(/^'+|'+$/g, ""))
    .filter(Boolean);

/** Whether a message is what people say when they answer a phone: "Hello?", "Hi", "Yes, hello?", "Who's this?". */
export const isPickupGreeting = (text: string): boolean => {
  const words = wordsOf(text);
  if (words.length === 0 || words.length > 8) return false;
  if (!words.some((word) => GREETINGS.has(word) || WHO_WORDS.has(word))) return false;
  return words.every((word) => GREETINGS.has(word) || WHO_WORDS.has(word) || PICKUP_FILLER.has(word));
};

/** Whether a message gives the customer's name as the speaker's own: "This is Becky", "I'm Becky". */
const givesOwnName = (text: string, customerName: string): boolean => {
  const words = wordsOf(text);
  const nameWords = new Set(wordsOf(customerName));
  return words.some((word) => nameWords.has(word)) && (words.includes("i'm") || words.includes("im") || words.join(" ").includes("this is"));
};

export type IdentityAnswer = "yes" | "no" | "opt_out" | "unclear";

/**
 * Reads an answer to "Is this ...?". A yes holds an affirmative
 * (or "it's me", or "this is" with the name) and nothing but filler and the
 * customer's own name. A message that names anyone else, says no, or says
 * they're away is someone else. Everything else is unclear.
 */
export const classifyIdentityAnswer = (text: string, customerName: string): IdentityAnswer => {
  if (isSpokenOptOut(text)) return "opt_out";
  // "Mm-hmm" and "uh-huh" are how many people say yes.
  const words = wordsOf(wordsOf(text).join(" ").replace(/\b(?:uh huh|m+ hm+|mhm+)\b/g, "yes"));
  if (words.length === 0 || words.length > 12) return "unclear";
  if (words.some((word) => SOMEONE_ELSE.has(word))) return "no";
  // "Yes, is this Becky?" asks the question back.
  if (/\bis this\b(?! is\b)/.test(words.join(" "))) return "unclear";
  const nameWords = new Set(wordsOf(customerName));
  if (!words.every((word) => AFFIRMATIVES.has(word) || YES_FILLER.has(word) || nameWords.has(word))) return "unclear";
  const affirmed = words.some((word) => AFFIRMATIVES.has(word));
  const itsMe = words.includes("me") && words.some((word) => ["it's", "its", "that's", "thats"].includes(word));
  return affirmed || itsMe || givesOwnName(text, customerName) ? "yes" : "unclear";
};

/**
 * One answer on a reminder call, before the customer has confirmed who they
 * are. `opening` says whether the opening was still playing when they
 * began to talk. Left out, it had finished. `questionCut` says the answer cut off
 * the question when it was asked again, so it can't be an answer to it.
 */
export const identityStep = (
  gate: IdentityGate,
  text: string,
  context: IdentityContext,
  opening: OpeningMoment = "finished",
  questionCut = false,
): GateStep => {
  const answer = classifyIdentityAnswer(text, context.customerName);
  const whoStep: GateStep = {
    kind: "reply",
    gate: { ...gate, whoAnswers: gate.whoAnswers + 1 },
    reply: whoIsCalling(context.businessName, context.customerName),
    outcome: null,
  };
  if (answer === "opt_out") return { kind: "reply", gate, reply: spokenOptOutReply(context.businessName), outcome: "opted_out" };
  if (MACHINE.test(wordsOf(text).join(" "))) return { kind: "reply", gate, reply: outboundVoicemail(context.businessName, context.callBackNumber), outcome: "voicemail" };
  // Nobody can answer a question before it's asked. "Hi, this is Becky" this early may be a voicemail greeting.
  if (opening === "before_question") return { kind: "wait" };
  if (asksForTime(text)) return { kind: "reply", gate, reply: TAKE_YOUR_TIME, outcome: null };
  if (NOT_HEARD.test(wordsOf(text).join(" ")) && answer !== "no") {
    if ((gate.repeats ?? 0) >= MAX_REPEATS) return { kind: "reply", gate, reply: couldNotTell(context), outcome: "unconfirmed" };
    return { kind: "reply", gate: { ...gate, repeats: (gate.repeats ?? 0) + 1 }, reply: whoIsCalling(context.businessName, context.customerName), outcome: null };
  }
  if (isPickupGreeting(text)) {
    if (opening === "playing") return { kind: "wait" };
    const asksWho = wordsOf(text).some((word) => WHO_WORDS.has(word)) || !wordsOf(text).some((word) => AFFIRMATIVES.has(word));
    if (asksWho && gate.whoAnswers < MAX_WHO_ANSWERS) return whoStep;
  }
  // "Yes?" is how people pick up, so the first one isn't an answer. The next yes is, once the question was heard.
  const askedBefore = gate.whoAnswers > 0 || gate.unclearAnswers > 0;
  const notAnAnswer = !givesOwnName(text, context.customerName) && (askedBefore ? questionCut : text.includes("?"));
  if (answer === "yes" && !notAnAnswer) return { kind: "confirmed" };
  // A yes that came too early gets a shorter question, which a yes answers at any speaking rate.
  if (answer === "yes" && !askedBefore) return whoStep;
  if (answer === "yes") {
    const earlyYeses = (gate.earlyYeses ?? 0) + 1;
    if (earlyYeses > MAX_EARLY_YESES) return { kind: "reply", gate, reply: couldNotTell(context), outcome: "unconfirmed" };
    return { kind: "reply", gate: { ...gate, earlyYeses }, reply: `${YES_OR_NO} Is this ${context.customerName}?`, outcome: null };
  }
  if (answer === "no") return { kind: "reply", gate, reply: wrongPerson(context), outcome: "wrong_person" };
  const unclearAnswers = gate.unclearAnswers + 1;
  if (unclearAnswers >= MAX_UNCLEAR_IDENTITY_ANSWERS) {
    return { kind: "reply", gate: { ...gate, unclearAnswers }, reply: couldNotTell(context), outcome: "unconfirmed" };
  }
  return { kind: "reply", gate: { ...gate, unclearAnswers }, reply: askAgain(context.customerName), outcome: null };
};
