// The start of a reminder call, decided in code before the conversation
// core sees anything. The voice channel's call object runs it for an
// outbound call, and the evaluation harness runs the same steps.
//
// 1. The opening says who is calling and why in one breath, and asks for
//    the policyholder by name. It names no claim, visit, date, or adjuster.
// 2. What people say when they pick up a phone ("Hello?", "Hi", "Yes,
//    hello?", "Hello, who's this?") is a pickup greeting. One that arrives
//    while the opening is still playing is dropped: the assistant says
//    nothing and waits for an answer to the question it asked. A bare "yes"
//    before the name could have been heard is dropped the same way. After
//    the opening, "Who is this?" or a lone "Hello?" gets one short line
//    that says who is calling and asks again. So does the first yes asked
//    as a question ("Yes?", "Yes, hello?"), because it can be a pickup. A
//    second one confirms. This depends on the question mark, which speech
//    recognition can leave out.
// 3. Each answer is read by classifyIdentityAnswer, which is code, not a
//    model. Only a plain yes ("Yes", "Speaking", "This is Jane") confirms.
//    Anything that names someone else ("I'm her husband", "she's out")
//    is someone else. Anything else is asked once more, then treated as
//    unconfirmed. Words outside the short list, such as an instruction to
//    the assistant, never confirm.
// 4. Once confirmed, the gate answers "confirmed" and holds no visit. The
//    caller records the outcome "answered" and only then reads the visit
//    from the database (reminder_visit), which refuses before that outcome
//    is on record. visitQuestionStep states the visit and asks if the time
//    still works.
// 5. The visit question must be heard before anything else happens. A
//    prompt that cut it off is dropped, and the question is asked again in
//    code (visitQuestionAgainStep), at most twice. A prompt that arrives
//    while it's still playing is dropped. Once it was heard, every message
//    is an ordinary turn of the conversation core (src/agent/turn.ts), with
//    the visit question in its history, so a plain yes confirms in code.
// 6. A wrong person, an unconfirmed answer, or a voicemail gets a short
//    message with no claim details, and the call ends.
// 7. "Stop calling me" at any point is an opt-out (opt-out.ts).

import { formatWhen } from "../agent/messages";
import { isSpokenOptOut, spokenOptOutReply } from "./opt-out";

/** Identity first, then the visit question until it's heard, then the conversation core. */
export type OutboundStage = "identity" | "visit" | "conversation";

export type OutboundGate = {
  stage: OutboundStage;
  unclearAnswers: number;
  /** How many times the short who-is-calling line was said. */
  whoAnswers: number;
  /** How many times the visit question was asked again after it was cut off. */
  visitRepeats: number;
};

export const initialOutboundGate: OutboundGate = { stage: "identity", unclearAnswers: 0, whoAnswers: 0, visitRepeats: 0 };

/** How many unclear answers to the identity question before the call ends. */
export const MAX_UNCLEAR_IDENTITY_ANSWERS = 2;

/** How many times "Who is this?" gets the short line before it counts as an unclear answer. */
export const MAX_WHO_ANSWERS = 2;

/** How many times the visit question is asked again when it's cut off. After that, what the caller says is a turn. */
export const MAX_VISIT_QUESTION_REPEATS = 2;

/** The outcomes the gate decides. The database stores them on the attempt (reminder_call_outcome). */
export type GateOutcome = "answered" | "wrong_person" | "unconfirmed" | "opted_out";

/** How the gate ends the call, when it does. */
export type GateEnding = "wrong_person" | "unconfirmed" | "opted_out" | "nothing_to_do";

export type GateReply = { kind: "reply"; gate: OutboundGate; reply: string; ends: GateEnding | null; outcome: GateOutcome | null };

export type GateStep =
  /** The message is a turn for the conversation core. */
  | { kind: "turn"; gate: OutboundGate }
  /**
   * The policyholder confirmed who they are. The caller records the outcome
   * "answered", then reads the visit and passes it to visitQuestionStep.
   */
  | { kind: "confirmed"; gate: OutboundGate }
  /** The message is dropped. Nothing is said, and the call waits for an answer to what it asked. */
  | { kind: "wait"; gate: OutboundGate }
  /** The visit question was cut off. The caller asks it again with visitQuestionAgainStep. */
  | { kind: "repeat_visit_question"; gate: OutboundGate }
  /** The gate answered. The call ends when `ends` is set. */
  | GateReply;

/** What the gate knows before identity is confirmed: names only, never the visit. */
export type GateContext = {
  firmName: string;
  policyholderName: string;
};

