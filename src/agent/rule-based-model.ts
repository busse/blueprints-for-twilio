// A deterministic LanguageModel for local runs and tests, so the channel
// can run end to end with no model provider and no key. It reads only the
// latest policyholder message and picks at most one tool by a few plain
// rules. It isn't meant to understand anyone. It exercises the same tools,
// executor, guardrails, and database calls a real model would reach.
//
// A request that names a day or a part of the week ("Friday morning",
// "tomorrow", "next week", "the weekend", "after hours", "evening") gets
// the tool calls a real model would make. A day open slots can satisfy
// asks list_open_slots from that date. A weekend day at a firm whose
// weekends need approval, or an evening or after-hours time, files a
// proposal for that day. The date comes from the "Now" line in the firm
// records section of the system prompt, which the conversation core writes
// from the firm's own clock and time zone. Nothing here decides what's
// allowed: the executor and the database still check every call.
//
// It also answers the topic classifier's one question, from the keyword
// layer's own topic detection, so a local run never calls a provider for
// that either.

import { addCalendarDays, type LocalDate } from "../domain/time";
import { detectTopics } from "./guardrail";
import type { LanguageModel, ModelRequest, ModelResponse } from "./model";
import { agreesToVisit } from "./plain-intents";
import { CLASSIFIER_INSTRUCTIONS } from "./topic-classifier";

export const RULE_BASED_MODEL_NAME = "rule-based-model";

const MESSAGE_BODY = /<policyholder_message>\n([\s\S]*?)\n<\/policyholder_message>/;

/** The text of the last policyholder message in the request, lowercased. */
const latestMessage = (request: ModelRequest): string => {
  for (let index = request.messages.length - 1; index >= 0; index -= 1) {
    const message = request.messages[index];
    if (message?.role === "user") return (MESSAGE_BODY.exec(message.text)?.[1] ?? message.text).toLowerCase();
  }
  return "";
};

type Reply = { text: string } | { tool: string; arguments: Record<string, unknown> };

const SLOT_WORDS: Record<string, string> = { "1": "slot-1", "2": "slot-2", "3": "slot-3", first: "slot-1", second: "slot-2", third: "slot-3" };

/** Words that can agree to the visit on a day the message names. agreesToVisit decides whether to confirm. */
const CONFIRM_WORDS = /\b(yes|yep|confirm\w*|works|ok|okay|sounds good|see you)\b/;
const MOVE_WORDS = /\b(move|reschedule|another|different|change|later|earlier|other time|other day)\b/;

// ------------------------------------------------------------ the firm's calendar

/** What the rules read from the firm records section of the system prompt. */
export type FirmCalendar = {
  today: LocalDate;
  /** 1 for Monday through 7 for Sunday. */
  isoWeekday: number;
  /** The closing time as HH:MM, firm-local. */
  closingTime: string;
  weekendsAllowed: boolean;
};

const NOW_LINE = /^Now: .*\((\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}\)$/m;
const HOURS_LINE = /^Business hours: \d{1,2}:\d{2}(?:am|pm) to (\d{1,2}):(\d{2})(am|pm), (weekends allowed|weekends need approval)$/m;

const isoWeekdayOf = (date: LocalDate): number => {
  const sundayFirst = new Date(Date.UTC(date.year, date.month - 1, date.day)).getUTCDay();
  return sundayFirst === 0 ? 7 : sundayFirst;
};

/** Reads the firm's date, closing time, and weekend rule, or null when the prompt lacks them. */
export const readFirmCalendar = (systemPrompt: string): FirmCalendar | null => {
  const now = NOW_LINE.exec(systemPrompt);
  if (!now) return null;
  const today = { year: Number(now[1]), month: Number(now[2]), day: Number(now[3]) };
  const hours = HOURS_LINE.exec(systemPrompt);
  let closingTime = "18:00";
  if (hours) {
    const hour12 = Number(hours[1]) % 12;
    const hour = hours[3] === "pm" ? hour12 + 12 : hour12;
    closingTime = `${String(hour).padStart(2, "0")}:${hours[2]}`;
  }
  return { today, isoWeekday: isoWeekdayOf(today), closingTime, weekendsAllowed: hours?.[4] === "weekends allowed" };
};

// ------------------------------------------------------------ days in the message

const WEEKDAY_NAMES = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"] as const;

type PartOfDay = "morning" | "afternoon" | "evening";

/** What a message asks for: a day, a part of the day, or both. */
export type DayRequest = {
  /** How the day was named, for the proposal's summary. */
  dayWords: string | null;
  date: LocalDate;
  partOfDay: PartOfDay | null;
};

const localDateText = (date: LocalDate): string =>
  `${date.year}-${String(date.month).padStart(2, "0")}-${String(date.day).padStart(2, "0")}`;

/** The first date strictly after `from` that falls on the ISO weekday. */
const nextWeekdayAfter = (from: LocalDate, fromWeekday: number, wanted: number): LocalDate =>
  addCalendarDays(from, ((wanted - fromWeekday + 6) % 7) + 1);

/**
 * Finds a named day or part of the week in a lowercased message, or null.
 * Greetings ("good morning") don't count, and neither does punctuation, so
 * a transcription without it reads the same.
 */
