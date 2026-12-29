// Spoken replies for the voice channel. The conversation core's templates
// in src/agent/messages.ts are written for SMS: they say "reply here", list
// slots as "1) ...", and write times as "10:00am". A caller hears these
// instead. They follow the same rules (short sentences, the firm's name, no
// exclamation points) plus a few for speech:
//
// - No URLs, symbols, or ids read aloud.
// - Every date and time, in a template or in model text, is rewritten the
//   way a person says it before it's sent: "8:00am" and "8 00am" become
//   "8 AM", "2:30pm" becomes "2 30 PM", and "December 19" becomes
//   "December 19th". A text-to-speech voice reads "8 00am" as "eight zero
//   AM", which a real call showed.
// - Open times are offered in one short sentence, grouped by day.
// - The call's first words (the welcome greeting) say it's an automated
//   assistant and name the firm.
// - The handoff for a person-only topic doesn't name or discuss the topic.
// - Only a person-only topic, a request for a person, the conversation
//   limit, or a caller who needs nothing more ends the call. Any other handoff is recorded, and the caller hears
//   what the assistant can still help with.
//
// The core still decides everything. This module only chooses words for an
// outcome the core already reached. It reads the turn's outcome and actions,
// and the context the channel loaded before the turn, and it never changes
// what was done. Names (the firm's, the adjuster's) are read as stored.

import { introduction, MESSAGES, formatWhen } from "../../agent/messages";
import type { ConversationContext } from "../../agent/ports";
import type { OfferedSlot } from "../../agent/prompt";
import type { TurnResult } from "../../agent/turn";
import { localDateTime } from "../../domain/time";

const WEEKDAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

/** 1st, 2nd, 3rd, 4th, 11th, 12th, 13th, 21st. */
export const ordinal = (day: number): string => {
  const lastTwo = day % 100;
  if (lastTwo >= 11 && lastTwo <= 13) return `${day}th`;
  const suffix = ["th", "st", "nd", "rd"][day % 10] ?? "th";
  return `${day}${day % 10 > 3 ? "th" : suffix}`;
};

/** "10 AM", "1 30 PM", "9 05 AM", "noon", "midnight". */
export const spokenClock = (hour: number, minute: number): string => {
  if (minute === 0 && hour === 12) return "noon";
  if (minute === 0 && hour === 0) return "midnight";
  const period = hour < 12 ? "AM" : "PM";
  const twelveHour = hour % 12 === 0 ? 12 : hour % 12;
  return minute === 0 ? `${twelveHour} ${period}` : `${twelveHour} ${String(minute).padStart(2, "0")} ${period}`;
};

/** "Wednesday, December 16th at 10 AM" in the firm's time zone. */
export const spokenWhen = (iso: string, timeZone: string): string => {
  const local = localDateTime(new Date(iso), timeZone);
  return `${WEEKDAYS[local.isoWeekday - 1]}, ${MONTHS[local.month - 1]} ${ordinal(local.day)} at ${spokenClock(local.hour, local.minute)}`;
};

const MONTH_PATTERN = "(January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)\\.?";

const fullMonth = (word: string): string => {
  const lower = word.toLowerCase().replace(/\.$/, "").slice(0, 3);
  return MONTHS.find((month) => month.toLowerCase().startsWith(lower)) ?? word;
};

const clockFrom = (hourText: string, minuteText: string | undefined, periodText: string | undefined): string | null => {
  let hour = Number(hourText);
  const minute = minuteText ? Number(minuteText) : 0;
  if (minute > 59) return null;
  if (periodText) {
    if (hour < 1 || hour > 12) return null;
    const pm = /^p/i.test(periodText);
    if (pm && hour !== 12) hour += 12;
    if (!pm && hour === 12) hour = 0;
  } else if (hour > 23) {
    return null;
  }
  return spokenClock(hour, minute);
};

/**
 * Rewrites every date and time in a text for speech. It's applied to the
 * templates and to model text alike, and it's safe to apply twice.
 */
