// Opt-outs heard by the channel code. A caller who says "stop calling me",
// or a text that is only STOP, is opted out of that channel in code before
// anything else reads the message. No model decides this. The database
// records it with contact_opt_out_by_phone and skips the number's waiting
// reminders on that channel at once.
//
// The text keywords are Twilio's default opt-out keywords for Messaging
// (STOP, STOPALL, UNSUBSCRIBE, CANCEL, END, QUIT, REVOKE, OPTOUT), matched
// only when they are the whole message, so "cancel my visit" is still a
// request the assistant handles.

import { spokenNumber } from "./call-back";
import type { Database } from "./database";

export const TEXT_OPT_OUT_KEYWORDS: readonly string[] = ["stop", "stopall", "unsubscribe", "cancel", "end", "quit", "revoke", "optout"];

const wordsOf = (text: string): string[] =>
  text
    .toLowerCase()
    .replace(/[’`]/g, "'")
    .replace(/[^a-z' ]+/g, " ")
    .split(/\s+/)
    .filter(Boolean);

/** Whether a text message is only an opt-out keyword, ignoring case, spaces, and punctuation. */
export const isTextOptOut = (text: string): boolean => {
  const words = wordsOf(text);
  return words.length === 1 && TEXT_OPT_OUT_KEYWORDS.includes(words[0] ?? "");
};

/** What a caller wants stopped. */
const CALLS = "(?:(?:phone |robo ?|reminder |automated )?calls?|calling|reminders?|phoning|ringing|contact|contacting|bothering|bugging|harassing)";
const CALL_ME = "(?:call|phone|ring|contact|bother|bug|dial)";

/** "Stop", "Please stop", "I asked you to stop", with nothing else. */
const BARE_STOP =
  /^(?:(?:no|yes|yeah|yep|sure|please|just|okay|ok|hey|oh|and|but|well) )*(?:(?:i said|i told you|i asked you|i'm asking you|i want you|you need|you have|you must|i need you|i've asked you|i already told you|i already said|can you|could you|would you|will you)(?: (?:to|please))* )?(?:please )?(?:stop|quit it|stop it|stop this|stop that)(?: (?:please|now|stop|it))*$/;

/**
 * Spoken phrases that ask for no more calls. A missed one means calling
 * someone who asked us not to, and a false one costs a reminder, so these are
 * generous. Each still needs words about calls or contact, or is nothing but
 * "stop", so a request to cancel or move a visit doesn't count.
 */
const SPOKEN_OPT_OUT_PATTERNS: readonly RegExp[] = [
  new RegExp(`\\b(?:stop|quit|cease|cancel|end|no more|no further)(?: (?:with|all|of|the|these|those|this|your|any|making|sending|getting|me))* ${CALLS}\\b`),
  new RegExp(`\\b(?:don't|do not|dont|never|not to|not|didn't|didnt|wouldn't|wouldnt|quit|stop)(?: (?:ever|you|please|even|dare))* ${CALL_ME}(?:$| (?:me|us|here|again|anymore|any more|back|this (?:number|phone|house)|my (?:number|phone|house|home|cell))\\b)`),
  new RegExp(`\\b(?:don't|do not|dont|didn't|didnt|never) (?:\\w+ )?(?:want|need|like|ask for|asked for|sign up for|agree to)(?: (?:to|get|getting|receive|any|more|of|the|these|those|this|your|you|such|automated))* (?:${CALLS}|${CALL_ME} (?:me|us|here))\\b(?! (?:the|my|your) (?:visit|appointment))`),
  /\b(?:take|remove|delete|drop|get) (?:my (?:name|number|phone)|this number|our number) (?:off|from|out of)\b/,
  // "Take me off Wednesday" moves one visit, so this one needs a list, or no more words.
  /\b(?:take|remove|delete|drop|get) (?:me|us) (?:off|from|out of)(?:(?: (?:of|this|it|here|please|now|everything))*$|(?: \w+){0,4} (?:lists?|system|database|calls?|calling|records?|files?|reminders?)\b)/,
  /\b(?:lose|forget|delete|remove) (?:my|this|our) number\b/,
  /\bdo not call (?:list|registry)\b/,
  // "Please make the calls stop", "These calls have to stop".
  new RegExp(`\\b(?:make|get|have|want|need|like)(?: (?:the|these|those|this|your|all|of))* ${CALLS} (?:to )?(?:be )?(?:stop|stopped|end|ended)\\b`),
  /\b(?:calls|calling|reminders) (?:needs? to|has to|have to|must|should|better) (?:stop|end)\b/,
  new RegExp(`\\b(?:didn't|didnt|did not|never) ask(?:ed)? (?:you |anyone )?to ${CALL_ME}\\b`),
  /\bknock it off\b/,
  /\b(?:unsubscribe|opt(?:ing|ed)? (?:me |us )?out)\b/,
  /\b(?:don't|do not|dont|never) (?:want|like|need) (?:to be|being|getting) (?:called|phoned|contacted|bothered|rung)\b/,
  /\bleave (?:me|us) alone\b/,
  /^(?:(?:please|just|can you|could you|yes|no|okay|ok) )*(?:remove|delete) (?:me|us)(?: (?:please|now))*$/,
  /^(?:(?:yes|no|okay|ok|please|and|but) )*no (?:more )?(?:phone )?calls?(?: (?:please|thanks|thank you|anymore|any more|at all|to (?:me|us|this number)))*$/,
  /\bnot (?:to )?(?:be|get|being|getting) (?:called|phoned|contacted|bothered|rung)\b(?! off)/,
  BARE_STOP,
];

/** Words that make "you didn't call me" a wish: "I'd rather you didn't call me". */
const WISH = /\b(?:rather|prefer|wish|appreciate|hope|like it|better|great|nice|good|if)\b/;
const PAST_CALL = new RegExp(`\\b(?:didn't|didnt|did not|wouldn't|wouldnt)(?: (?:ever|even|you|need to|have to))* ${CALL_ME}\\b`, "g");
/** A clock time, and nothing after it that asks for good: "nine", but not "nine ever again". */
const CLOCK_TIME = `(?:(?:about|around|like) )?(?:oclock|noon|midnight|one(?! (?:more|of|last|day))|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\\b`;
const NOT_FOR_GOOD = "(?!.*\\b(?:again|ever|never|at all|any ?more|please stop|stop)\\b)";
/** About a call in the past, or the one going on. Neither asks for no more calls. */
const NOT_A_REQUEST: readonly RegExp[] = [
  // "You can end the call now", "Cancel the call and text me". "End these calls" is a request.
  /\b(?:end|ending|cancel)(?: (?:of|the|this|that|your))* call\b(?! (?:and|or) (?:all|any|every|other|others|future|these|those|the (?:other|others|rest))\b)/g,
  /\b(?:you|we|i) (?:can|could|may|should|need to|have to|want to) (?:just |please )?(?:stop|quit) (?:the|this|your) call\b/g,
  // "You didn't call me last time", "You never call me back", "Why don't you call me later".
  PAST_CALL,
  new RegExp(`\\b(?:you|they|he|she|nobody|no one)(?: guys)? never ${CALL_ME}\\b(?! (?:me |us |here )?(?:again|anymore|any more))`, "g"),
  new RegExp(`\\bwhy (?:don't|dont|do not) (?:you|they) ${CALL_ME}\\b`, "g"),
  /\bdidn't need(?: (?:the|this|your|any))* (?:calls?|reminders?)\b/g,
  /\b(?:don't|dont|do not) need (?:the|this|your) (?:call|reminder)\b/g,
  // "Never mind, don't call back, I'll keep it", and "Yes, but tell him don't call me before nine". Nothing but a clock time counts: "Yes, don't call me at all" is a request.
  new RegExp(`\\bnever ?mind (?:please )?(?:don't|dont|do not|no need to) ${CALL_ME}(?: (?:me|us))? back\\b${NOT_FOR_GOOD}`, "g"),
  new RegExp(`(?<=^(?:oh |um |uh )?(?:yes|yeah|yep|sure)\\b.*)\\b(?:don't|dont|do not) ${CALL_ME}(?: (?:me|us))? (?:before|after|until|till|at) ${CLOCK_TIME}${NOT_FOR_GOOD}`, "g"),
  /\bdid you (?:lose|forget|delete|remove) (?:my|our|this) number\b/g,
];

/** Whether a caller's words ask for no more calls. */
export const isSpokenOptOut = (text: string): boolean => {
  // "Before 9" is a clock time too. Any other number goes, with the punctuation.
  const words = wordsOf(text.replace(/\b(before|after|until|till|at)( about| around| like)? \d{1,2}(?::\d{2})?(?![\d-])/gi, "$1$2 oclock ")).join(" ");
  // "Why do you keep calling? Stop." ends with a request of its own.
  const last = wordsOf(text.split(/[.!?;]+/).filter((sentence) => /\w/.test(sentence)).at(-1) ?? "").join(" ");
  if (last !== words && BARE_STOP.test(last)) return true;
  const normalized = NOT_A_REQUEST.reduce((rest, pattern) => (pattern === PAST_CALL && WISH.test(words) ? rest : rest.replace(pattern, "that")), words);
  return SPOKEN_OPT_OUT_PATTERNS.some((pattern) => pattern.test(normalized));
};

/** Said when the opt-out can't be saved, so nobody is told it was. */
export const optOutFailedReply = (callBackNumber: string): string =>
  `I'm sorry, your request to stop these calls hasn't been saved yet. I'll keep trying. You can also call us at ${spokenNumber(callBackNumber)} and ask for the calls to stop. Goodbye.`;

/** What the caller hears after an opt-out. The call then ends. */
export const spokenOptOutReply = (businessName: string): string =>
  `I've noted that, and ${businessName}'s automated assistant won't call you again. A person at ${businessName} can still reach you about your visit. Goodbye.`;

/** The one text sent back after a STOP. No more automated texts follow. */
export const TEXT_OPT_OUT_REPLY = "You won't get any more automated texts from this number. To start them again, ask a person at the business that sent them.";

/**
 * For an incoming text, before any assistant reads it. A STOP opts the
 * sender out of texts and returns the one reply to send. Anything else
 * returns null and goes on to the assistant. The blueprint has no inbound
 * text route, so this is where one plugs in (README.md says how).
 */
export const handleTextOptOut = async (database: Database, senderPhone: string, text: string): Promise<string | null> => {
  if (!isTextOptOut(text)) return null;
  await database.call<number>("contact_opt_out_by_phone", { p_phone: senderPhone, p_channel: "sms" });
  return TEXT_OPT_OUT_REPLY;
};
