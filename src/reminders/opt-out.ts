// Opt-outs heard by the channel code. A caller who says "stop calling me",
// or a text that is only STOP, is opted out of that channel in code before
// any turn runs. No model decides this, and the conversation core never
// sees the message. The database records it with contact_opt_out_by_phone
// and skips the number's waiting reminders on that channel at once.
//
// The text keywords are Twilio's default opt-out keywords for Messaging
// (STOP, STOPALL, UNSUBSCRIBE, CANCEL, END, QUIT, REVOKE, OPTOUT), matched
// only when they are the whole message, so "cancel my inspection" is still
// a request the assistant handles. A text that is only CANCEL is an
// opt-out, as it is for Twilio.

/** Twilio's default opt-out keywords, read as a whole message. */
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
  /\b(put me on|add me to) (your|the) do not call list\b/,
  /\bdo not call list\b/,
  /\b(unsubscribe|opt me out|opt out)\b/,
];

/** Whether a caller's words ask for no more calls. */
export const isSpokenOptOut = (text: string): boolean => {
  const normalized = wordsOf(text).join(" ");
  return SPOKEN_OPT_OUT_PATTERNS.some((pattern) => pattern.test(normalized));
};

/** What the caller hears after an opt-out. The call then ends. */
export const spokenOptOutReply = (firmName: string): string =>
  `I've noted that, and ${firmName}'s automated assistant won't call you again. A person at ${firmName} can still reach you about your claim. Goodbye.`;

/** The one text sent back after a STOP. No more automated texts follow. */
export const TEXT_OPT_OUT_REPLY =
  "You won't get any more automated texts from this number. To start them again, ask a person at the firm handling your claim.";
