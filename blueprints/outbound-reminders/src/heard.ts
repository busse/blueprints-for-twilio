// How much of a line the customer had heard when they answered it.
//
// When someone talks over the assistant, Twilio Conversation Relay stops the
// line and sends an interrupt message with the words spoken until then
// (utteranceUntilInterrupt). Twilio doesn't say whether the words start at
// the beginning of the line, or that the message arrives before the
// customer's answer. So the words are looked for anywhere in the line, a
// report that isn't about the line is ignored, and the call waits a moment
// for one that may be late (call-session.ts). With no report, the time since
// the line was sent gives a careful estimate.

/** A line the call said, when it was sent, and the words an interrupt said were heard of it. */
export type SaidLine = { text: string; saidAtMilliseconds: number; reported: string | null };

/** How many letters of a line were heard, and whether an interrupt said so. */
export type HeardLine = { line: string; letters: number; isReported: boolean };

/** The slowest rate a line is likely to be spoken. A line that may have been slower isn't taken as heard. */
export const SLOWEST_MS_PER_CHARACTER = 90;

/** No voice says a line faster than this. After "Please say yes or no", a yes later than this counts. */
export const ANY_SPEED_MS_PER_CHARACTER = 35;

/** How much longer than its length a phone number takes, since each digit is a word of its own. */
const EXTRA_MS_PER_SPOKEN_DIGIT = 350;

/** An ordinary rate, for how long to wait before the call speaks again. */
const USUAL_MS_PER_CHARACTER = 75;

const timeAt = (line: string, millisecondsPerCharacter: number): number => [...line].length * millisecondsPerCharacter + (line.match(/(?<![\w:])\d(?![\w:])/g) ?? []).length * EXTRA_MS_PER_SPOKEN_DIGIT;

/** The longest a line is likely to take to say. */
export const timeToSay = (line: string): number => timeAt(line, SLOWEST_MS_PER_CHARACTER);
export const usualTimeToSay = (line: string): number => timeAt(line, USUAL_MS_PER_CHARACTER);

/** Starts a short question that a plain yes or no answers, once an ordinary yes came too early. */
export const YES_OR_NO = "Please say yes or no.";

/** Letters and digits only, since a report can space or punctuate a line in its own way. */
export const lettersOf = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]/g, "");

/** For a line nobody can cut off, such as a text message. */
export const heardInFull = (line: string): HeardLine => ({ line, letters: Infinity, isReported: false });

/** Whether an interrupt's words are in this line. A late report can be about the line before it. */
export const isReportAbout = (line: string, reported: string): boolean => lettersOf(line).includes(lettersOf(reported));

/** An unhurried rate to say an answer, and the time speech recognition takes to finish it. */
const ANSWER_MS_PER_CHARACTER = 90;
const RECOGNITION_MILLISECONDS = 700;

/** About when the customer began an answer that has just arrived. What was heard counts up to then, not to when their words arrived. */
export const startedAnswering = (message: string, nowMilliseconds: number): number => nowMilliseconds - [...message].length * ANSWER_MS_PER_CHARACTER - RECOGNITION_MILLISECONDS;

/** Whether an answer may have cut the line off, so that a report about it may still come. */
export const mayHaveCutOff = (said: SaidLine, message: string, nowMilliseconds: number): boolean =>
  said.reported === null && startedAnswering(message, nowMilliseconds) - said.saidAtMilliseconds < [...said.text].length * SLOWEST_MS_PER_CHARACTER;

/** What was heard of a line when an answer to it arrived. A faster rate counts more of an unreported line as heard. */
export const whatWasHeard = (said: SaidLine, message: string, nowMilliseconds: number, millisecondsPerCharacter = said.text.includes("say yes or no") ? ANY_SPEED_MS_PER_CHARACTER : SLOWEST_MS_PER_CHARACTER): HeardLine => {
  if (said.reported !== null) {
    const reported = lettersOf(said.reported);
    return { line: said.text, letters: Math.max(0, lettersOf(said.text).indexOf(reported)) + reported.length, isReported: true };
  }
  const characters = Math.max(0, Math.floor((startedAnswering(message, nowMilliseconds) - said.saidAtMilliseconds) / millisecondsPerCharacter));
  return { line: said.text, letters: lettersOf([...said.text].slice(0, characters).join("")).length, isReported: false };
};

/** How many letters into the line a phrase ends, or null when the line doesn't hold it. */
export const lettersUpTo = (line: string, phrase: string): number | null => {
  const start = line.indexOf(phrase);
  return start === -1 ? null : lettersOf(line.slice(0, start + phrase.length)).length;
};

/** An interrupt can cut "1:00pm" down to "1", and "1:30pm" down to "1:30". */
const lostLetters = (phrase: string): number => (/\d:00[ap]m$/.test(phrase) ? "00pm".length : /\d[ap]m$/.test(phrase) ? "pm".length : 0);

/** Whether a phrase in the line was heard to its end. */
export const hasHeard = (heard: HeardLine, phrase: string): boolean => {
  const end = lettersUpTo(heard.line, phrase);
  return end !== null && heard.letters >= end - lostLetters(phrase);
};