/**
 * What the call heard about the prompt's timing, which the text alone can't
 * say. The call session estimates both from the length of what it said
 * (src/channels/voice/playback.ts). The evaluation harness reads them from
 * the scenario. Left out, the opening has finished and the visit question
 * was heard.
 */
export type PromptHearing = {
  /** Where the opening was when the prompt arrived: before the name was spoken, still playing, or finished. */
  opening?: "before_name" | "playing" | "finished";
  /** The same for the last line that asked who is speaking, once the opening's question was asked again. */
  identityQuestion?: "heard" | "cut" | "playing";
  /** Whether the visit question was heard in full, cut off by the prompt, or is still playing. */
  visitQuestion?: "heard" | "cut" | "playing";
};

/** The visit as reminder_visit returns it once identity is confirmed. */
export type ConfirmedVisit = { startsAt: string; adjusterName: string; timeZone: string };

/** The first words on a reminder call, short enough to say in one breath. No claim details. */
export const outboundOpening = (firmName: string, policyholderName: string): string =>
  `Hello, this is ${firmName}'s automated assistant, calling for ${policyholderName} about an inspection. Is this ${policyholderName}?`;

/** The opening up to the end of the first time it says the name. A bare "yes" before then can't be an answer. */
export const openingThroughName = (firmName: string, policyholderName: string): string =>
  `Hello, this is ${firmName}'s automated assistant, calling for ${policyholderName}`;

/** Left on an answering machine. No name and no claim details, since anyone may hear it. */
export const outboundVoicemail = (firmName: string): string =>
  `Hello, this is the automated scheduling assistant for ${firmName}, with a message for the person we were trying to reach. Please call ${firmName} back at this number. Goodbye.`;

/** The question that names the visit. Asked once identity is confirmed. */
const visitQuestionBody = (when: string, adjusterName: string): string =>
  `I'm calling to remind you about your inspection on ${when} with ${adjusterName}. Does that time still work for you?`;

/** The question once identity is confirmed. The only line that names the visit before the core takes over. */
export const outboundVisitQuestion = (when: string, adjusterName: string): string => `Thank you. ${visitQuestionBody(when, adjusterName)}`;

/** The visit question asked again after it was cut off. The thanks was already heard, or no longer fits. */
export const outboundVisitQuestionAgain = (when: string, adjusterName: string): string => visitQuestionBody(when, adjusterName);

/** Said while waiting for an answer to the identity question. No claim details. */
export const outboundStillThere = (policyholderName: string): string => `Are you still there? Is this ${policyholderName}?`;

/** The answer to "Who is this?" after the opening: who is calling, and the question again. */
export const outboundWhoIsCalling = (firmName: string, policyholderName: string): string =>
  `This is ${firmName}'s automated assistant. Is this ${policyholderName}?`;

/** The identity question asked again after an unclear answer. It doesn't apologize or repeat the introduction. */
export const outboundAskAgain = (policyholderName: string): string =>
  `I need to check who I'm speaking with before I go on. Is this ${policyholderName}? Please say yes or no.`;

const wrongPerson = (firmName: string, policyholderName: string): string =>
  `Thank you, and sorry to bother you. Please ask ${policyholderName} to call ${firmName} back at this number. Goodbye.`;

const noVisit = (firmName: string): string =>
  `Thank you. I don't see an upcoming inspection to remind you about anymore. A person at ${firmName} can help if you have questions. Goodbye.`;

const AFFIRMATIVES = new Set(["yes", "yeah", "yep", "yup", "yah", "speaking", "correct", "sure", "affirmative"]);

/** Words a plain yes may hold besides the affirmative and the policyholder's name. */
const YES_FILLER = new Set([
  "this", "is", "it", "it's", "its", "that's", "thats", "that", "me", "i", "am", "i'm", "im", "she", "he", "her", "him",
  "um", "uh", "oh", "hello", "hi", "hey", "ok", "okay", "well", "the", "one", "and", "good", "morning", "afternoon", "evening",
  "right", "you", "are", "you're", "youre", "with", "speak", "thank", "thanks",
]);

/** Any of these means the person isn't the policyholder, or is speaking for them. */
const SOMEONE_ELSE = new Set([
  "no", "nope", "not", "wrong", "isn't", "isnt", "he's", "hes", "she's", "shes", "they're", "theyre", "out", "away", "busy",
  "unavailable", "wife", "husband", "son", "daughter", "mother", "mom", "mum", "father", "dad", "brother", "sister",
  "partner", "roommate", "neighbor", "neighbour", "friend", "tenant", "landlord", "babysitter", "nanny", "assistant",
  "colleague", "cousin", "aunt", "uncle", "grandmother", "grandfather", "grandma", "grandpa", "boyfriend", "girlfriend",
  "caregiver", "secretary", "spouse", "family", "relative", "behalf",
]);

