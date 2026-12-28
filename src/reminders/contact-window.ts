// When a policyholder may be contacted. The pure TypeScript twin of
// reminder_contact_refusal in supabase/migrations/20261212200001_outbound_reminders.sql.
// The database's function is the one that decides: reminders_release calls
// it before any reminder leaves. This twin lets the console say why a
// reminder is waiting, and the stack suite checks the two agree.
//
// The fixed outer limits hold for every firm and no setting changes them.
// Nothing goes out before 8:00am local time, and nothing is released at or
// after 8:50pm, so a call that rings and runs to the voice channel's 10
// minute limit ends by about 9:00pm. A firm's quiet hours can only add to
// that. A quiet window whose start is after its end wraps midnight.

import { localDateTime } from "../domain/time";

/** The first minute of the day contact may start, local time. Fixed for every firm. */
export const FIXED_CONTACT_START = "08:00";

/** The first minute of the evening nothing more is released, local time. Fixed for every firm. */
export const FIXED_CONTACT_END = "20:50";

/** Why contact is refused at a moment. */
export type ContactRefusal = "outside_contact_hours" | "quiet_hours";

const minutesOf = (time: string): number => {
  const [hours, minutes] = time.split(":").map(Number);
  return (hours ?? 0) * 60 + (minutes ?? 0);
};

export const contactRefusal = (input: {
  at: Date;
  /** The policyholder's time zone. Today that's the firm's (docs/reminders.md says why). */
  timeZone: string;
  /** The firm's quiet hours as HH:MM or HH:MM:SS. */
  quietStart: string;
  quietEnd: string;
}): ContactRefusal | null => {
  const local = localDateTime(input.at, input.timeZone);
  const minute = local.hour * 60 + local.minute;
  if (minute < minutesOf(FIXED_CONTACT_START) || minute >= minutesOf(FIXED_CONTACT_END)) return "outside_contact_hours";
  const start = minutesOf(input.quietStart);
  const end = minutesOf(input.quietEnd);
  if (start < end && minute >= start && minute < end) return "quiet_hours";
  if (start > end && (minute >= start || minute < end)) return "quiet_hours";
  return null;
};
