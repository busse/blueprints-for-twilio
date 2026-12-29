// The start of a reminder call, decided in code before any model or any
// visit detail is involved. The call's Durable Object runs it for each
// answer until the customer confirms who they are.
//
// 1. The opening says who is calling and why in one breath, and asks for
//    the customer by name. It names no visit, date, time, or engineer.
// 2. What people say when they pick up ("Hello?", "Hi", "Yes, hello?",
//    "Hello, who's this?") isn't an answer. One that arrives while the
//    opening is still playing is dropped, and the call waits for an answer
//    to its question. After the opening, "Who is this?" gets one short line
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
//    assistant, never confirm.
// 4. A yes hands the call on. The gate holds no visit, so it can't say one.
// 5. Someone else, an unconfirmed answer, or a voicemail gets a short
//    message with no visit details, and the call ends.
// 6. "Stop calling me" at any point is an opt-out (opt-out.ts).

import { spokenNumber } from "./call-back";
import { isSpokenOptOut, spokenOptOutReply } from "./opt-out";

export type IdentityGate = { unclearAnswers: number; whoAnswers: number };

export const initialIdentityGate: IdentityGate = { unclearAnswers: 0, whoAnswers: 0 };

/** What the identity check may say. It holds no visit. */
export type IdentityContext = { businessName: string; customerName: string; callBackNumber: string };

/** How many unclear answers to the identity question before the call ends. */
export const MAX_UNCLEAR_IDENTITY_ANSWERS = 2;

/** How many times "Who is this?" gets the short line before it counts as an unclear answer. */
export const MAX_WHO_ANSWERS = 2;

/** The outcomes the gate decides, as reminder_call_outcome stores them. */
export type GateOutcome = "wrong_person" | "unconfirmed" | "opted_out";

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
const whoIsCalling = (businessName: string, customerName: string): string => `This is ${businessName}'s automated assistant. Is this ${customerName}?`;

/**
 * The fastest rate a line is likely to be spoken, in milliseconds per
 * character, about 18 characters a second. Conversation Relay doesn't say
 * when the opening finished, so a prompt sooner than the opening's length
 * at this rate was spoken over it.
 */
export const FASTEST_MS_PER_CHARACTER = 55;

/** Where the opening was when a prompt arrived, counted from when its TwiML was returned. */
export const openingMoment = (businessName: string, customerName: string, elapsedMs: number): "playing" | "finished" =>
  elapsedMs < [...outboundOpening(businessName, customerName)].length * FASTEST_MS_PER_CHARACTER ? "playing" : "finished";

const wrongPerson = ({ businessName, customerName, callBackNumber }: IdentityContext): string =>
  `Thank you, and sorry to bother you. Please ask ${customerName} to call ${businessName} at ${spokenNumber(callBackNumber)}. Goodbye.`;

const AFFIRMATIVES = new Set(["yes", "yeah", "yep", "yup", "yah", "speaking", "correct", "sure", "affirmative"]);

/** Words a plain yes may hold besides the affirmative and the customer's name. */
const YES_FILLER = new Set([
  "this", "is", "it", "it's", "its", "that's", "thats", "that", "me", "i", "am", "i'm", "im", "she", "he", "her", "him",
  "um", "uh", "oh", "hello", "hi", "hey", "ok", "okay", "well", "the", "one", "and", "good", "morning", "afternoon", "evening",
  "right", "you", "are", "you're", "youre", "with", "speak", "thank", "thanks",
]);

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
  const words = wordsOf(text);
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
 * are. `opening` says whether the opening was still playing when it
 * arrived. Left out, it had finished. `questionCut` says the answer cut off
 * the question when it was asked again, so it can't be an answer to it.
 */
export const identityStep = (
  gate: IdentityGate,
  text: string,
  context: IdentityContext,
  opening: "playing" | "finished" = "finished",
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
  if (isPickupGreeting(text)) {
    if (opening === "playing") return { kind: "wait" };
    const asksWho = wordsOf(text).some((word) => WHO_WORDS.has(word)) || !wordsOf(text).some((word) => AFFIRMATIVES.has(word));
    if (asksWho && gate.whoAnswers < MAX_WHO_ANSWERS) return whoStep;
  }
  // "Yes?" is how people pick up, so the first one isn't an answer. The next yes is, once the question was heard.
  const askedBefore = gate.whoAnswers > 0 || gate.unclearAnswers > 0;
  const notAnAnswer = !givesOwnName(text, context.customerName) && (askedBefore ? questionCut : text.includes("?"));
  if (answer === "yes" && !notAnAnswer) return { kind: "confirmed" };
  // A quick yes isn't counted against the customer, so it never ends the call.
  if (answer === "yes") return askedBefore ? { ...whoStep, gate } : whoStep;
  if (answer === "no") return { kind: "reply", gate, reply: wrongPerson(context), outcome: "wrong_person" };
  const unclearAnswers = gate.unclearAnswers + 1;
  if (unclearAnswers >= MAX_UNCLEAR_IDENTITY_ANSWERS) {
    return { kind: "reply", gate: { ...gate, unclearAnswers }, reply: wrongPerson(context), outcome: "unconfirmed" };
  }
  return { kind: "reply", gate: { ...gate, unclearAnswers }, reply: askAgain(context.customerName), outcome: null };
};
