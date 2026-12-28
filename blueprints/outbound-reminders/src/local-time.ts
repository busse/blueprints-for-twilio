// Dates as the customer hears them, in the business's time zone. Cut from
// the working demo's src/domain/time.ts and src/agent/messages.ts.

export type LocalDateTime = { year: number; month: number; day: number; hour: number; minute: number; isoWeekday: number };

export const WEEKDAY_NAMES = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"] as const;
const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

export const localDateTime = (instant: Date, timeZone: string): LocalDateTime => {
  const parts = new Map(
    new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric" })
      .formatToParts(instant)
      .map((part) => [part.type, Number(part.value)] as const),
  );
  const year = parts.get("year") ?? 0;
  const month = parts.get("month") ?? 0;
  const day = parts.get("day") ?? 0;
  const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  return { year, month, day, hour: parts.get("hour") ?? 0, minute: parts.get("minute") ?? 0, isoWeekday: weekday === 0 ? 7 : weekday };
};

/** "10:00am", "1:30pm": 12-hour time with no space. */
export const formatClock = (hour: number, minute: number): string =>
  `${hour % 12 === 0 ? 12 : hour % 12}:${String(minute).padStart(2, "0")}${hour < 12 ? "am" : "pm"}`;

/** "Thursday, December 17 at 10:00am" in the business's time zone. */
export const formatWhen = (iso: string, timeZone: string): string => {
  const local = localDateTime(new Date(iso), timeZone);
  return `${WEEKDAY_NAMES[local.isoWeekday - 1]}, ${MONTH_NAMES[local.month - 1]} ${local.day} at ${formatClock(local.hour, local.minute)}`;
};
