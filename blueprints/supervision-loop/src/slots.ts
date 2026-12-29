// Open-slot candidates and wall-clock time in a firm's time zone, as pure
// logic with no I/O and no clock. A candidate keeps the appointment's length,
// sits on a firm-local weekday inside business hours, starts at least two
// hours from now, and overlaps none of the adjuster's other appointments.
// Active guidance, when the request carries its constraint, removes slots
// before they count toward a day's limit or the request's.

export type LocalDate = { year: number; month: number; day: number };
export type LocalDateTime = LocalDate & { hour: number; minute: number; second: number; isoWeekday: number };
export type Interval = { startsAt: string; endsAt: string };

const formatters = new Map<string, Intl.DateTimeFormat>();

const formatterFor = (timeZone: string): Intl.DateTimeFormat => {
  const cached = formatters.get(timeZone);
  if (cached) return cached;
  const created = new Intl.DateTimeFormat("en-US", {
    timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
  });
  formatters.set(timeZone, created);
  return created;
};

/** 1 for Monday through 7 for Sunday, as in Postgres `extract(isodow ...)`. */
export const isoWeekdayOf = (date: LocalDate): number => {
  const sundayIsZero = new Date(Date.UTC(date.year, date.month - 1, date.day)).getUTCDay();
  return sundayIsZero === 0 ? 7 : sundayIsZero;
};

/** The wall-clock date and time of an instant in a time zone. */
export const localDateTime = (instant: Date, timeZone: string): LocalDateTime => {
  const parts = new Map(formatterFor(timeZone).formatToParts(instant).map((part) => [part.type, Number(part.value)] as const));
  const date = { year: parts.get("year") ?? 0, month: parts.get("month") ?? 0, day: parts.get("day") ?? 0 };
  return { ...date, hour: parts.get("hour") ?? 0, minute: parts.get("minute") ?? 0, second: parts.get("second") ?? 0, isoWeekday: isoWeekdayOf(date) };
};

/** Minutes since local midnight for a `HH:MM` or `HH:MM:SS` value. */
export const minutesOfDay = (time: string): number => {
  const [hours = 0, minutes = 0] = time.split(":").map(Number);
  return hours * 60 + minutes;
};

export const addCalendarDays = (date: LocalDate, days: number): LocalDate => {
  const moved = new Date(Date.UTC(date.year, date.month - 1, date.day + days));
  return { year: moved.getUTCFullYear(), month: moved.getUTCMonth() + 1, day: moved.getUTCDate() };
};

/** The instant at which a time zone's clocks show the date and minute. In a daylight-saving gap it lands just after. */
export const zonedInstant = (date: LocalDate, minutes: number, timeZone: string): Date => {
  const target = Date.UTC(date.year, date.month - 1, date.day) + minutes * 60_000;
  let guess = target;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const shown = localDateTime(new Date(guess), timeZone);
    const shownAsUtc = Date.UTC(shown.year, shown.month - 1, shown.day) + (shown.hour * 3600 + shown.minute * 60 + shown.second) * 1000;
    if (shownAsUtc === target) break;
    guess += target - shownAsUtc;
  }
  return new Date(guess);
};

const WEEKDAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** "Tuesday, March 2 at 1:00pm" in the firm's time zone, as the style guide writes times. */
export const formatWhen = (iso: string, timeZone: string): string => {
  const local = localDateTime(new Date(iso), timeZone);
  const clock = `${local.hour % 12 === 0 ? 12 : local.hour % 12}:${String(local.minute).padStart(2, "0")}${local.hour < 12 ? "am" : "pm"}`;
  return `${WEEKDAYS[local.isoWeekday - 1]}, ${MONTHS[local.month - 1]} ${local.day} at ${clock}`;
};

/** The assistant books nothing that starts sooner than this. A supervisor may. */
export const LEAD_TIME_MS = 2 * 60 * 60 * 1000;
const STEP_MINUTES = 60;
const HORIZON_DAYS = 30;
const SLOTS_PER_DAY = 2;

export const candidateSlots = (input: {
  appointment: Interval;
  firm: { timeZone: string; opensAt: string; closesAt: string };
  /** The adjuster's other active appointments. */
  busy: readonly Interval[];
  partOfDay: "morning" | "afternoon" | "any";
  /** Active guidance's constraint. Absent means no guidance applies. */
  fits?: (slot: Interval) => boolean;
  now: Date;
  limit: number;
}): Interval[] => {
  const { appointment, firm, now } = input;
  const durationMs = new Date(appointment.endsAt).getTime() - new Date(appointment.startsAt).getTime();
  const tomorrow = addCalendarDays(localDateTime(now, firm.timeZone), 1);
  const opens = minutesOfDay(firm.opensAt);
  const closes = minutesOfDay(firm.closesAt);
  const found: Interval[] = [];
  for (let offset = 0; offset < HORIZON_DAYS && found.length < input.limit; offset += 1) {
    const day = addCalendarDays(tomorrow, offset);
    if (isoWeekdayOf(day) > 5) continue;
    let onThisDay = 0;
    for (let minutes = opens; minutes < closes && onThisDay < SLOTS_PER_DAY && found.length < input.limit; minutes += STEP_MINUTES) {
      if (input.partOfDay !== "any" && input.partOfDay !== (minutes < 12 * 60 ? "morning" : "afternoon")) continue;
      const start = zonedInstant(day, minutes, firm.timeZone);
      const end = new Date(start.getTime() + durationMs);
      const slot = { startsAt: start.toISOString(), endsAt: end.toISOString() };
      if (start.getTime() < now.getTime() + LEAD_TIME_MS) continue;
      const endLocal = localDateTime(end, firm.timeZone);
      if (endLocal.hour * 60 + endLocal.minute > closes) continue;
      if (slot.startsAt === new Date(appointment.startsAt).toISOString()) continue;
      if (input.busy.some((other) => new Date(other.startsAt) < end && new Date(other.endsAt) > start)) continue;
      if (input.fits && !input.fits(slot)) continue;
      found.push(slot);
      onThisDay += 1;
    }
  }
  return found;
};