export const speechText = (text: string): string =>
  text
    // 2026-12-19 becomes December 19th, 2026.
    .replace(/\b(\d{4})-(\d{2})-(\d{2})\b/g, (whole, year: string, month: string, day: string) => {
      const monthName = MONTHS[Number(month) - 1];
      return monthName && Number(day) >= 1 && Number(day) <= 31 ? `${monthName} ${ordinal(Number(day))}, ${year}` : whole;
    })
    // 12/19 becomes December 19th.
    .replace(/\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/g, (whole, month: string, day: string) => {
      const monthName = MONTHS[Number(month) - 1];
      return monthName && Number(day) >= 1 && Number(day) <= 31 ? `${monthName} ${ordinal(Number(day))}` : whole;
    })
    // 8:00am, 8 00am, 8:00 a.m., 8am, 8 AM, 2:30pm.
    .replace(
      /\b(\d{1,2})(?:[: ](\d{2}))?\s?(a\.m\.|p\.m\.|a\.?m|p\.?m)(?=[\s.,?!;)]|$)/gi,
      (whole, hour: string, minute: string | undefined, period: string, offset: number, all: string) => {
        const spoken = clockFrom(hour, minute, period);
        if (spoken === null) return whole;
        // "at 10 a.m." can end a sentence. Keep that period.
        const endsSentence = period.endsWith(".") && /^(\s+[A-Z]|\s*$)/.test(all.slice(offset + whole.length));
        return endsSentence ? `${spoken}.` : spoken;
      },
    )
    // 16:00 and 9:30 with no period, as 24-hour times.
    .replace(/\b([01]?\d|2[0-3]):([0-5]\d)\b/g, (whole, hour: string, minute: string) => clockFrom(hour, minute, undefined) ?? whole)
    // Dec 19 and December 19 become December 19th. An ordinal already there stays.
    .replace(new RegExp(`\\b${MONTH_PATTERN} (\\d{1,2})(st|nd|rd|th)?\\b`, "gi"), (_whole, month: string, day: string) => `${fullMonth(month)} ${ordinal(Number(day))}`);

/** How a slot's day is said: the weekday alone within the coming week, the full date after that. */
const spokenDay = (iso: string, timeZone: string, now: Date | null): string => {
  const local = localDateTime(new Date(iso), timeZone);
  const weekday = WEEKDAYS[local.isoWeekday - 1] ?? "";
  if (now) {
    const days = (Date.UTC(local.year, local.month - 1, local.day) - Date.UTC(...todayParts(now, timeZone))) / 86_400_000;
    if (days === 0) return "today";
    if (days === 1) return "tomorrow";
    if (days > 1 && days < 7) return weekday;
  }
  return `${weekday}, ${MONTHS[local.month - 1]} ${ordinal(local.day)}`;
};

const todayParts = (now: Date, timeZone: string): [number, number, number] => {
  const local = localDateTime(now, timeZone);
  return [local.year, local.month - 1, local.day];
};

/**
 * One short offer: "Corin is free Friday at 11 AM or noon, or Monday at
 * 8 AM. Which would you like?" Slots on the same day share the day.
 */
export const spokenSlotOffer = (adjuster: string, slots: readonly OfferedSlot[], timeZone: string, now: Date | null): string => {
  const groups: { day: string; times: string[] }[] = [];
  for (const slot of slots) {
    const day = spokenDay(slot.startsAt, timeZone, now);
    const local = localDateTime(new Date(slot.startsAt), timeZone);
    const time = spokenClock(local.hour, local.minute);
    const group = groups.at(-1);
    if (group && group.day === day) group.times.push(time);
    else groups.push({ day, times: [time] });
  }
  const phrases = groups.map((group) => `${group.day} at ${group.times.join(" or ")}`);
  const listed = phrases.length === 1 ? phrases[0] : `${phrases.slice(0, -1).join(", ")}, or ${phrases.at(-1)}`;
  const question = slots.length === 1 ? "Does that work for you?" : "Which would you like?";
  return `${adjuster} is free ${listed}. ${question}`;
};

