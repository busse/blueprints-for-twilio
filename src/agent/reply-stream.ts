// Releases a model's reply one sentence at a time, and only after each
// sentence has passed the reply screens. A channel that speaks (the voice
// channel) can start on the first sentence while the turn is still
// finishing. A channel that doesn't stream never creates a gate.
//
// The rules:
//
// 1. Nothing is released until the turn's own check says it may be: the
//    inbound guardrails found no topic and no injection signal, the topic
//    classifier answered and didn't hand off, and the turn can't end in a
//    handoff for a reason the reply text doesn't decide. The check runs
//    once, on the first complete sentence, and waits for the classifier.
// 2. Nothing from a model call is released until the call has ended in
//    text. Text a model writes in a call that goes on to call a tool is its
//    note to itself ("The policyholder wants to confirm."), never the reply:
//    every action is reported from a fixed template. On a real call on
//    December 11, 2026, such a note was released before the tool call
//    started, and the caller heard it. A model's tool call can't be known
//    until the call ends, so the gate waits for the end of every call.
// 3. Each sentence is screened together with everything released before
//    it, with the same screens a whole reply gets (screenReply, and the
//    denial screen when the record lists an action). A sentence that fails
//    is held, and so is everything after it. That's a cut.
//    The whole text of the call is screened first (`screenWhole`), for what
//    one sentence can't show.
// 4. A sentence the `omit` check matches (a note the model wrote to itself,
//    isNarration in guardrail.ts) is dropped before it's screened, and the
//    sentences after it go on as usual.
// 5. When the turn stops waiting for a call (a timeout or an error),
//    nothing from that call is released.
//
// The turn decides what follows a cut: the same replacement a whole reply
// would get (a handoff for a person-only topic, the record's own sentence
// for a denial, or a fixed question that fits the conversation), sent
// after what the policyholder already heard.

import type { ReplyScreen } from "./guardrail";

export type SentenceScreen = { ok: true } | { ok: false; reason: Exclude<ReplyScreen, { ok: true }>["reason"] | "action_denial" | "outcome_claim" };

export type SentenceGate = {
  /** Starts a model call. */
  beginCall: () => void;
  /** Text as the model writes it. It's held until the call ends in text. */
  push: (text: string) => void;
  /** A tool call started: nothing this call wrote, before or after, is released. */
  stopCall: () => void;
  /** The turn stopped waiting for this call: nothing from it is released. */
  abortCall: () => void;
  /** The call's text is complete: it's screened and released. Resolves when every release has run. */
  finishCall: () => Promise<void>;
  /** Everything released so far, sentences joined by a space. */
  released: () => string;
  /** Whether every sentence of the last call's text was released or omitted, and the call ended in text. */
  lastCallFullyReleased: () => boolean;
  /** How many sentences were omitted in the turn, by the `omit` check. */
  omitted: () => number;
  /** The failed screen that stopped the release, or null. */
  cut: () => Exclude<SentenceScreen, { ok: true }> | null;
};

/**
 * A sentence ends at ".", "?", or "!" (and any closing quote or bracket)
 * followed by white space and a capital letter or a digit. Abbreviations
 * such as "a.m. with" stay inside the sentence.
 */
const SENTENCE_END = /[.?!]["')\]]?\s+(?=[A-Z0-9])/g;

/** Splits off the complete sentences of a buffer. The rest waits for more text. */
export const completeSentences = (buffer: string): { sentences: string[]; rest: string } => {
  const sentences: string[] = [];
  let start = 0;
  for (const match of buffer.matchAll(SENTENCE_END)) {
    const end = (match.index ?? 0) + match[0].length;
    const sentence = buffer.slice(start, end).trim();
    if (sentence) sentences.push(sentence);
    start = end;
  }
  return { sentences, rest: buffer.slice(start) };
};

/** Every sentence of a finished text, the last one included. */
export const sentencesOf = (text: string): string[] => {
  const { sentences, rest } = completeSentences(text);
  const last = rest.trim();
  return last ? [...sentences, last] : sentences;
};

/**
 * A finished text without the sentences `omit` matches, joined by a space
 * the way the gate joins what it releases. The turn uses it for a reply
 * that isn't streamed, so both paths drop the same sentences.
 */
export const withoutOmitted = (text: string, omit: (sentence: string) => boolean): string =>
  sentencesOf(text)
    .filter((sentence) => !omit(sentence))
    .join(" ");

export const createSentenceGate = (options: {
  /** The turn's check, run once before the first release. False releases nothing for the whole turn. */
  mayRelease: () => Promise<boolean>;
  /** Screens the released text so far plus the next sentence. */
  screen: (text: string) => SentenceScreen;
  /** Screens a call's whole text, before any of it is released. For what one sentence can't show, such as whether the reply ends in a question. */
  screenWhole?: (text: string) => SentenceScreen;
  /** Sends one sentence to the policyholder. */
  emit: (sentence: string) => void;
  /** A sentence that's dropped before it's screened, and never sent. */
  omit?: (sentence: string) => boolean;
}): SentenceGate => {
  let buffer = "";
  let toolCallStarted = false;
  let aborted = false;
  let callSentences = 0;
  let callHandled = 0;
  let omittedInTurn = 0;
  let released = "";
  let cutBy: Exclude<SentenceScreen, { ok: true }> | null = null;
  let permission: Promise<boolean> | null = null;
  let chain: Promise<void> = Promise.resolve();
  let callNumber = 0;

  const releaseOne = async (sentence: string, callAtQueue: number) => {
    const stillWanted = () => cutBy === null && callAtQueue === callNumber && !aborted;
    if (!stillWanted()) return;
    if (options.omit?.(sentence)) {
      omittedInTurn += 1;
      callHandled += 1;
      return;
    }
    permission ??= options.mayRelease().catch(() => false);
    if (!(await permission) || !stillWanted()) return;
    const candidate = released ? `${released} ${sentence}` : sentence;
    const screened = options.screen(candidate);
    if (!screened.ok) {
      cutBy = screened;
      return;
    }
    released = candidate;
    callHandled += 1;
    options.emit(sentence);
  };

  const queue = (sentence: string) => {
    callSentences += 1;
    const call = callNumber;
    chain = chain.then(() => releaseOne(sentence, call));
  };

  return {
    beginCall: () => {
      callNumber += 1;
      buffer = "";
      toolCallStarted = false;
      aborted = false;
      callSentences = 0;
      callHandled = 0;
    },
    push: (text) => {
      if (toolCallStarted || aborted) return;
      buffer += text;
    },
    stopCall: () => {
      toolCallStarted = true;
      buffer = "";
    },
    abortCall: () => {
      aborted = true;
      buffer = "";
    },
    finishCall: async () => {
      if (!toolCallStarted && !aborted) {
        const text = buffer;
        buffer = "";
        const whole = options.screenWhole?.(withoutOmitted(text, options.omit ?? (() => false)));
        if (whole && !whole.ok) cutBy ??= whole;
        for (const sentence of sentencesOf(text)) queue(sentence);
      }
      await chain;
    },
    released: () => released,
    lastCallFullyReleased: () => !toolCallStarted && !aborted && cutBy === null && callSentences > 0 && callHandled === callSentences,
    omitted: () => omittedInTurn,
    cut: () => cutBy,
  };
};
