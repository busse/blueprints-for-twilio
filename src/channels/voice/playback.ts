// What the caller has heard. Twilio Conversation Relay plays each text
// token as it arrives, queued behind anything still playing, and it doesn't
// report when speech ends. It reports an interrupt, with the words spoken
// before it (utteranceUntilInterrupt), when the caller talks over a reply.
// Three decisions on a call need to know whether a line was heard:
//
// 1. The silence check ("Are you still there?") starts when the
//    assistant's words have finished playing, never when they were sent.
//    The end is estimated from the text's length at a slow speaking rate,
//    so the check never fires while a reply is still inside its estimate.
// 2. A prompt that arrives while a line is still playing, by the estimate
//    at a fast speaking rate, was spoken over it. greeting.ts makes the same
//    estimate for the welcome greeting.
// 3. A reply cut off by an interrupt was heard up to the words Conversation
//    Relay reports. unheardRest is the part to say again when the caller's
//    prompt didn't answer it, and sameAnswer recognizes one answer heard
//    twice.
//
// Every estimate here is pure. The call session keeps the clock.

import { GREETING_FASTEST_MS_PER_CHARACTER } from "./greeting";
import { spokenTokens } from "./spoken-replies";

/**
 * Milliseconds per character at the slowest rate a line is likely to be
 * spoken, about 13 characters a second. Voices on a real call read 16 to 20,
 * so a line has almost always finished inside this estimate.
 */
export const SPEECH_SLOWEST_MS_PER_CHARACTER = 75;

/** The fastest rate, the same one greeting.ts uses for the greeting. */
export const SPEECH_FASTEST_MS_PER_CHARACTER = GREETING_FASTEST_MS_PER_CHARACTER;

/** How long a prompt can take to arrive once the caller stops talking. An assumption: Conversation Relay doesn't report it. */
export const END_OF_SPEECH_MS = 1_000;

/**
 * When a caller began to say something, from when it arrived. The careful
 * guess is early: slow words that took long to arrive. An answer to "Should
 * I book it?" uses a likely one, because it's about a time the caller
 * already named, and the careful guess would ask some callers twice.
 */
export const beganSpeakingAtMs = (message: string, arrivedAtMs: number, guess: "careful" | "likely"): number =>
  guess === "careful"
    ? arrivedAtMs - message.length * SPEECH_SLOWEST_MS_PER_CHARACTER - END_OF_SPEECH_MS
    : arrivedAtMs - message.length * SPEECH_FASTEST_MS_PER_CHARACTER - END_OF_SPEECH_MS / 2;

/** How long after one answer the same words count as the same answer heard twice. */
export const SAME_ANSWER_WINDOW_MS = 4_000;

/** When everything said so far ends, at the fastest and the slowest rate. */
export type PlaybackEstimate = { shortestEndMs: number; longestEndMs: number };

export const silentPlayback = (nowMs: number): PlaybackEstimate => ({ shortestEndMs: nowMs, longestEndMs: nowMs });

/** Queues a line behind what's still playing. */
export const queueSpeech = (
  playback: PlaybackEstimate,
  text: string,
  nowMs: number,
  rates: { fastestMsPerCharacter: number; slowestMsPerCharacter: number } = {
    fastestMsPerCharacter: SPEECH_FASTEST_MS_PER_CHARACTER,
    slowestMsPerCharacter: SPEECH_SLOWEST_MS_PER_CHARACTER,
  },
): PlaybackEstimate => {
  const characters = [...text].length;
  return {
    shortestEndMs: Math.max(playback.shortestEndMs, nowMs) + characters * rates.fastestMsPerCharacter,
    longestEndMs: Math.max(playback.longestEndMs, nowMs) + characters * rates.slowestMsPerCharacter,
  };
};

/** How long the silence check waits from now: until the speech's slowest end, then the silence itself. */
export const silenceDelayMs = (playback: PlaybackEstimate, nowMs: number, silenceMs: number): number =>
  Math.max(0, playback.longestEndMs - nowMs) + silenceMs;

