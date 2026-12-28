// Wall-clock time in a firm's time zone, with no I/O and no clock. The
// policy twin (src/domain/policy.ts) uses it to read a slot the way the
// database does with `at time zone`, and the seed plan uses it to place
// slots on business days at local times. It relies only on Intl, which
// Node.js and Workers both provide.

export type LocalDate = { year: number; month: number; day: number };

export type LocalDateTime = LocalDate & {
  hour: number;
  minute: number;
  second: number;
  /** 1 is Monday and 7 is Sunday, as in Postgres `extract(isodow ...)`. */
  isoWeekday: number;
};

const formatters = new Map<string, Intl.DateTimeFormat>();

const formatterFor = (timeZone: string): Intl.DateTimeFormat => {
  const cached = formatters.get(timeZone);
  if (cached) return cached;
  const created = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  formatters.set(timeZone, created);
  return created;
};

/** Day of the week for a calendar date, 1 for Monday through 7 for Sunday. */
export const isoWeekdayOf = (date: LocalDate): number => {
  const sundayIsZero = new Date(Date.UTC(date.year, date.month - 1, date.day)).getUTCDay();
  return sundayIsZero === 0 ? 7 : sundayIsZero;
};

/** The wall-clock date and time of an instant in a time zone. */
export const localDateTime = (instant: Date, timeZone: string): LocalDateTime => {
  const parts = new Map(
    formatterFor(timeZone)
      .formatToParts(instant)
      .map((part) => [part.type, Number(part.value)] as const),
  );
  const date = {
    year: parts.get("year") ?? 0,
    month: parts.get("month") ?? 0,
    day: parts.get("day") ?? 0,
  };
  return {
    ...date,
    hour: parts.get("hour") ?? 0,
    minute: parts.get("minute") ?? 0,
    second: parts.get("second") ?? 0,
    isoWeekday: isoWeekdayOf(date),
  };
};

/** Seconds since local midnight for a `HH:MM` or `HH:MM:SS` value. */
export const secondsOfDay = (time: string): number => {
  const [hours = 0, minutes = 0, seconds = 0] = time.split(":").map(Number);
  return hours * 3600 + minutes * 60 + seconds;
};

export const sameLocalDate = (left: LocalDate, right: LocalDate): boolean =>
  left.year === right.year && left.month === right.month && left.day === right.day;

export const addCalendarDays = (date: LocalDate, days: number): LocalDate => {
  const moved = new Date(Date.UTC(date.year, date.month - 1, date.day + days));
  return { year: moved.getUTCFullYear(), month: moved.getUTCMonth() + 1, day: moved.getUTCDate() };
};

/**
 * Moves a date by whole weekdays, skipping Saturdays and Sundays. A
 * negative count moves back. Zero returns the date unchanged.
 */
export const addBusinessDays = (date: LocalDate, businessDays: number): LocalDate => {
  const step = businessDays < 0 ? -1 : 1;
  let remaining = Math.abs(businessDays);
  let current = date;
  while (remaining > 0) {
    current = addCalendarDays(current, step);
    if (isoWeekdayOf(current) <= 5) remaining -= 1;
  }
  return current;
};

/** The first date after the given one that falls on the given weekday. */
export const nextWeekday = (date: LocalDate, isoWeekday: number): LocalDate => {
  let current = addCalendarDays(date, 1);
  while (isoWeekdayOf(current) !== isoWeekday) current = addCalendarDays(current, 1);
  return current;
};

/**
 * The instant at which a time zone's clocks show the given date and
 * `HH:MM` time. In a daylight-saving gap the result lands just after it.
 */
export const zonedInstant = (date: LocalDate, time: string, timeZone: string): Date => {
  const target = Date.UTC(date.year, date.month - 1, date.day) + secondsOfDay(time) * 1000;
  let guess = target;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const shown = localDateTime(new Date(guess), timeZone);
    const shownAsUtc =
      Date.UTC(shown.year, shown.month - 1, shown.day) +
      (shown.hour * 3600 + shown.minute * 60 + shown.second) * 1000;
    if (shownAsUtc === target) break;
    guess += target - shownAsUtc;
  }
  return new Date(guess);
};