export const readDayRequest = (message: string, calendar: FirmCalendar): DayRequest | null => {
  const text = ` ${message.replace(/[^a-z0-9\s]/g, " ").replace(/\bgood (morning|afternoon|evening|night)\b/g, " ")} `.replace(/\s+/g, " ");
  const weekdayMatch = new RegExp(`\\b(${WEEKDAY_NAMES.join("|")})s?\\b`).exec(text);
  const nextWeek = /\bnext week\b/.test(text);
  const weekend = /\b(the )?weekends?\b/.test(text);
  const tomorrow = /\btomorrow\b/.test(text);
  const partOfDay: PartOfDay | null = /\b(evening|evenings|after hours|after work)\b/.test(text)
    ? "evening"
    : /\bmorning\b/.test(text)
      ? "morning"
      : /\bafternoon\b/.test(text)
        ? "afternoon"
        : null;

  const { today, isoWeekday } = calendar;
  if (weekdayMatch?.[1]) {
    const wanted = WEEKDAY_NAMES.indexOf(weekdayMatch[1] as (typeof WEEKDAY_NAMES)[number]) + 1;
    // "Tuesday next week" is the Tuesday on or after next Monday.
    const from = nextWeek ? addCalendarDays(nextWeekdayAfter(today, isoWeekday, 1), -1) : today;
    const fromWeekday = nextWeek ? 7 : isoWeekday;
    const name = weekdayMatch[1].charAt(0).toUpperCase() + weekdayMatch[1].slice(1);
    return { dayWords: name, date: nextWeekdayAfter(from, fromWeekday, wanted), partOfDay };
  }
  if (weekend) return { dayWords: "the weekend", date: nextWeekdayAfter(today, isoWeekday, 6), partOfDay };
  if (tomorrow) return { dayWords: "tomorrow", date: addCalendarDays(today, 1), partOfDay };
  if (nextWeek) return { dayWords: "next week", date: nextWeekdayAfter(today, isoWeekday, 1), partOfDay };
  if (partOfDay === "evening") return { dayWords: null, date: addCalendarDays(today, 1), partOfDay };
  return null;
};

/** Words that make a message that also sounds like a yes a request for a change. */
const REQUEST_WORDS =
  /\b(move|reschedule|another|different|change|instead|rather|prefer|better|switch|can you|could you|can we|could we|can i|could i|what about|how about|come|available|free)\b/;

/** The tool call a real model would make for a request that names a day, or null. */
const decideForDay = (message: string, calendar: FirmCalendar | null): Reply | null => {
  if (!calendar) return null;
  const request = readDayRequest(message, calendar);
  if (!request) return null;
  // "Yes, Wednesday works" confirms. "Friday works better" asks for Friday.
  if (CONFIRM_WORDS.test(message) && !REQUEST_WORDS.test(message)) return null;
  const isWeekend = isoWeekdayOf(request.date) >= 6;
  const evening = request.partOfDay === "evening";
  if ((isWeekend && !calendar.weekendsAllowed) || evening) {
    const time = evening ? calendar.closingTime : request.partOfDay === "afternoon" ? "14:00" : "10:00";
    const when =
      request.dayWords === null ? "an evening" : request.partOfDay ? `${request.dayWords} in the ${request.partOfDay}` : request.dayWords;
    return {
      tool: "file_proposal",
      arguments: {
        change: "move",
        requested_start_local: `${localDateText(request.date)}T${time}`,
        request_summary: `Asked to move the inspection to ${when}.`,
      },
    };
  }
  return {
    tool: "list_open_slots",
    arguments: {
      earliest_date: localDateText(request.date),
      ...(request.partOfDay === "morning" || request.partOfDay === "afternoon" ? { part_of_day: request.partOfDay } : {}),
    },
  };
};

/** The rules, in order. The first that matches wins. */
const decide = (text: string, calendar: FirmCalendar | null): Reply => {
  if (/\bcancel\w*\b/.test(text)) {
    return { tool: "file_proposal", arguments: { change: "cancel", request_summary: "Asked to cancel the inspection." } };
  }
  if (/\b(person|human|someone|representative|call me)\b/.test(text)) {
    return { tool: "hand_off_to_person", arguments: { reason: "asked_for_person", summary: "Asked to talk to a person." } };
  }
  const slot = /^\s*(?:slot[\s-]*)?([123])\b|\b(first|second|third)\b/.exec(text);
  const slotId = slot ? SLOT_WORDS[slot[1] ?? slot[2] ?? ""] : undefined;
  if (slotId) return { tool: "reschedule_appointment", arguments: { slot_id: slotId } };
  const forDay = decideForDay(text, calendar);
  if (forDay) return forDay;
  if (MOVE_WORDS.test(text)) {
    return { tool: "list_open_slots", arguments: {} };
  }
  if (agreesToVisit(text)) {
    return { tool: "confirm_appointment", arguments: {} };
  }
  return { text: "Would you like to confirm your inspection, or move it to another time?" };
};

export const createRuleBasedModel = (): LanguageModel => {
  let calls = 0;
  return async (request): Promise<ModelResponse> => {
    calls += 1;
    const base = { model: RULE_BASED_MODEL_NAME, usage: { inputTokens: 0, outputTokens: 0 }, latencyMs: 0 };
    if (request.systemPrompt === CLASSIFIER_INSTRUCTIONS) {
      return { ...base, output: { kind: "text", text: detectTopics(latestMessage(request)).length > 0 ? "yes" : "no" } };
    }
    // After a tool result the model only asks which slot works.
    if (request.messages.at(-1)?.role === "tool_results") {
      return { ...base, output: { kind: "text", text: "Which of those times works for you?" } };
    }
    const reply = decide(latestMessage(request), readFirmCalendar(request.systemPrompt));
    if ("text" in reply) return { ...base, output: { kind: "text", text: reply.text } };
    return {
      ...base,
      output: {
        kind: "tool_calls",
        text: "",
        toolCalls: [{ id: `rule-call-${calls}`, name: reply.tool, arguments: reply.arguments }],
      },
    };
  };
};
