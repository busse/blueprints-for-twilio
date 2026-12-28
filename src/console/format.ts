// Display formats for the console. Dates and times are shown in the firm's
// time zone, as the firm's staff read their own calendar: December 14,
// 2026 for a date, 2:00pm for a time, and 9:00–11:00am for a range.

import { formatMicroUsd } from "../domain/costs";
import { localDateTime, sameLocalDate, type LocalDate } from "../domain/time";

const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
] as const;

const WEEKDAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"] as const;

const pad = (value: number): string => String(value).padStart(2, "0");

/** `2026-12-14` for a local date. */
export const isoDay = (date: LocalDate): string => `${date.year}-${pad(date.month)}-${pad(date.day)}`;

/** December 14, 2026. */
export const formatLocalDate = (date: LocalDate): string =>
  `${MONTHS[date.month - 1] ?? ""} ${date.day}, ${date.year}`;

/** Monday, December 14, 2026. */
export const formatLocalWeekdayDate = (date: LocalDate & { isoWeekday: number }): string =>
  `${WEEKDAYS[date.isoWeekday - 1] ?? ""}, ${formatLocalDate(date)}`;

/** December 14, 2026, for an instant in the time zone. */
export const formatDate = (iso: string, timeZone: string): string =>
  formatLocalDate(localDateTime(new Date(iso), timeZone));

const meridiem = (hour: number): "am" | "pm" => (hour < 12 ? "am" : "pm");

const clockParts = (hour: number, minute: number): { text: string; meridiem: "am" | "pm" } => {
  const twelveHour = hour % 12 === 0 ? 12 : hour % 12;
  return { text: `${twelveHour}:${pad(minute)}`, meridiem: meridiem(hour) };
};

/** 2:00pm, for an instant in the time zone. */
export const formatClock = (iso: string, timeZone: string): string => {
  const local = localDateTime(new Date(iso), timeZone);
  const parts = clockParts(local.hour, local.minute);
  return `${parts.text}${parts.meridiem}`;
};

/** 2:00pm, for a `HH:MM` or `HH:MM:SS` wall-clock time. */
export const formatTimeOfDay = (time: string): string => {
  const [hour = 0, minute = 0] = time.split(":").map(Number);
  const parts = clockParts(hour, minute);
  return `${parts.text}${parts.meridiem}`;
};

/** `HH:MM` for a time input, from `HH:MM` or `HH:MM:SS`. */
export const timeInputValue = (time: string): string => time.slice(0, 5);

/**
 * 9:00–11:00am when both ends share a half of the day, 11:30am–1:00pm when
 * they do not, and the full dates when the slot ends on another day.
 */
export const formatTimeRange = (startsAt: string, endsAt: string, timeZone: string): string => {
  const start = localDateTime(new Date(startsAt), timeZone);
  const end = localDateTime(new Date(endsAt), timeZone);
  if (!sameLocalDate(start, end)) {
    return `${formatWhen(startsAt, timeZone)} until ${formatWhen(endsAt, timeZone)}`;
  }
  const from = clockParts(start.hour, start.minute);
  const until = clockParts(end.hour, end.minute);
  return from.meridiem === until.meridiem
    ? `${from.text}–${until.text}${until.meridiem}`
    : `${from.text}${from.meridiem}–${until.text}${until.meridiem}`;
};

/** December 14, 2026 at 2:00pm. */
export const formatWhen = (iso: string, timeZone: string): string =>
  `${formatDate(iso, timeZone)} at ${formatClock(iso, timeZone)}`;

/** Monday, December 14, 2026, 9:00–11:00am. */
export const formatSlot = (startsAt: string, endsAt: string, timeZone: string): string => {
  const start = localDateTime(new Date(startsAt), timeZone);
  const end = localDateTime(new Date(endsAt), timeZone);
  if (!sameLocalDate(start, end)) return formatTimeRange(startsAt, endsAt, timeZone);
  return `${formatLocalWeekdayDate(start)}, ${formatTimeRange(startsAt, endsAt, timeZone)}`;
};

/**
 * A time relative to the reader's day: "2:00pm today", "2:00pm tomorrow", or
 * "December 15, 2026 at 2:00pm".
 */
export const formatDue = (iso: string, timeZone: string, now: Date): string => {
  const target = localDateTime(new Date(iso), timeZone);
  const today = localDateTime(now, timeZone);
  const clock = formatClock(iso, timeZone);
  if (sameLocalDate(target, today)) return `${clock} today`;
  const tomorrow = localDateTime(new Date(now.getTime() + 86_400_000), timeZone);
  if (sameLocalDate(target, tomorrow)) return `${clock} tomorrow`;
  return formatWhen(iso, timeZone);
};

/** The zone's long name, such as Eastern Time, or the IANA name when Intl has none. */
export const timeZoneLabel = (timeZone: string, at: Date): string => {
  try {
    return (
      new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "longGeneric" })
        .formatToParts(at)
        .find((part) => part.type === "timeZoneName")?.value ?? timeZone
    );
  } catch {
    return timeZone;
  }
};

/** 90 minutes, 2 hours, 1 day. */
export const formatMinutes = (minutes: number): string => {
  if (minutes % 1440 === 0) return minutes === 1440 ? "1 day" : `${minutes / 1440} days`;
  if (minutes % 60 === 0) return minutes === 60 ? "1 hour" : `${minutes / 60} hours`;
  return minutes === 1 ? "1 minute" : `${minutes.toLocaleString("en-US")} minutes`;
};

/** 2 minutes 41 seconds. */
export const formatSeconds = (seconds: number): string => {
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  const minuteText = minutes === 1 ? "1 minute" : `${minutes} minutes`;
  const secondText = rest === 1 ? "1 second" : `${rest} seconds`;
  if (minutes === 0) return secondText;
  return rest === 0 ? minuteText : `${minuteText} ${secondText}`;
};

/** A count with its noun, such as 1 turn or 3 turns. */
export const countOf = (count: number, singular: string, plural = `${singular}s`): string =>
  `${count.toLocaleString("en-US")} ${count === 1 ? singular : plural}`;

/** (291) 555-0142 for a US number in E.164, and the number as stored otherwise. */
export const formatPhone = (e164: string): string => {
  const match = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(e164);
  return match ? `(${match[1]}) ${match[2]}-${match[3]}` : e164;
};

/** An estimate to the micro-dollar, as the cost report computes it. */
export const formatEstimate = (microUsd: number): string => formatMicroUsd(microUsd);

/** An estimate rounded half up to a hundredth of a cent, for the figure cards. */
export const formatEstimateShort = (microUsd: number): string => {
  const hundredthsOfCent = Math.floor((microUsd + 50) / 100);
  const dollars = Math.floor(hundredthsOfCent / 10_000);
  const fraction = String(hundredthsOfCent % 10_000).padStart(4, "0");
  return `$${dollars.toLocaleString("en-US")}.${fraction}`;
};

/** A share as a whole percentage, rounded half up. */
export const formatShare = (part: number, whole: number): string =>
  whole === 0 ? "0%" : `${Math.floor((part * 200 + whole) / (2 * whole))}%`;