/** Lowercase words, so a heard reply can be compared with what was sent. */
export const wordsHeard = (text: string): string[] =>
  text
    .toLowerCase()
    .replace(/[’`]/g, "'")
    .split(/[^\p{L}\p{N}']+/u)
    .map((word) => word.replace(/^'+|'+$/g, ""))
    .filter(Boolean);

/**
 * How many of the reply's words the heard words cover, or -1 when they
 * aren't its start. The last heard word may be the start of a word cut
 * mid-way ("I" of "I'm").
 */
const heardWordCount = (sentWords: readonly string[], heardWords: readonly string[]): number => {
  if (heardWords.length > sentWords.length) return -1;
  const matches = heardWords.every((word, index) => {
    const sentWord = sentWords[index] ?? "";
    return index === heardWords.length - 1 ? sentWord.startsWith(word) : sentWord === word;
  });
  return matches ? heardWords.length : -1;
};

/**
 * Whether the words heard before an interrupt are the whole reply. One last
 * word may be lost to the cut.
 */
export const heardInFull = (sent: string, heard: string): boolean => {
  const sentWords = wordsHeard(sent);
  return heardWordCount(sentWords, wordsHeard(heard)) >= sentWords.length - 1;
};

/**
 * The part of a reply the caller didn't hear, from the first sentence they
 * didn't hear in full to its end. Null when they heard it all. When the
 * heard words aren't the start of the reply, nothing of it is taken as
 * heard.
 */
export const unheardRest = (sent: string, heard: string): string | null => {
  if (heardInFull(sent, heard)) return null;
  const heardWords = wordsHeard(heard);
  const counted = heardWordCount(wordsHeard(sent), heardWords);
  // A word cut mid-way wasn't heard.
  const heardCount = counted <= 0 ? 0 : counted - 1 + (wordsHeard(sent)[counted - 1] === heardWords[counted - 1] ? 1 : 0);
  const sentences = spokenTokens(sent).map((token) => token.trim());
  let covered = 0;
  for (const [index, sentence] of sentences.entries()) {
    covered += wordsHeard(sentence).length;
    if (covered > heardCount) return sentences.slice(index).join(" ");
  }
  return null;
};

/** A clock time as spokenClock says it. */
const SPOKEN_CLOCK = /\b(?:\d{1,2}(?: \d{2})? (?:AM|PM)|noon|midnight)\b/g;

/**
 * How many of a list's times the caller heard. The words end with the list,
 * or with its last part when the unheard rest is said again: any time the
 * words don't have was heard before. When the heard words aren't the start
 * of what was sent, none of its times count.
 */
export const timesHeard = (sent: string, heard: string, listed: number): number => {
  const sentWords = wordsHeard(sent);
  const heardWords = wordsHeard(heard);
  const counted = heardWordCount(sentWords, heardWords);
  // A word cut mid-way wasn't heard.
  const complete = counted > 0 && sentWords[counted - 1] !== heardWords[counted - 1] ? counted - 1 : counted;
  const ends = [...sent.matchAll(SPOKEN_CLOCK)].map((match) => wordsHeard(sent.slice(0, match.index + match[0].length)).length).slice(-listed);
  return listed - ends.length + ends.filter((end) => end <= complete).length;
};

/** The words of an answer, for comparing two answers. */
export const answerKey = (text: string): string => wordsHeard(text).join(" ");

/**
 * Whether a prompt is the previous answer heard again: the same words,
 * within SAME_ANSWER_WINDOW_MS of it, with nothing new heard from the
 * assistant in between.
 */
export const sameAnswer = (input: {
  previous: { key: string; atMs: number } | null;
  text: string;
  atMs: number;
  /** Whether the assistant said something after the previous answer, and the caller heard it in full. */
  heardSincePrevious: boolean;
}): boolean => {
  const { previous } = input;
  if (!previous || input.heardSincePrevious) return false;
  const key = answerKey(input.text);
  return key.length > 0 && key === previous.key && input.atMs - previous.atMs <= SAME_ANSWER_WINDOW_MS;
};