/** Ends a sentence with a period, unless it already ends with one, as "10 a.m." does. */
export const endSentence = (text: string): string => (text.endsWith(".") ? text : `${text}.`);

export const SPOKEN = {
  greeting: (firmName: string) =>
    `Hello. ${introduction(firmName)} I can confirm your inspection or help you move it. What would you like to do?`,
  confirmed: (when: string) => `Your inspection on ${when} is confirmed. Is there anything else I can help with?`,
  alreadyConfirmed: (when: string) => `Your inspection on ${when} is already confirmed. Is there anything else I can help with?`,
  rescheduled: (when: string, adjuster: string) =>
    `Your inspection is now on ${when} with ${adjuster}. Is there anything else I can help with?`,
  /** Said ahead of the open times when the time the caller picked can't be booked. */
  timeNotOpen: "That time is no longer open.",
  noSlots: (adjuster: string) =>
    `I didn't find an open time with ${adjuster} before your inspection deadline. Tell me a day and time that works, and I'll ask a supervisor.`,
  proposalMove: (firmName: string, requested: string, decideBy: string, current: string) =>
    `${endSentence(`I've asked a supervisor at ${firmName} about moving your inspection to ${requested}`)} ${endSentence(`A person will decide by ${decideBy}`)} Until then, your inspection on ${current} stays booked.`,
  proposalCancel: (firmName: string, decideBy: string, current: string) =>
    `I've asked a supervisor at ${firmName} about canceling your inspection. ${endSentence(`A person will decide by ${decideBy}`)} Until then, your inspection on ${current} stays booked.`,
  proposalAlreadyPending: (firmName: string) =>
    `A supervisor at ${firmName} is already reviewing a change to your inspection. A person will contact you.`,
  /** Names no topic. The caller hears only that a person will answer. */
  handoffPersonOnly: (firmName: string) =>
    `A person at ${firmName} needs to answer that. I've passed your question to them, and they'll call you back. Goodbye.`,
  handoffGeneral: (firmName: string) => `I've passed your call to a person at ${firmName}. They'll call you back. Goodbye.`,
  /** A handoff that keeps the caller on the line. */
  handoffStaying: (firmName: string) =>
    `I've asked a person at ${firmName} to call you back. I can still confirm your inspection or help you move it. What would you like to do?`,
  handoffAfterFailure: (firmName: string) =>
    `I could not finish that request. A person at ${firmName} will call you back. Goodbye.`,
  /** A failed request that keeps the caller on the line. */
  failureStaying: (firmName: string) =>
    `I could not finish that request, so I have asked a person at ${firmName} to call you back. I can still try to confirm your inspection or help you move it.`,
  clarify: (when: string) => `I can confirm your inspection on ${when}, or help you move it. Which would you like?`,
  nothingToDo:
    "I could not find an upcoming inspection for the number you're calling from. Please call the number on your claim letter. Goodbye.",
  /** For a caller whose number isn't a policyholder's in the routed firm. */
  unknownCaller: (firmName: string) =>
    `I could not find your number in ${firmName}'s records. A person at ${firmName} will follow up. Goodbye.`,
  /** The goodbye to a caller who needs nothing more. The call ends after it. */
  closing: (firmName: string) => `Thank you for calling ${firmName}. Goodbye.`,
  /** The same goodbye on a reminder call the firm placed, where "thank you for calling" doesn't fit. */
  outboundClosing: (firmName: string) => `Thank you for your time. Goodbye from ${firmName}.`,
  stillThere: "Are you still there? I can confirm your inspection or help you move it.",
  silenceGoodbye: "I didn't hear anything, so I'll end this call now. Goodbye.",
  timeLimit: "This call has reached its time limit, so I'll end it now. You can call back any time. Goodbye.",
  unavailable: "I could not finish that request. Please call back later. Goodbye.",
  /** Said while a tool runs, so the caller isn't left in silence. */
  acknowledgement: "One moment.",
  /** Said once in a turn when the model hasn't produced a first sentence in time. The turn goes on. */
  holding: "I'm still working on that.",
  /** The greeting when a call reconnects after its object restarted, such as on a deploy. */
  reconnected: "Sorry, we were cut off. I can confirm your inspection or help you move it. What would you like to do?",
  /** Said by TwiML when a call is refused before any work. */
  refused: "Sorry. This number cannot take calls right now. Goodbye.",
} as const;

