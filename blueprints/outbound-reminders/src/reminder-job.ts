// The reminders job. The Worker's cron runs it every minute (worker.ts),
// with the service role.
//
// 1. Schedule: reminders_schedule makes a reminder for each upcoming visit
//    inside the lead time, one per channel the business uses.
// 2. Release: reminders_release takes the reminders that are due and may
//    go now, for the channels that have a port. The database checks every
//    rule (consent, opt-out, the fixed contact hours, quiet hours, the visit,
//    and the attempts) and moves each one it releases from pending to
//    sending under a row lock that skips rows another run holds. So two
//    runs at once never take the same reminder.
// 3. Place: each released reminder goes to its port. A call that Twilio
//    accepted waits for its outcome, which the call's routes record. A text
//    is done once its sender takes it. A port that fails or throws stores a
//    short code, and the reminder tries again after the business's spacing.
//    When the database can't record one reminder, the run still places the
//    rest, then fails at the end so the cron shows it. That reminder stays
//    in sending, so it's never placed twice.
//
// The job never decides whether a reminder may go. If its code were wrong,
// the database would still refuse.

import type { Database } from "./database";
import { formatWhen } from "./local-time";
import type { PortResult, TextPort, VoicePort } from "./ports";

/** How many reminders one run takes on. */
export const REMINDER_BATCH_LIMIT = 25;

/** One reminder the database released, as reminders_release returns it. */
export type ReleasedReminder = {
  reminder_id: string;
  attempt_id: string;
  attempt: number;
  channel: "voice" | "sms";
  business_name: string;
  time_zone: string;
  phone: string;
  appointment_starts_at: string;
  engineer_name: string;
};

export type ReminderJobOutcome = { scheduled: number; released: number; placed: number; failed: number };

const SHORT_CODE = /^[a-z0-9_]{1,40}$/;

/** The reminder text. It names the business and the visit and how to answer. Tested against a fake sender only. */
export const reminderText = (reminder: Pick<ReleasedReminder, "business_name" | "appointment_starts_at" | "time_zone" | "engineer_name">): string =>
  `${reminder.business_name}: a reminder of your visit on ${formatWhen(reminder.appointment_starts_at, reminder.time_zone)} with ${reminder.engineer_name}. Reply YES to confirm, or tell us a time that works better. Reply STOP to stop these texts.`;

const placeOne = async (reminder: ReleasedReminder, ports: { voice: VoicePort | null; text: TextPort | null }): Promise<PortResult> => {
  try {
    if (reminder.channel === "voice") return ports.voice ? await ports.voice({ to: reminder.phone, reminderId: reminder.reminder_id }) : { ok: false, code: "no_sender" };
    return ports.text ? await ports.text({ to: reminder.phone, body: reminderText(reminder) }) : { ok: false, code: "no_sender" };
  } catch {
    return { ok: false, code: "port_threw" };
  }
};

/** Schedules, releases, and places due reminders. Throws when the database refuses, after every released reminder had its turn, so the cron run fails. */
export const runReminderJob = async (options: { database: Database; voice: VoicePort | null; text: TextPort | null; log?: (line: string) => void }): Promise<ReminderJobOutcome> => {
  const { database } = options;
  const scheduled = await database.call<number>("reminders_schedule");
  const channels = [...(options.voice ? ["voice"] : []), ...(options.text ? ["sms"] : [])];
  const released = await database.call<ReleasedReminder[]>("reminders_release", { p_channels: channels, p_limit: REMINDER_BATCH_LIMIT });
  let placed = 0;
  let failed = 0;
  const unrecorded: string[] = [];
  for (const reminder of released) {
    const outcome = await placeOne(reminder, options);
    if (outcome.ok) placed += 1;
    else failed += 1;
    try {
      if (outcome.ok) await database.call("reminder_attempt_placed", { p_attempt_id: reminder.attempt_id, p_call_sid: outcome.callSid });
      else await database.call("reminder_attempt_failed", { p_attempt_id: reminder.attempt_id, p_detail: SHORT_CODE.test(outcome.code) ? outcome.code : "send_failed" });
    } catch {
      unrecorded.push(reminder.attempt_id);
    }
  }
  options.log?.(JSON.stringify({ event: "reminders.run", scheduled, released: released.length, placed, failed, unrecorded: unrecorded.length, channels: channels.join(",") || "none" }));
  if (unrecorded.length > 0) throw new Error(`the database did not record ${unrecorded.length} reminder attempts: ${unrecorded.join(", ")}`);
  return { scheduled, released: released.length, placed, failed };
};
