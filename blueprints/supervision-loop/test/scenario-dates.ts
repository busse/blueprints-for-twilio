// When the scenario happens. Its dates follow the current date, because the
// database refuses a time that has passed. The tests' clock reads 10:00am in
// New York on the Monday after today. Every time below is later that week,
// so it's always ahead, the first open day is always a Tuesday, and
// no clock changes between two of them, since New York and Chicago change
// theirs on a Sunday.

import type { Slot } from "../src/guidance";
import { addCalendarDays, isoWeekdayOf, localDateTime, zonedInstant, type LocalDate } from "../src/slots";

const NEW_YORK = "America/New_York";
const CHICAGO = "America/Chicago";

export type ScenarioDates = {
  /** Monday at 10:00am in New York and 9:00am in Chicago. */
  now: Date;
  /** Where each firm's inspection starts out: that Friday, 2pm to 4pm firm time. */
  booked: Readonly<Record<"quarrystone" | "cobalt-fen", Slot>>;
  /** Tuesday at 8:00am in New York, Quarrystone's first open time. */
  morning: Slot;
  /** Tuesday at 1:00pm in New York, the first time the contractor can attend. */
  afternoon: Slot;
  /** Tuesday at 8:00am in Chicago, Cobalt Fen's first open time. */
  cobaltFenMorning: Slot;
};

const twoHoursFrom = (day: LocalDate, hour: number, timeZone: string): Slot => ({
  startsAt: zonedInstant(day, hour * 60, timeZone).toISOString(),
  endsAt: zonedInstant(day, (hour + 2) * 60, timeZone).toISOString(),
});

export const scenarioDatesFrom = (today: Date): ScenarioDates => {
  const date = localDateTime(today, NEW_YORK);
  const monday = addCalendarDays(date, 8 - isoWeekdayOf(date));
  const tuesday = addCalendarDays(monday, 1);
  const friday = addCalendarDays(monday, 4);
  return {
    now: zonedInstant(monday, 10 * 60, NEW_YORK),
    booked: { quarrystone: twoHoursFrom(friday, 14, NEW_YORK), "cobalt-fen": twoHoursFrom(friday, 14, CHICAGO) },
    morning: twoHoursFrom(tuesday, 8, NEW_YORK),
    afternoon: twoHoursFrom(tuesday, 13, NEW_YORK),
    cobaltFenMorning: twoHoursFrom(tuesday, 8, CHICAGO),
  };
};