/**
 * Why the call ended. Every value but "abandoned" is the channel ending the
 * call after speaking. "opted_out" can end an incoming call too. "abandoned" is a call the final status callback
 * closed: one that never connected, lost its socket, or ended while a turn
 * was still running.
 */
export type CallEnding =
  | "handoff"
  // The caller said they need nothing more ("no, I'm good").
  | "nothing_else"
  | "nothing_to_do"
  | "unknown_caller"
  | "silence"
  | "time_limit"
  | "failure"
  | "abandoned"
  // A reminder call that reached someone else, never confirmed who answered, or heard "stop calling me" (src/reminders/).
  | "wrong_person"
  | "unconfirmed"
  | "opted_out";

export type SpokenReply = { text: string; endsCall: CallEnding | null };

const URL_PATTERN = /\b(?:https?:\/\/|www\.)\S+/gi;
const EMAIL_PATTERN = /\S+@\S+\.\S+/g;

/**
 * Makes model text safe to read aloud. It rewrites dates and times for
 * speech, removes URLs, email addresses, and symbols a text-to-speech
 * voice would read out, and spells out the few that carry meaning. Words
 * and ordinary punctuation are kept.
 */
export const speakable = (text: string): string =>
  speechText(text)
    .replace(URL_PATTERN, " ")
    .replace(EMAIL_PATTERN, " ")
    .replace(/&/g, " and ")
    .replace(/%/g, " percent")
    .replace(/[^\p{L}\p{N}\s.,?'’-]/gu, " ")
    .replace(/\s+([.,?])/g, "$1")
    .replace(/\s+/g, " ")
    .trim();

const withoutIntroduction = (reply: string, firmName: string): string => {
  const prefix = `${introduction(firmName)} `;
  return reply.startsWith(prefix) ? reply.slice(prefix.length) : reply;
};

/** Whether a handoff ends the call: a person-only topic, a request for a person, or the conversation limit. */
export const handoffEndsCall = (result: TurnResult): boolean => {
  const reason = result.handoff?.reason ?? result.actions.find((action) => action.kind === "handed_off")?.reason;
  return reason === "person_only_topic" || reason === "asked_for_person" || result.flags.includes("conversation_limit_reached");
};

/**
 * Chooses the spoken words for a turn's result. `context` is what the
 * channel loaded before the turn, so `when` is the appointment's time before
 * any change this turn made, as in the SMS templates. `now` lets an offer
 * of open times say "Friday" for a day in the coming week.
 */
export const spokenReplyFor = (input: {
  result: TurnResult;
  context: ConversationContext | null;
  firmName: string;
  /** False when the caller's number isn't a policyholder's in the routed firm. */
  callerKnown?: boolean;
  now?: Date;
  /** True on a reminder call the firm placed, which closes without "thank you for calling". */
  outbound?: boolean;
}): SpokenReply => {
  const { result, context, firmName } = input;
  if (result.outcome === "handed_off") {
    const reason = result.handoff?.reason ?? result.actions.find((action) => action.kind === "handed_off")?.reason;
    const technical = result.flags.includes("internal_error") || reason === "technical" || reason === "guardrail";
    if (handoffEndsCall(result)) {
      return { text: reason === "person_only_topic" ? SPOKEN.handoffPersonOnly(firmName) : SPOKEN.handoffGeneral(firmName), endsCall: "handoff" };
    }
    return { text: technical ? SPOKEN.failureStaying(firmName) : SPOKEN.handoffStaying(firmName), endsCall: null };
  }
  // No appointment or claim behind the turn: the caller isn't a known
  // policyholder in this firm, or has no upcoming inspection.
  if (!context || result.receipt.appointmentId === null) {
    if (input.callerKnown === false) return { text: SPOKEN.unknownCaller(firmName), endsCall: "unknown_caller" };
    return { text: SPOKEN.nothingToDo, endsCall: "nothing_to_do" };
  }

  if (result.flags.includes("conversation_closed")) {
    return { text: input.outbound ? SPOKEN.outboundClosing(firmName) : SPOKEN.closing(firmName), endsCall: "nothing_else" };
  }

  const zone = context.firm.timeZone;
  const current = spokenWhen(context.appointment.startsAt, zone);
  const adjuster = context.appointment.adjusterName;
  // The time the caller picked can't be booked: they hear that first, then the open times.
  const pickRefused = result.flags.includes("pick_refused");
  // They asked when the visit is while open times were waiting: they hear that first, then the times again.
  const bookedNow = MESSAGES.bookedNow(formatWhen(context.appointment.startsAt, zone), adjuster);
  const lead = pickRefused ? `${SPOKEN.timeNotOpen} ` : result.reply.startsWith(bookedNow) ? `${speechText(bookedNow)} ` : "";
  for (const action of result.actions) {
    switch (action.kind) {
      case "confirmed":
        return { text: action.alreadyConfirmed ? SPOKEN.alreadyConfirmed(current) : SPOKEN.confirmed(current), endsCall: null };
      case "rescheduled":
        return { text: SPOKEN.rescheduled(spokenWhen(action.slot.startsAt, zone), adjuster), endsCall: null };
      case "proposal_filed": {
        const decideBy = spokenWhen(action.expiresAt, zone);
        return {
          text:
            action.change === "move" && action.requestedStartsAt
              ? SPOKEN.proposalMove(firmName, spokenWhen(action.requestedStartsAt, zone), decideBy, current)
              : SPOKEN.proposalCancel(firmName, decideBy, current),
          endsCall: null,
        };
      }
      case "slots_offered":
        if (action.slots.length === 0) break;
        return { text: `${lead}${spokenSlotOffer(adjuster, action.slots, zone, input.now ?? null)}`, endsCall: null };
      default:
        break;
    }
  }

  // Outcomes with no action in the list are told apart by the SMS text the
  // core chose, rebuilt here from the same context.
  const smsText = withoutIntroduction(result.reply, firmName);
  const smsWhen = formatWhen(context.appointment.startsAt, zone);
  if (smsText === MESSAGES.alreadyConfirmed(smsWhen)) return { text: SPOKEN.alreadyConfirmed(current), endsCall: null };
  if (smsText === MESSAGES.proposalAlreadyPending(firmName)) return { text: SPOKEN.proposalAlreadyPending(firmName), endsCall: null };
  if (smsText === `${pickRefused ? `${MESSAGES.timeNotOpen} ` : ""}${MESSAGES.noSlots(adjuster)}`) return { text: `${lead}${SPOKEN.noSlots(adjuster)}`, endsCall: null };
  if (smsText === MESSAGES.clarify(smsWhen) || smsText.length === 0) return { text: SPOKEN.clarify(current), endsCall: null };

  // The model's own clarifying question, which already passed the core's
  // reply screen, or another fixed sentence from the core. It's read aloud
  // with dates and times rewritten, and without symbols or links.
  const spoken = speakable(smsText);
  return { text: spoken.length > 0 ? spoken : SPOKEN.clarify(current), endsCall: null };
};

/**
 * Splits a reply into sentence-sized text tokens for Conversation Relay,
 * which starts speaking on the first token. Each keeps its trailing space.
 */
export const spokenTokens = (text: string): string[] => {
  // A sentence ends at a period or question mark followed by a capital, so
  // "10 a.m. with Corin" stays in one token.
  const sentences = text.trim().split(/(?<=[.?])\s+(?=[A-Z])/).filter((sentence) => sentence.length > 0);
  return sentences.map((sentence, index) => (index < sentences.length - 1 ? `${sentence} ` : sentence));
};
