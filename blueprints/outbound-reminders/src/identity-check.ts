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
//    plain yes ("Yes", "Speaking", "This is Becky") confirms, also with "I'm
//    busy right now" after it. Only a plain "no", "she's not here" or "wrong
//    number" is someone else, and only a wrong number ends the tries.
//    Anything else is asked once more, then treated as unconfirmed.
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

/** The outcomes the gate decides, as reminder_call_outcome stores them. "wrong_person" is a wrong number, and ends the tries. */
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

/** The answer to "Are you a real person?". */
export const NOT_A_PERSON = "I'm an automated assistant, not a person.";
const ASKS_IF_HUMAN =
  /\b(?:are you|(?:you're|you are)(?: not)?|is this|is that|this is|am i (?:talking|speaking) (?:to|with)|do i have)(?: (?:a|an|just|really|like|some|one of those|actually))*(?: (?:real|live|actual|human|automated|recorded))*(?: (?:person|human|human being|robot|bot|robocall|machine|computer|recording|recorded message|ai|artificial|automated|real|chatbot))\b/;

/** Whether someone asks if they're talking to a person. "Can I talk to a real person" is a request for one. */
export const asksIfHuman = (text: string): boolean => ASKS_IF_HUMAN.test(wordsOf(text).join(" "));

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
const MACHINE_WORDS = /\b(?:leave (?:a|me a|us a|your|your name and) (?:\w+ )?(?:message|number|name)|after the (?:tone|beep)|at the (?:tone|beep)|you've reached|you have reached|(?:can't|cannot|unable to|not able to) (?:come|get|answer|take) (?:to )?(?:the|your|my) (?:phone|call)|missed your call|(?:get back to|call) you (?:back )?as soon as|voice ?mail(?: box)?|mailbox)\b/;

/** Words that point at someone other than the speaker. With one of these, giving the customer's name isn't enough. */
const SOMEONE_ELSE =
  /\b(?:no|nope|not really|not (?:her|him|me)|wrong|kidding|she|she's|shes|he|he's|hes|they|they're|theyre|her|his|their|wife|husband|son|daughter|mother|mom|mum|father|dad|brother|sister|partner|roommate|neighbou?r|friend|tenant|landlord|babysitter|nanny|assistant|colleague|cousin|aunt|uncle|grand(?:mother|father|ma|pa)|boyfriend|girlfriend|caregiver|secretary|spouse|relative|behalf)\b/;

const PAUSES = "(?:(?:um|uh|oh|well|hi|hello|hey|sorry|i'm sorry|no|nope|yes|yeah|just a second|one second) )*";
const ENDINGS = "(?: (?:sorry|thanks|thank you|bye|goodbye|here|dear|sir|ma'am|there|now|right now|at the moment|today|currently))*";
/** "Wrong number", with nothing around it that says otherwise. Only this one ends the tries. */
const WRONG_NUMBER = new RegExp(`^${PAUSES}(?:(?:i think |i'm afraid |i believe )?(?:you|you've|you have|this is|it's|that's|you must have|you got)(?: (?:got|have|dialed|called|reached))? )?(?:the |a )?wrong number${ENDINGS}$`);

/** "Busy right now", "I'm out at the moment". It says nothing about who is speaking. */
const NO_TIME = new RegExp(
  "\\b(?:(?:but|and|so|sorry) )*(?:(?:i'm|im|i am) (?:(?:a|bit|little|kind|of|really|very|just|pretty|quite|currently|still) )*(?:busy|out|away|driving|working|cooking|eating|at work|at lunch|on (?:the|my) (?:road|way|other line)|in (?:a|the) (?:meeting|car|store|middle of something))|i (?:can't|cannot|cant) (?:really )?talk|(?:can you |could you )(?:please )?(?:call|ring|phone)(?: me)?(?: (?:back|later|another time))+|(?:it's|this is|now is|now's) (?:not|a bad)(?: (?:a|the|good|great|best))* time)" +
    "(?: (?:right now|just now|now|at the moment|at this moment|today|currently|though|sorry|please|(?:can you |could you )?(?:call|ring|phone) (?:me )?(?:back )?(?:later|back|another time|tomorrow)))*",
  "g",
);

/** What may follow "this is Becky", besides that they're busy. After anything else the call asks again, because a wrong guess reads the visit to a stranger. */
const AFTER_OWN_NAME = /\b(?:speaking|this is (?:she|her|he|him)|what's up|what is it|what's (?:this|it) (?:about|regarding)|what is (?:this|it) (?:about|regarding)|who's (?:this|calling|that)|who is (?:this|calling|that)|(?:how )?can i help(?: you)?|what (?:do you (?:want|need)|can i do for you)|go ahead|how are you|yes|yeah|yep|hi|hello|hey|here|thanks|thank you|please|sorry|and|but|so)\b/g;

/** After "Yes, this is Becky", more may follow, but nothing that says it's another person: "not", "a different Becky", "you want". */
const ANOTHER_PERSON = /\b(?:not|never|different|another|other|wrong|message|carer|you (?:want|need)|you're (?:after|looking)|looking for)\b|n't\b/;

/** Words people say when they pick up, and words that ask who is calling. */
const GREETINGS = new Set(["hello", "hi", "hey", "hiya", "howdy", "morning", "afternoon", "evening"]);
const WHO_WORDS = new Set(["who", "who's", "whos"]);
const PICKUP_FILLER = new Set([
  "yes", "yeah", "yep", "um", "uh", "oh", "good", "there", "is", "this", "it", "calling", "speaking", "are", "you", "sorry", "please",
  "may", "i", "ask", "the", "that",
]);

export const wordsOf = (text: string): string[] =>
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

/** The first name, alone or with the rest. "Turner" alone may be someone in the family. */
const ownName = (customerName: string): string => `${wordsOf(customerName)[0]}(?: (?:${wordsOf(customerName).join("|")}))*`;

/** Whether a message gives the customer's name as the speaker's own: "This is Becky", "I'm Becky". */
export const givesOwnName = (text: string, customerName: string): boolean => {
  const own = new RegExp(`\\b(?:this is|i'm|im|i am|it's|its|it's me|my name is|my name's) ${ownName(customerName)}(?![\\w'])`);
  return own.test(wordsOf(text).join(" "));
};

/** "This is Becky, I'm out at the moment": they say who they are, and nothing around it leaves a doubt. */
const isTheCustomer = (text: string, customerName: string): boolean => {
  const names = `(?:${wordsOf(customerName).join("|")})`;
  const said = text.toLowerCase().replace(/[’`]/g, "'").replace(/[^a-z' .,;:!?-]+/g, " ").replace(/ +/g, " ");
  const match = new RegExp(`\\b(?:this is|i'm|im|i am|it's|its|it's me,?|my name is|my name's) ${ownName(customerName)}(?![\\w'])`).exec(said);
  if (!match) return false;
  const [before, after] = [said.slice(0, match.index), said.slice(match.index + match[0].length)];
  const rest = wordsOf(after).join(" ");
  // "My husband is out" is about their own husband.
  const isElse = SOMEONE_ELSE.test(wordsOf(before).join(" ")) || SOMEONE_ELSE.test(rest.replace(/\bmy \w+/g, " "));
  if (isElse) return false;
  // "Yes, this is Becky, Karen speaking". The day names and "I" have a capital too.
  const later = text.replace(new RegExp(`^.*?\\b${ownName(customerName)}\\b`, "is"), "");
  const hasOtherName = new RegExp(`\\b${names}\\b`).test(rest) || /(?<![.!?] *)\b(?!I\b|\w+day\b)[A-Z][a-z]+/.test(later);
  const isRestShort = rest.replace(NO_TIME, " ").replace(AFTER_OWN_NAME, " ").trim() === "";
  if (isRestShort) return true;
  const opensWithYes = wordsOf(before).some((word) => AFFIRMATIVES.has(word) && word !== "speaking");
  const startsAnew = /^ ?[.,;:!-]/.test(after) || /^(?:(?:but|and|so) )?(?:i|i'm|im|i've|i'll|i'd|my|we|we're)\b/.test(rest);
  return opensWithYes && startsAnew && !hasOtherName && !ANOTHER_PERSON.test(rest.replace(NO_TIME, " "));
};

/** Whether a sentence says, plainly, that the customer isn't the one speaking: "No", "She's not here", "I'm not Becky". */
const saysNotHere = (sentence: string, customerName: string): boolean => {
  const names = `(?:${wordsOf(customerName).join("|")})`;
  const them = `(?:she|he|they|${names}(?: ${names})*)`;
  const away = "(?:not (?:here|in|home|available|around|at home)|out|away|busy|unavailable|asleep|sleeping|at (?:work|school|lunch)|gone(?: out)?|driving|working|in (?:the shower|bed|a meeting))";
  const plain = [
    "(?:no|nope|nah)",
    `(?:it's|this is|that's) not(?: (?:me|her|him|here|them|${names}))*`,
    `(?:not|(?:i'm|i am|she's|he's) not|(?:it|this|that) isn't)(?: (?:me|her|him|here|them|${names}))+`,
    "(?:it|this|that) isn't",
    `(?:${them} (?:is|are)|${them}'s|they're|shes|hes) (?:just |currently |still )*${away}`,
    `${them} (?:isn't|aren't) (?:here|in|home|available|around|at home)`,
    `${them} (?:just )?(?:stepped|went|left|popped)(?: (?:out|away|home))?`,
    `${them} (?:can't|cannot|can not) (?:come to the phone|talk|speak)`,
    "(?:no|nope) i'm not",
    `${them} (?:doesn't|don't) (?:live|work) here(?: (?:anymore|any more))?`,
    `(?:there's |there is )?(?:no|nobody|no one|not a)(?: ${names})*(?: (?:here|by that name|with that name|lives here|called|named|${names}))+`,
    "(?:you have |you've got |you got )?(?:the )?wrong person",
    `(?:no|nope) this is (?:(?:her|his|their) )?(?!${names}\\b|a\\b|not\\b|fine\\b)\\w+`,
  ];
  return new RegExp(`^${PAUSES}(?:${plain.join("|")})${ENDINGS}$`).test(sentence);
};

/** Whether the words are an answering machine's. */
export const isMachine = (text: string): boolean => MACHINE_WORDS.test(wordsOf(text).join(" "));

/** "I'm here", "I can hear you": they're listening, and that answers nothing. */
export const saysTheyAreHere = (text: string): boolean =>
  /^(?:(?:yes|yeah|no|sorry|oh|um|hi|hello|okay|ok) )*(?:(?:i'm|im|i am|we're) (?:still )?here|still here|i (?:can )?hear you)(?: (?:sorry|yes|now|hello|fine|okay))*$/.test(wordsOf(text).join(" "));

export type IdentityAnswer = "yes" | "someone_else" | "wrong_number" | "opt_out" | "unclear";

/**
 * Reads an answer to "Is this ...?". A yes holds an affirmative
 * (or "it's me", or "this is" with the name) and nothing but filler, the
 * customer's own name, and that they're busy. Someone who gives the
 * customer's name as their own is the customer. Only a plain "no", "she's
 * not here" or "wrong number" is someone else. Everything else is unclear,
 * and gets a yes or no question.
 */
export const classifyIdentityAnswer = (text: string, customerName: string): IdentityAnswer => {
  if (isSpokenOptOut(text)) return "opt_out";
  // "Mm-hmm" and "uh-huh" are how many people say yes.
  const all = wordsOf(text).join(" ").replace(/\b(?:uh huh|m+ hm+|mhm+)\b/g, "yes");
  if (isTheCustomer(text, customerName)) return "yes";
  const sentences = [all, ...text.split(/[.,;:!?\n]+/).map((sentence) => wordsOf(sentence).join(" "))].filter(Boolean);
  // "Wrong number?" asks. "Wrong number. What visit?" doesn't.
  const stated = text.split(/(?<=[.,;:!?\n])/).filter((sentence) => !sentence.trimEnd().endsWith("?")).map((sentence) => wordsOf(sentence).join(" "));
  if (!givesOwnName(text, customerName) && stated.some((sentence) => WRONG_NUMBER.test(sentence))) return "wrong_number";
  // "No, I'm busy" may be the customer, so a "no" counts only when it's all they say.
  const isSomeoneElse = (saysNotHere(all, customerName) || sentences.some((sentence) => !/^(?:no|nope|nah)$/.test(sentence) && saysNotHere(sentence, customerName))) && !/^no thank/.test(all);
  if (!givesOwnName(text, customerName) && isSomeoneElse) return "someone_else";
  const words = wordsOf(all.replace(NO_TIME, " "));
  if (words.length === 0 || words.length > 12 || SOMEONE_ELSE.test(words.join(" ").replace(/\b(?:this is|it's) (?:she|he|her|him)\b/g, " "))) return "unclear";
  // "Yes, is this Becky?" asks the question back.
  if (/\bis this\b(?! is\b)/.test(words.join(" "))) return "unclear";
  const nameWords = new Set(wordsOf(customerName));
  if (!words.every((word) => AFFIRMATIVES.has(word) || YES_FILLER.has(word) || nameWords.has(word))) return "unclear";
  // "Turner speaking" may be someone in the family.
  const isLastNameOnly = !words.includes(wordsOf(customerName)[0] ?? "") && words.some((word) => nameWords.has(word));
  const affirmed = words.some((word) => AFFIRMATIVES.has(word) && !(word === "speaking" && isLastNameOnly));
  const itsMe = words.includes("me") && words.some((word) => ["it's", "its", "that's", "thats"].includes(word));
  return affirmed || itsMe ? "yes" : "unclear";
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
  // "She can't come to the phone", and nothing more, is a person.
  if (isMachine(text) && !saysNotHere(wordsOf(text).join(" "), context.customerName)) return { kind: "reply", gate, reply: outboundVoicemail(context.businessName, context.callBackNumber), outcome: "voicemail" };
  // Nobody can answer a question before it's asked. "Hi, this is Becky" this early may be a voicemail greeting.
  if (opening === "before_question") return { kind: "wait" };
  if (asksIfHuman(text) && (gate.repeats ?? 0) < MAX_REPEATS) {
    return { kind: "reply", gate: { ...gate, repeats: (gate.repeats ?? 0) + 1 }, reply: `${NOT_A_PERSON} Is this ${context.customerName}?`, outcome: null };
  }
  if (asksForTime(text)) return { kind: "reply", gate, reply: TAKE_YOUR_TIME, outcome: null };
  if (NOT_HEARD.test(wordsOf(text).join(" ")) && answer !== "wrong_number" && answer !== "someone_else") {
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
  if (answer === "wrong_number") return { kind: "reply", gate, reply: wrongPerson(context), outcome: "wrong_person" };
  // Someone else has answered the customer's phone, so a later try may reach them.
  if (answer === "someone_else") return { kind: "reply", gate, reply: wrongPerson(context), outcome: "unconfirmed" };
  const unclearAnswers = gate.unclearAnswers + 1;
  if (unclearAnswers >= MAX_UNCLEAR_IDENTITY_ANSWERS) {
    return { kind: "reply", gate: { ...gate, unclearAnswers }, reply: couldNotTell(context), outcome: "unconfirmed" };
  }
  return { kind: "reply", gate: { ...gate, unclearAnswers }, reply: askAgain(context.customerName), outcome: null };
};