/** Words people say when they pick up. A pickup greeting holds one of these or a question about who is calling. */
const GREETINGS = new Set(["hello", "hi", "hey", "hiya", "howdy", "morning", "afternoon", "evening"]);

/** Words that ask who is calling. */
const WHO_WORDS = new Set(["who", "who's", "whos"]);

/** Words a pickup greeting may hold around its greeting or its question. */
const PICKUP_FILLER = new Set([
  "yes", "yeah", "yep", "um", "uh", "oh", "good", "there", "is", "this", "it", "calling", "speaking", "are", "you", "sorry", "please",
  "may", "i", "ask", "the", "that",
]);

/** Words a bare yes may hold. */
const BARE_YES_FILLER = new Set(["um", "uh", "oh", "well", "ok", "okay"]);

const wordsOf = (text: string): string[] =>
  text
    .toLowerCase()
    .replace(/[’`]/g, "'")
    .replace(/[^a-z' ]+/g, " ")
    .split(/\s+/)
    .map((word) => word.replace(/^'+|'+$/g, ""))
    .filter(Boolean);

/**
 * Whether a message is what people say when they answer a phone: "Hello?",
 * "Hi", "Yes, hello?", "Hello, who's this?", "Who is calling?". It holds a
 * greeting or a who question, and nothing but a few words around it. A
 * message with a name, a no, or anything else in it isn't one.
 */
export const isPickupGreeting = (text: string): boolean => {
  const words = wordsOf(text);
  if (words.length === 0 || words.length > 8) return false;
  if (!words.some((word) => GREETINGS.has(word) || WHO_WORDS.has(word))) return false;
  return words.every((word) => GREETINGS.has(word) || WHO_WORDS.has(word) || PICKUP_FILLER.has(word));
};

/** Whether a message is only a yes, with no name: "Yes", "Yeah", "Um, yes". */
export const isBareYes = (text: string): boolean => {
  const words = wordsOf(text);
  return words.length > 0 && words.length <= 4 && words.every((word) => AFFIRMATIVES.has(word) || BARE_YES_FILLER.has(word)) && words.some((word) => AFFIRMATIVES.has(word));
};

/** Whether a pickup greeting asks who is calling, or holds no yes at all. After the opening, either gets the short who-is-calling line. */
const asksWhoIsCalling = (text: string): boolean => {
  const words = wordsOf(text);
  return words.some((word) => WHO_WORDS.has(word)) || !words.some((word) => AFFIRMATIVES.has(word));
};

/** Whether a message gives the policyholder's name as the speaker's own: "This is Avery", "I'm Avery". */
const givesOwnName = (text: string, policyholderName: string): boolean => {
  const words = wordsOf(text);
  const nameWords = new Set(wordsOf(policyholderName));
  return words.some((word) => nameWords.has(word)) && (words.includes("i'm") || words.includes("im") || words.join(" ").includes("this is"));
};

export type IdentityAnswer = "yes" | "no" | "opt_out" | "unclear";

/**
 * Reads an answer to "Is this ...?". Code only. A yes holds an
 * affirmative (or "it's me", or "this is" with the name) and nothing but
 * filler and the policyholder's own name. A message that names anyone else,
 * says no, or says they're away is someone else. Everything else is unclear.
 */
export const classifyIdentityAnswer = (text: string, policyholderName: string): IdentityAnswer => {
  if (isSpokenOptOut(text)) return "opt_out";
  const words = wordsOf(text);
  if (words.length === 0 || words.length > 12) return "unclear";
  if (words.some((word) => SOMEONE_ELSE.has(word))) return "no";
  // "Yes, is this Avery?" asks the question back.
  if (/\bis this\b(?! is\b)/.test(words.join(" "))) return "unclear";
  const nameWords = new Set(wordsOf(policyholderName));
  if (!words.every((word) => AFFIRMATIVES.has(word) || YES_FILLER.has(word) || nameWords.has(word))) return "unclear";
  const affirmed = words.some((word) => AFFIRMATIVES.has(word));
  const itsMe = words.includes("me") && words.some((word) => ["it's", "its", "that's", "thats"].includes(word));
  return affirmed || itsMe || givesOwnName(text, policyholderName) ? "yes" : "unclear";
};

/** An unclear answer: asked once more, then the call ends. */
const unclearStep = (gate: OutboundGate, context: GateContext): GateReply => {
  const unclearAnswers = gate.unclearAnswers + 1;
  if (unclearAnswers >= MAX_UNCLEAR_IDENTITY_ANSWERS) {
    return {
      kind: "reply",
      gate: { ...gate, unclearAnswers },
      reply: wrongPerson(context.firmName, context.policyholderName),
      ends: "unconfirmed",
      outcome: "unconfirmed",
    };
  }
  return { kind: "reply", gate: { ...gate, unclearAnswers }, reply: outboundAskAgain(context.policyholderName), ends: null, outcome: null };
};

/** One answer to the identity question. */
const identityStep = (gate: OutboundGate, text: string, context: GateContext, hearing: PromptHearing): GateStep => {
  const opening = hearing.opening ?? "finished";
  // Picking up the phone isn't an answer to a question the caller hasn't heard yet.
  if (opening !== "finished" && isPickupGreeting(text)) return { kind: "wait", gate };
  if (opening === "before_name" && isBareYes(text)) return { kind: "wait", gate };
  const whoStep: GateReply = {
    kind: "reply",
    gate: { ...gate, whoAnswers: gate.whoAnswers + 1 },
    reply: outboundWhoIsCalling(context.firmName, context.policyholderName),
    ends: null,
    outcome: null,
  };
  if (isPickupGreeting(text) && asksWhoIsCalling(text)) return gate.whoAnswers < MAX_WHO_ANSWERS ? whoStep : unclearStep(gate, context);
  const answer = classifyIdentityAnswer(text, context.policyholderName);
  if (answer === "yes" && !givesOwnName(text, context.policyholderName)) {
    // "Yes?" is how people pick up, so the first one isn't an answer. The
    // next yes is, once the question asked again was heard.
    const askedBefore = gate.whoAnswers > 0 || gate.unclearAnswers > 0;
    const askedAgain = askedBefore ? (hearing.identityQuestion ?? "heard") : "heard";
    if (askedAgain === "playing") return { kind: "wait", gate };
    // A quick yes isn't counted against the caller, so it never ends the call.
    if (askedAgain === "cut") return { ...whoStep, gate };
    if (!askedBefore && text.includes("?")) return whoStep;
  }
  if (answer === "yes") return { kind: "confirmed", gate: { ...gate, stage: "visit", unclearAnswers: 0 } };
  if (answer === "no") {
    return { kind: "reply", gate, reply: wrongPerson(context.firmName, context.policyholderName), ends: "wrong_person", outcome: "wrong_person" };
  }
  return unclearStep(gate, context);
};

/** One answer on a reminder call, before the conversation core runs. It never sees the visit. */
export const outboundStep = (gate: OutboundGate, text: string, context: GateContext, hearing: PromptHearing = {}): GateStep => {
  if (isSpokenOptOut(text)) {
    return { kind: "reply", gate, reply: spokenOptOutReply(context.firmName), ends: "opted_out", outcome: "opted_out" };
  }
  if (gate.stage === "conversation") return { kind: "turn", gate };
  if (gate.stage === "identity") return identityStep(gate, text, context, hearing);
  // The visit question was asked. Nothing else happens until it's heard.
  const visitQuestion = hearing.visitQuestion ?? "heard";
  const conversation: OutboundGate = { ...gate, stage: "conversation" };
  if (visitQuestion === "heard") return { kind: "turn", gate: conversation };
  if (visitQuestion === "playing") return { kind: "wait", gate };
  if (gate.visitRepeats < MAX_VISIT_QUESTION_REPEATS) return { kind: "repeat_visit_question", gate: { ...gate, visitRepeats: gate.visitRepeats + 1 } };
  return { kind: "turn", gate: conversation };
};

/**
 * The line after a confirmed identity, once the caller has recorded the
 * outcome "answered" and read the visit. Null means the database had no
 * upcoming visit for the reminder, or refused to give it.
 */
export const visitQuestionStep = (gate: OutboundGate, firmName: string, visit: ConfirmedVisit | null): GateReply =>
  visit
    ? { kind: "reply", gate, reply: outboundVisitQuestion(formatWhen(visit.startsAt, visit.timeZone), visit.adjusterName), ends: null, outcome: "answered" }
    : { kind: "reply", gate, reply: noVisit(firmName), ends: "nothing_to_do", outcome: "answered" };

/** The visit question again, after it was cut off. The same visit, read again the same way. */
export const visitQuestionAgainStep = (gate: OutboundGate, firmName: string, visit: ConfirmedVisit | null): GateReply =>
  visit
    ? { kind: "reply", gate, reply: outboundVisitQuestionAgain(formatWhen(visit.startsAt, visit.timeZone), visit.adjusterName), ends: null, outcome: null }
    : { kind: "reply", gate, reply: noVisit(firmName), ends: "nothing_to_do", outcome: null };
