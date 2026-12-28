// The welcome greeting is the only place an incoming caller hears who has
// answered: "This is the automated scheduling assistant for" and the firm.
// On a real call, the noise of a phone switching to speakerphone cut the
// greeting off within a second. Conversation Relay sent the noise as a
// prompt, and the first reply ("I can confirm your inspection on ..., or
// help you move it.") named no firm, so the caller never heard who it was.
//
// Two rules close that gap:
//
// 1. The greeting is sent with `welcomeGreetingInterruptible="none"`, so
//    nothing the caller's line picks up stops it. Conversation Relay's
//    default is "any". Later replies keep the default, so a caller can still
//    talk over them.
// 2. The first reply of an incoming call opens with the firm's introduction
//    when the greeting can't have finished before the caller's first prompt
//    arrived. It's decided here, in code, with no model call.
//
// A caller who heard the whole greeting isn't told again. Until December 24,
// 2026, a clarifying first reply also opened with the introduction, and two
// real calls heard the same sentence twice in a row. Since nothing stops the
// greeting any more, a prompt that arrives after it comes from a caller who
// knows who answered.
//
// Conversation Relay doesn't report when the greeting finishes playing, so
// rule 2 estimates the shortest time it could take: its length at a fast
// speaking rate, counted from the incoming-call webhook. The greeting can't
// start before the webhook is answered, so a prompt that arrives sooner
// than that was spoken over the greeting.

import { introduction } from "../../agent/messages";

/** What may interrupt the welcome greeting. Twilio accepts "none", "dtmf", "speech", or "any", and defaults to "any". */
export const WELCOME_GREETING_INTERRUPTIBLE = "none" as const;

/**
 * Milliseconds per character at the fastest rate a greeting is likely to be
 * spoken, about 18 characters a second. Text-to-speech voices on calls read
 * closer to 14 or 15, so the estimate errs toward a greeting that finished.
 */
export const GREETING_FASTEST_MS_PER_CHARACTER = 55;

/** The shortest time the greeting could take to play. */
export const greetingShortestMs = (greeting: string, msPerCharacter: number): number => [...greeting].length * msPerCharacter;

/** Whether a prompt arrived before the greeting could have finished playing. */
export const promptDuringGreeting = (input: {
  greeting: string;
  /** When the incoming-call webhook was answered. The greeting starts after it. */
  answeredAtMs: number;
  /** When the caller's first prompt arrived on the socket. */
  promptAtMs: number;
  msPerCharacter: number;
}): boolean => input.promptAtMs - input.answeredAtMs < greetingShortestMs(input.greeting, input.msPerCharacter);

export type IntroductionReason = "prompt_during_greeting";

/**
 * Why the call's first reply opens with the firm's introduction, or null
 * when it doesn't. Only the first reply of an incoming call is considered.
 * A reminder call says who is calling in its opening, asks for the
 * policyholder by name, and answers "Who is this?" with a short line that
 * says it again (src/reminders/outbound-conversation.ts).
 */
export const introductionReason = (input: {
  firstReplyOfCall: boolean;
  promptDuringGreeting: boolean;
}): IntroductionReason | null => (input.firstReplyOfCall && input.promptDuringGreeting ? "prompt_during_greeting" : null);

/** Opens a reply with the firm's introduction, the same words the greeting uses. Safe to apply twice. */
export const withIntroduction = (text: string, firmName: string): string => {
  const opening = introduction(firmName);
  if (text.startsWith(opening)) return text;
  return text.length > 0 ? `${opening} ${text}` : opening;
};
