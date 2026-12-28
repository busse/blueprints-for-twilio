// Open-slot candidates, as pure logic with no I/O and no clock. Both ports
// use it. A candidate keeps the appointment's adjuster and length, sits on
// a firm-local business day inside business hours and before the
// inspection deadline, starts at least two hours from now, and overlaps
// none of the adjuster's other active appointments. checkPolicy (the twin
// of policy_check) must say within_policy. The Supabase port then asks the
// database's policy_check about each candidate before offering it, and
// appointment_reschedule checks again when the policyholder picks one.
// Active guidance, when the request carries its constraint, removes slots
// before they count toward a day's or the request's limit.

import { checkPolicy, type SchedulingPolicy } from "../domain/policy";
import { addCalendarDays, localDateTime, secondsOfDay, zonedInstant, type LocalDate } from "../domain/time";
import type { ConversationContext, OpenSlot, SlotRequest } from "./ports";

export type Interval = { startsAt: string; endsAt: string };

const LEAD_TIME_MS = 2 * 60 * 60 * 1000;
const STEP_MINUTES = 60;
const HORIZON_DAYS = 30;
const SLOTS_PER_DAY = 2;

const parseLocalDate = (value: string): LocalDate | null => {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return null;
  return { year: Number(match[1]), month: Number(match[2]), day: Number(match[3]) };
};

const compareDates = (left: LocalDate, right: LocalDate): number =>
  left.year - right.year || left.month - right.month || left.day - right.day;

const timeOf = (totalMinutes: number): string =>
  `${String(Math.floor(totalMinutes / 60)).padStart(2, "0")}:${String(totalMinutes % 60).padStart(2, "0")}`;

export const candidateSlots = (input: {
  context: ConversationContext;
  policy: SchedulingPolicy;
  /** Postal codes in every territory the appointment's adjuster covers. */
  adjusterPostalCodes: readonly string[];
  /** The adjuster's other active appointments. */
  busy: readonly Interval[];
  request: SlotRequest;
  now: Date;
  /** How many candidates to return at most. */
  limit: number;
}): OpenSlot[] => {
  const { context, policy, request, now } = input;
  const { appointment } = context;
  const durationMs = new Date(appointment.endsAt).getTime() - new Date(appointment.startsAt).getTime();
  const today = localDateTime(now, policy.timeZone);
  const requestedStart = request.earliestDate ? parseLocalDate(request.earliestDate) : null;
  let date: LocalDate = addCalendarDays(today, 1);
  if (requestedStart && compareDates(requestedStart, date) > 0) date = requestedStart;

  const openMinutes = Math.floor(secondsOfDay(policy.businessHoursStart) / 60);
  const closeMinutes = Math.floor(secondsOfDay(policy.businessHoursEnd) / 60);
  const found: OpenSlot[] = [];

  for (let dayOffset = 0; dayOffset < HORIZON_DAYS && found.length < input.limit; dayOffset += 1) {
    const day = addCalendarDays(date, dayOffset);
    let onThisDay = 0;
    for (let minutes = openMinutes; minutes < closeMinutes && found.length < input.limit; minutes += STEP_MINUTES) {
      if (onThisDay >= SLOTS_PER_DAY) break;
      const local = minutes < 12 * 60 ? "morning" : "afternoon";
      if (request.partOfDay !== "any" && request.partOfDay !== local) continue;
      const start = zonedInstant(day, timeOf(minutes), policy.timeZone);
      const end = new Date(start.getTime() + durationMs);
      if (start.getTime() < now.getTime() + LEAD_TIME_MS) continue;
      if (start.toISOString() === new Date(appointment.startsAt).toISOString()) continue;
      const verdict = checkPolicy({
        policy,
        appointment: { adjusterId: appointment.adjusterId, inspectionDeadline: appointment.inspectionDeadline },
        policyholderPostalCode: context.policyholder.postalCode,
        requestedAdjusterPostalCodes: input.adjusterPostalCodes,
        request: { change: "move", startsAt: start.toISOString(), endsAt: end.toISOString(), adjusterId: appointment.adjusterId },
      });
      if (verdict.decision !== "within_policy") continue;
      const overlaps = input.busy.some(
        (interval) =>
          new Date(interval.startsAt).getTime() < end.getTime() && new Date(interval.endsAt).getTime() > start.getTime(),
      );
      if (overlaps) continue;
      const slot = { startsAt: start.toISOString(), endsAt: end.toISOString() };
      if (request.fits && !request.fits(slot)) continue;
      found.push({ startsAt: start.toISOString(), endsAt: end.toISOString() });
      onThisDay += 1;
    }
  }
  return found;
};
