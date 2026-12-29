// The rest of a reminder call, once the customer has confirmed who they
// are: confirm the visit, or offer open times and rebook one.
//
// The model's only job is to read what the customer meant, from a closed
// list (confirm, move, cancel, done, unclear). Code does the rest. It reads a
// choice among offered times ("the second one", "Wednesday", "1pm") with no
// model, the way the working demo does, and the tools are bound to the
// visit the database tied to this call before any model runs, so nothing
// the customer or the model says can point them at another visit. The
// database checks every rebooking against the open times again.
//
// The blueprint ships a rule-based model and no model key. A real model
// goes behind the same IntentModel type.

import { spokenNumber } from "./call-back";
import { formatWhen, localDateTime, WEEKDAY_NAMES } from "./local-time";

export type Intent = "confirm" | "move" | "cancel" | "done" | "unclear";

/** Reads what the customer meant. It sees the message and nothing else, and it can only answer an intent. */
export type IntentModel = (message: string) => Promise<Intent>;

/** The visit the database tied to this call (reminder_visit). */
export type Visit = { appointmentId: string; service: string; engineerName: string; startsAt: string; timeZone: string };

/** The tools a turn may use, already bound to the call's visit. */
export type VisitTools = {
  confirm: () => Promise<void>;
  openTimes: () => Promise<string[]>;
  /** "taken" when the database no longer offers that time. */
  rebook: (startsAt: string) => Promise<"rebooked" | "taken">;
};

/** The call's visit, the times on offer, and the number the call may ask the customer to call. */
export type ConversationState = { visit: Visit; offered: readonly string[]; callBackNumber: string };

/** How the call ends after this reply, or null when it goes on. */
export type Ending = "confirmed" | "rebooked" | "no_open_times" | "cancel_requested" | "caller_done";

export type TurnResult = { reply: string; state: ConversationState; ends: Ending | null };

/** The visit question asked again after the customer cut it off. */
export const visitQuestionAgain = (visit: Visit): string =>
  `I'm calling to remind you about your ${visit.service} on ${formatWhen(visit.startsAt, visit.timeZone)} with ${visit.engineerName}. Does that time still work for you?`;

/** The only line that names the visit before the customer answers it. */
export const visitQuestion = (visit: Visit): string => `Thank you. ${visitQuestionAgain(visit)}`;

export const NO_VISIT = "Thank you. I don't see an upcoming visit to remind you about anymore. Goodbye.";

const plain = (text: string): string => text.toLowerCase().replace(/[‘’ʼ]/g, "'");

const has = (text: string, pattern: RegExp): boolean => pattern.test(plain(text));

/** "I don't want to cancel", and canceling something other than the visit, such as other plans. */
const NOT_A_CANCELLATION = /\b(?:(?:don't|do not|didn't|not|never|no need to)(?: \w+){0,3} cancel\w*|cancel\w* (?:my|our|some)(?: other)? plans)\b/g;

/**
 * A deterministic stand-in for a model. Canceling and moving win over a yes,
 * so "yes, please cancel it" never confirms. "I don't want to cancel" isn't a
 * cancellation, but a message that mentions one never confirms either, since
 * "why don't you cancel it" looks the same. The call asks instead. A question confirms only when it
 * says yes or confirm.
 */
