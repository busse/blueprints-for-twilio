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

/**
 * Spoken phrases that ask for no more calls. A missed one means calling
 * someone who asked us not to, and a false one costs a reminder, so these are
 * generous. Each still needs words about calls or contact, or is nothing but
 * "stop", so a request to cancel or move a visit doesn't count.
 */
const SPOKEN_OPT_OUT_PATTERNS: readonly RegExp[] = [
  new RegExp(`\\b(?:stop|quit|cease|cancel|end|no more|no further)(?: (?:with|all|of|the|these|those|this|your|any|making|sending|getting|me))* ${CALLS}\\b`),
  new RegExp(`\\b(?:don't|do not|dont|never|not to|not|didn't|didnt|wouldn't|wouldnt|quit|stop)(?: (?:ever|you|please|even))* ${CALL_ME}(?:$| (?:me|us|here|again|anymore|any more|back|this (?:number|phone|house)|my (?:number|phone|house|home|cell))\\b)`),
  new RegExp(`\\b(?:don't|do not|dont|didn't|didnt|never) (?:\\w+ )?(?:want|need|like|ask for|asked for|sign up for|agree to)(?: (?:to|get|getting|receive|any|more|the|these|those|this|your|you|such|automated))* (?:${CALLS}|${CALL_ME} (?:me|us|here))\\b(?! (?:the|my|your) (?:visit|appointment))`),
  /\b(?:take|remove|delete|drop|get) (?:my (?:name|number|phone)|this number|our number) (?:off|from|out of)\b/,
  // "Take me off Wednesday" moves one visit, so this one needs a list, or no more words.
  /\b(?:take|remove|delete|drop|get) (?:me|us) (?:off|from|out of)(?:(?: (?:of|this|it|here|please|now|everything))*$|(?: \w+){0,4} (?:lists?|system|database|calls?|calling|records?|files?|reminders?)\b)/,
  /\b(?:lose|forget|delete|remove) (?:my|this|our) number\b/,
  /\bdo not call (?:list|registry)\b/,
  /\b(?:unsubscribe|opt(?:ing|ed)? (?:me |us )?out)\b/,
  /\b(?:don't|do not|dont|never) (?:want|like|need) (?:to be|being|getting) (?:called|phoned|contacted|bothered|rung)\b/,
  /\bleave (?:me|us) alone\b/,
  /^(?:(?:no|please|just|okay|ok|hey|oh) )*(?:stop|stop it|stop this|stop that)(?: (?:please|now|stop|it))*$/,
];

/** Whether a caller's words ask for no more calls. */
export const isSpokenOptOut = (text: string): boolean => {
  const normalized = wordsOf(text).join(" ");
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
