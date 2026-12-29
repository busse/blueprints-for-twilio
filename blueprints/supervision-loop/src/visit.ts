// What to tell a supervisor about the visit a flag is about, in sentences.
// A ruling changes later conversations and never the visit itself, so these
// follow the appointment as it is when the page loads. The pages and
// `make rule` share them. Pure logic, with no I/O and no clock.

import type { StaffFlag } from "./database";
import type { SupervisionVerdict } from "./flags";
import { fitsWindows, type AvailabilityWindow, type GuidanceAppointmentKind } from "./guidance";
import { formatWhen, minutesOfDay } from "./slots";

export const APPOINTMENTS: Record<GuidanceAppointmentKind, { one: string; many: string }> = {
  inspection: { one: "inspection", many: "inspections" },
  policy_review: { one: "policy review", many: "policy reviews" },
};

/** The contractor's hours, the firm's time zone, and the moment the page is read. */
export type VisitSetting = { hours: readonly AvailabilityWindow[]; timeZone: string; now: Date };

type Appointment = NonNullable<StaffFlag["appointment"]>;
type VisitState =
  | { name: "not_stored" }
  | { name: "canceled" | "completed" | "passed" | "fits" | "outside_hours" | "no_hours" | "no_contractor"; appointment: Appointment };

export const visitStateOf = (flag: StaffFlag, { hours, timeZone, now }: VisitSetting): VisitState => {
  const { appointment } = flag;
  if (!appointment) return { name: "not_stored" };
  if (appointment.status === "cancelled") return { name: "canceled", appointment };
  if (appointment.status === "completed") return { name: "completed", appointment };
  if (Date.parse(appointment.startsAt) <= now.getTime()) return { name: "passed", appointment };
  if (!appointment.contractorPhone) return { name: "no_contractor", appointment };
  if (hours.length === 0) return { name: "no_hours", appointment };
  return { name: fitsWindows(appointment, hours, timeZone) ? "fits" : "outside_hours", appointment };
};

const customerOf = (flag: StaffFlag): string => flag.policyholder?.name ?? "the customer";
const otherPersonOf = (flag: StaffFlag): string => (flag.operatorResult["third_party"] === "contractor" ? "the contractor" : "the other person who has to be there");

/** "Donna Keller's inspection" */
export const visitTitle = (flag: StaffFlag): string => `${flag.policyholder?.name ?? "A customer"}'s ${flag.appointment ? APPOINTMENTS[flag.appointment.kind].one : "visit"}`;

/** What the check found, in one sentence. */
export const problemOf = (flag: StaffFlag): string => `The assistant moved this visit without checking that ${otherPersonOf(flag)} could come.`;

// ------------------------------------------------------------ hours

const clock = (minutes: number, withHalf: boolean): string => {
  const hour = Math.floor(minutes / 60) % 24;
  const past = minutes % 60 === 0 ? "" : `:${String(minutes % 60).padStart(2, "0")}`;
  return `${hour % 12 === 0 ? 12 : hour % 12}${past}${withHalf ? (hour < 12 ? "am" : "pm") : ""}`;
};

/** "1 to 5pm", or "8am to 12pm" when the halves of the day differ. */
const span = ({ startsAt, endsAt }: AvailabilityWindow): string => {
  const [start, end] = [minutesOfDay(startsAt), minutesOfDay(endsAt)];
  return `${clock(start, start < 720 !== end < 720)} to ${clock(end, true)}`;
};

const DAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];

/** "weekdays, 1 to 5pm". Neighboring days with the same hours are joined. Empty when there are none. */
export const hoursText = (windows: readonly AvailabilityWindow[]): string => {
  const inOrder = [...windows].sort((left, right) => minutesOfDay(left.startsAt) - minutesOfDay(right.startsAt));
  const runs = DAYS.reduce<{ first: number; last: number; hours: string }[]>((found, _day, index) => {
    const hours = inOrder.filter(({ weekday }) => weekday === index + 1).map(span).join(" and ");
    const previous = found.at(-1);
    if (hours === "") return found;
    if (previous?.last === index - 1 && previous.hours === hours) return [...found.slice(0, -1), { ...previous, last: index }];
    return [...found, { first: index, last: index, hours }];
  }, []);
  const daysOf = ({ first, last }: { first: number; last: number }) => (first === 0 && last === 4 ? "weekdays" : first === last ? DAYS[first] : `${DAYS[first]} to ${DAYS[last]}`);
  return runs.map((run) => `${daysOf(run)}, ${run.hours}`).join(", and ");
};