export const ruleBasedIntentModel: IntentModel = async (original) => {
  const message = plain(original).replace(NOT_A_CANCELLATION, " ");
  const mentionsCanceling = message !== plain(original);
  if (has(message, /\b(cancel\w*|call it off)\b/)) return "cancel";
  if (has(message, /\b(move|change|reschedul\w*|another|different|other (day|time)|can't|cannot|won't|doesn't work|does not work|no longer|not good)\b/)) return "move";
  if (has(message, /\b(that's all|that is all|bye|goodbye|nothing else|no thanks)\b/)) return "done";
  if (has(message, /^\s*no\b/) && !mentionsCanceling) return "move";
  if (message.trimEnd().endsWith("?") && !has(message, /\b(yes|yeah|yep|confirm)\b/)) return "unclear";
  if (mentionsCanceling || has(message, /\b(forget it|drop it|what|when|which|who)\b/)) return "unclear";
  if (has(message, /\b(yes|yeah|yep|works|fine|good|great|perfect|confirm|see you)\b/)) return "confirm";
  return "unclear";
};

const POSITIONS: Record<string, number> = { "1": 1, first: 1, "2": 2, two: 2, second: 2, "3": 3, three: 3, third: 3 };

const LEAD_IN = "^(?:(?:um|uh|oh|ok|okay|so|and|yes|yeah|well|alright|right|great|good|perfect|fine|sure|sorry|thanks|thank you) )*";
/** Asks for a time, so it's a choice even with a "?" at the end: "Can we do the first one?". */
const REQUEST = new RegExp(`${LEAD_IN}(?:(?:can|could|may) (?:we|i|you) (?:please )?(?:do|take|have|get|book|go|pick|choose|make)|how about|what about|let's|lets|i'll take)\\b`);
/** Starts a question about a time. Speech recognition doesn't always write the "?". */
const QUESTION_OPENER = new RegExp(`${LEAD_IN}(?:is|are|was|will(?! take| go| do| be)|would(?! like)|does|do (?:you|we|i|they)|did|has|can|could|may|what|what's|when|which|where|who|why)\\b`);
/** A choice with a "?" that only asks to be polite: "The first one, please?". */
const POLITE_END = /\b(?:please|okay|ok|thanks|thank you)$/;

/** "So is Monday good": an "is" ahead of the time asks about it. "Monday is good" doesn't. */
const IS_BEFORE_TIME = /\bis (?:.* )?(?:first|second|third|last|[a-z]+day|\d|noon|morning|afternoon)/;

/** A question added to a choice: "What about Monday, is it good?". */
const ASKED_AFTER = /\b(?:is|will|does|would) (?:it|that|this)\b/;

/** Whether the message asks about an offered time instead of choosing one. */
const asksAboutATime = (text: string, message: string): boolean =>
  ASKED_AFTER.test(text) || IS_BEFORE_TIME.test(text) || (!REQUEST.test(text) && (QUESTION_OPENER.test(text) || (message.trimEnd().endsWith("?") && !POLITE_END.test(text))));

/** Words around a choice that choose nothing themselves, so "um" alone never books a time. */
const CHOICE_FILLER = /^(the|a|one|please|ok|okay|yes|yeah|sure|that|works|i'll|take|let's|lets|go|with|on|at|in|how|about|we|i|do|get|um|uh|time|option|is|fine|good)$/;

/**
 * Picks one offered time from a short answer, in code: by position, weekday,
 * or hour. Null when it isn't only a choice, and for a question about a time
 * ("Is the first one good?"), since a choice books at once.
 */
export const resolveChoice = (message: string, offered: readonly string[], timeZone: string): string | "ambiguous" | null => {
  const words = plain(message).replace(/(\d)\s*(am|pm)\b/g, "$1$2").replace(/[^a-z0-9' ]+/g, " ").split(/\s+/).filter(Boolean);
  if (offered.length === 0 || words.length === 0 || words.length > 10) return null;
  const text = words.join(" ");
  if (asksAboutATime(text, message)) return null;
  const chosen = text.replace(REQUEST, "").split(" ").filter(Boolean);
  if (chosen.every((word) => CHOICE_FILLER.test(word))) return null;
  const matching = offered.filter((startsAt, index) => {
    const local = localDateTime(new Date(startsAt), timeZone);
    return chosen.every((word, wordIndex) => {
      if (word === "last") return index === offered.length - 1;
      // "At 1" is a time of day. "1" alone is the first time offered.
      if (word in POSITIONS && !(chosen[wordIndex - 1] === "at" && /^\d$/.test(word))) return POSITIONS[word] === index + 1;
      const weekday = WEEKDAY_NAMES.findIndex((name) => name.toLowerCase() === word.replace(/'s$/, ""));
      if (weekday !== -1) return local.isoWeekday === weekday + 1;
      const clock = /^(\d{1,2})(am|pm)?$/.exec(word);
      if (clock) return local.hour % 12 === Number(clock[1]) % 12 && (clock[2] === undefined || (clock[2] === "pm") === local.hour >= 12);
      if (word === "morning" || word === "afternoon") return (word === "morning") === local.hour < 12;
      return CHOICE_FILLER.test(word);
    });
  });
  if (matching.length === 1) return matching[0] ?? null;
  return matching.length > 1 ? "ambiguous" : null;
};

const ordinals = ["first", "second", "third"];

/** The open times as a list to hear. "The first option" can't be taken for a day of the month, the way "the first" can. */
const offer = (visit: Visit, times: readonly string[]): string => {
  const [only] = times;
  if (only !== undefined && times.length === 1) return `${visit.engineerName} has one open time: ${formatWhen(only, visit.timeZone)}. To take it, say ${WEEKDAY_NAMES[localDateTime(new Date(only), visit.timeZone).isoWeekday - 1]}.`;
  const options = times.map((time, index) => `The ${ordinals[index]} option is ${formatWhen(time, visit.timeZone)}.`).join(" ");
  return `${visit.engineerName} has ${times.length === 2 ? "two" : "three"} open times. ${options} Which one works for you?`;
};

const offerOpenTimes = async (state: ConversationState, tools: VisitTools, apology = ""): Promise<TurnResult> => {
  const { visit, callBackNumber } = state;
  const times = (await tools.openTimes()).slice(0, 3);
  if (times.length === 0) {
    return {
      reply: `${apology}I don't see another open time in the next two weeks. To find one, please call us at ${spokenNumber(callBackNumber)}. Until then, your ${visit.service} stays on ${formatWhen(visit.startsAt, visit.timeZone)}. Goodbye.`,
      state,
      ends: "no_open_times",
    };
  }
  return { reply: `${apology}${offer(visit, times)}`, state: { ...state, offered: times }, ends: null };
};

/** One turn after the visit question. */
export const rescheduleTurn = async (message: string, state: ConversationState, tools: VisitTools, model: IntentModel): Promise<TurnResult> => {
  const { visit } = state;
  const choice = resolveChoice(message, state.offered, visit.timeZone);
  if (choice === "ambiguous") return { reply: "Sorry, which one did you mean? Please say first, second, or third.", state, ends: null };
  if (choice !== null) {
    if ((await tools.rebook(choice)) === "taken") return offerOpenTimes(state, tools, "Sorry, that time was just taken. ");
    return {
      reply: `Done. Your ${visit.service} is now on ${formatWhen(choice, visit.timeZone)} with ${visit.engineerName}. Thank you, goodbye.`,
      state: { ...state, visit: { ...visit, startsAt: choice }, offered: [] },
      ends: "rebooked",
    };
  }
  const intent = await model(message);
  if (intent === "cancel") {
    return {
      reply: `I can't cancel a visit on this call. To cancel it, please call us at ${spokenNumber(state.callBackNumber)}. Until then, your ${visit.service} stays on ${formatWhen(visit.startsAt, visit.timeZone)}. Goodbye.`,
      state,
      ends: "cancel_requested",
    };
  }
  if (intent === "move") return offerOpenTimes(state, tools);
  if (intent === "confirm" && state.offered.length === 0) {
    await tools.confirm();
    return { reply: `Thank you. Your ${visit.service} on ${formatWhen(visit.startsAt, visit.timeZone)} is confirmed. Goodbye.`, state, ends: "confirmed" };
  }
  if (intent === "done") return { reply: "Thank you. Your visit stays as it is. Goodbye.", state, ends: "caller_done" };
  if (state.offered.length > 0) return { reply: `Sorry, I didn't catch that. ${offer(visit, state.offered)}`, state, ends: null };
  return { reply: `I can confirm your visit on ${formatWhen(visit.startsAt, visit.timeZone)} or move it to another open time. Which would you like?`, state, ends: null };
};
