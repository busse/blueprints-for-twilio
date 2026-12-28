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

/**
 * Spoken phrases that ask for no more calls. Each needs the caller's own
 * words about calling or contact, so "stop" in "can you stop by Tuesday"
 * doesn't count, and neither does a plain "no".
 */
const SPOKEN_OPT_OUT_PATTERNS: readonly RegExp[] = [
  /\b(stop|quit|cease) (calling|phoning|ringing|contacting|bothering)\b/,
  /\b(don't|do not|dont|never) (call|phone|ring|contact) (me|us|this number|here)\b/,
  /\bno (more|further) (calls|phone calls|reminders)\b/,
  /\b(take|remove|delete|drop) (me|my number|this number) (off|from)\b/,
  /\bdo not call list\b/,
  /\b(unsubscribe|opt me out|opt out)\b/,
];

/** Whether a caller's words ask for no more calls. */
export const isSpokenOptOut = (text: string): boolean => {
  const normalized = wordsOf(text).join(" ");
  return SPOKEN_OPT_OUT_PATTERNS.some((pattern) => pattern.test(normalized));
};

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