// ------------------------------------------------------------ the visit now

/** One line for a list: when the visit is booked now. */
export const visitTime = (flag: StaffFlag, timeZone: string): string => {
  const { appointment } = flag;
  if (!appointment) return "No visit is stored with this flag.";
  const when = formatWhen(appointment.startsAt, timeZone);
  if (appointment.status === "cancelled") return `Canceled. It was booked for ${when}.`;
  return appointment.status === "completed" ? `Completed. It was booked for ${when}.` : `Booked for ${when}.`;
};

/** Whose visit it is, when it's booked now, and who has to be there with their hours. */
export const visitNow = (flag: StaffFlag, setting: VisitSetting): string[] => {
  const state = visitStateOf(flag, setting);
  if (state.name === "not_stored") return [`No visit is stored with this flag, so this page can't show when ${customerOf(flag)}'s visit is booked.`];
  const { appointment } = state;
  const when = `${formatWhen(appointment.startsAt, setting.timeZone)}${appointment.adjusterName ? `, with ${appointment.adjusterName}` : ""}`;
  const booked =
    state.name === "canceled" ? `${visitTitle(flag)} was canceled. It was booked for ${when}.`
    : state.name === "completed" ? `${visitTitle(flag)} is completed. It was booked for ${when}.`
    : state.name === "passed" ? `${visitTitle(flag)} was booked for ${when}. That time has passed.`
    : `${visitTitle(flag)} is booked for ${when}.`;
  if (!appointment.contractorPhone) return [booked];
  const contractor = setting.hours.length === 0 ? "A contractor has to be there too, with no hours on file." : `A contractor has to be there too, and works ${hoursText(setting.hours)}.`;
  const fit = state.name === "outside_hours" ? ["The visit is outside those hours."] : state.name === "fits" ? ["The visit fits those hours."] : [];
  return [booked, contractor, ...fit];
};

/**
 * What is still true of the visit after a ruling. Only a problem that is
 * still there asks someone to do something. "Still" goes with the hours and
 * not with the time, because the visit may have moved to another bad time.
 */
export const visitAfterRuling = (flag: StaffFlag, verdict: SupervisionVerdict, setting: VisitSetting): string[] => {
  const state = visitStateOf(flag, setting);
  const isProblem = verdict === "problem";
  const customer = customerOf(flag);
  if (state.name === "not_stored") return ["No visit is stored with this flag, so this page can't say whether one is booked at a wrong time.", ...(isProblem ? [`Someone needs to look up ${customer}'s visits.`] : [])];
  const when = formatWhen(state.appointment.startsAt, setting.timeZone);
  switch (state.name) {
    case "canceled": return ["This visit was canceled."];
    case "completed": return ["This visit is marked as completed."];
    case "passed": return [`This visit was booked for ${when}, and that time has passed.`];
    case "fits": return [`This visit is now booked for ${when}, which fits the contractor's hours.`];
    case "outside_hours": return [`This visit is still booked outside the contractor's hours, for ${when}.`, ...(isProblem ? [`The ruling didn't move it. Someone needs to contact ${customer}.`] : [])];
    case "no_hours": return [`This visit is booked for ${when}. The contractor has no hours on file, so this page can't tell whether that time fits.`, ...(isProblem ? ["Someone needs to check with the contractor."] : [])];
    case "no_contractor": return [`This visit is booked for ${when}. No contractor is stored with it, so this page can't tell whether that time suits everyone.`, ...(isProblem ? [`Someone needs to check with ${customer}.`] : [])];
  }
};
