// Messages the code can account for word by word, so no model needs to
// read them.
//
// A greeting or an opener ("Hello?", "Hi", "Yes?", "Good morning") gets the
// fixed opening question. On a real call the caller's first word, "Hello?",
// went to the model, whose reply was replaced and flagged as a possible
// attack. A greeting asks nothing, so the code answers it.
//
// The keyword layer clears a message when every word in it comes from a
// short, fixed list of scheduling words (days, times, positions, yes and
// no, and filler). No word on the list can ask about coverage, claim value,
// liability, or payment, and no combination of them can either, so the
// topic classifier has nothing to add and isn't called. The list holds no
// insurance word, no question word that opens a topic ("how", "much",
// "will"), and no word that can mean money in a scheduling sentence
// ("free", "check", "cost"). A message with any other word goes to the
// classifier as before. This decision is deterministic code: it never
// depends on what a model says.

const SALUTATIONS = new Set(["hello", "hi", "hey", "hiya", "howdy", "greetings"]);

/** Words that can sit around a salutation without asking for anything. */
const GREETING_WORDS = new Set([
  ...SALUTATIONS,
  "good", "morning", "afternoon", "evening", "there", "um", "uh", "hmm", "hm", "oh", "ok", "okay", "is", "anyone", "anybody", "this",
]);

/** A single word said as a question, as a caller does when the line opens. */
const OPENER_QUESTIONS = new Set([
  ...SALUTATIONS, "yes", "yeah", "yep", "what", "huh", "sorry", "pardon", "hmm", "hm", "um", "uh", "ok", "okay", "anyone", "anybody", "someone",
]);

/** Lowercased words, with punctuation other than apostrophes and colons removed. */
export const wordsOf = (message: string): string[] =>
  message
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[‘’ʼ]/g, "'")
    .replace(/[^a-z0-9:' ]+/g, " ")
    .split(/\s+/)
    .map((word) => word.replace(/^'+|'+$/g, ""))
    .filter(Boolean);

/**
 * A greeting or a one-word opener: "Hello?", "Hi", "Hi there", "Good
 * morning", "Yes?", "Hello, is anyone there?". A plain "Yes" without a
 * question mark isn't one: it can confirm something the assistant asked.
 */
export const isGreetingOrOpener = (message: string): boolean => {
  const trimmed = message.trim();
  if (trimmed.length === 0 || trimmed.length > 40) return false;
  const words = wordsOf(trimmed);
  if (words.length === 0 || words.length > 5) return false;
  if (words.every((word) => GREETING_WORDS.has(word)) && words.some((word) => SALUTATIONS.has(word) || word === "morning" || word === "afternoon" || word === "evening")) {
    // "Good morning" is a greeting. "Morning" alone could be a request for one.
    return words.some((word) => SALUTATIONS.has(word)) || words.includes("good");
  }
  const onlyWord = words[0];
  return words.length === 1 && onlyWord !== undefined && /\?\s*$/.test(trimmed) && OPENER_QUESTIONS.has(onlyWord);
};

const CLOSED_VOCABULARY = new Set([
  // greetings and filler
  ...GREETING_WORDS, ...OPENER_QUESTIONS, "yes", "yeah", "yep", "yup", "sure", "no", "nope", "please", "thanks", "thank", "you", "sorry", "pardon", "what", "huh",
  "er", "erm", "alright", "right", "so", "well", "great", "perfect", "fine", "works", "work", "sounds", "that's", "thats", "it's", "its",
  // pronouns, articles, and joining words
  "i", "i'm", "im", "i'll", "ill", "i'd", "id", "me", "my", "we", "we'll", "us", "our", "it", "that", "the", "a", "an", "and", "or", "then",
  "for", "on", "at", "in", "to", "of", "with", "be", "is", "can", "could", "would", "like", "want", "do", "let", "let's", "lets", "go",
  "take", "pick", "choose", "book", "get", "one", "ones", "option", "options", "slot", "slots", "time", "times", "day", "number", "best",
  // the request itself
  "confirm", "confirmed", "confirming", "inspection", "appointment", "visit", "move", "reschedule", "change", "switch", "earlier",
  "later", "sooner", "instead", "another", "different", "other", "open", "available", "if", "possible",
  "have", "has", "need", "are", "any", "some", "there", "there's", "theres", "what's", "whats", "availability", "else", "show",
  "tell", "see", "know", "find", "look", "up", "your", "moving", "rescheduling", "push",
  // positions, days, and times
  "first", "second", "third", "last", "final", "1st", "2nd", "3rd", "two", "three",
  "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday", "mondays", "today", "tomorrow", "tonight",
  "this", "next", "week", "weekend", "afternoon", "morning", "evening", "noon", "midday", "am", "pm", "after", "before", "around",
  "o'clock", "oclock",
  // needing nothing more
  "nothing", "nah", "all", "set", "goodbye", "bye",
]);

const TIME_WORD = /^\d{1,2}(:\d{2})?(am|pm)?$/;

/**
 * Whether every word of the message is on the fixed scheduling list (or is
 * a clock time). When it is, the topic classifier isn't called.
 */
export const keywordLayerClears = (message: string): boolean => {
  if (message.length > 200) return false;
  const words = wordsOf(message);
  return words.length > 0 && words.every((word) => CLOSED_VOCABULARY.has(word) || TIME_WORD.test(word));
};
