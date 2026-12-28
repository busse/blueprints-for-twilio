// The reminders job. The Worker's scheduled handler runs it every minute,
// after the approvals job, on the same cron (src/worker.ts). It runs on the
// job plane with a client the caller builds, never on a user's session.
//
// 1. Schedule: reminders_schedule makes a reminder for each upcoming
//    inspection inside its firm's lead time, one per channel the firm uses.
// 2. Release: reminders_release takes the reminders that are due and may
//    go now, for the channels that have a port. The database checks every
//    rule (consent, opt-out, the fixed contact hours, quiet hours, the
//    visit, a pending proposal, and the attempts) and moves each one it
//    releases from pending to sending under a row lock that skips rows
//    another run holds. So two runs at once never take the same reminder,
//    and nothing is placed twice. This is the claim-before-send pattern of
//    the approvals job (src/approvals/jobs.ts), done inside one function.
// 3. Place: each released reminder goes to its port. A call that Twilio
//    accepted waits for its outcome, which the voice channel records. A
//    text is done once its sender takes it. A port that fails or throws
//    stores a short code, never the provider's message, and the reminder
//    tries again after the firm's spacing. Right before the port gets a
//    reminder, reminder_attempt_placing marks that the send started. A
//    reminder a run left in `sending` is swept on the cron
//    (stuck-sends.ts): back to waiting if its send never started, or
//    closed as failed if it may have, so nothing is placed twice.
//
// The job never decides whether a reminder may go. If the Worker's code
// were wrong, the database would still refuse.

import type { SupabaseClient } from "@supabase/supabase-js";

import { formatWhen } from "../agent/messages";
import type { TextPort, VoicePort } from "./voice-port";

/** How many reminders one run takes on. */
export const REMINDER_BATCH_LIMIT = 25;

/** One reminder the database released, as reminders_release returns it. */
export type ReleasedReminder = {
  reminder_id: string;
  attempt_id: string;
  attempt: number;
  channel: "voice" | "sms";
  firm_id: string;
  firm_slug: string;
  firm_name: string;
  time_zone: string;
  phone: string;
  appointment_starts_at: string;
  adjuster_name: string;
};

export type ReminderJobOutcome = { scheduled: number; released: number; placed: number; failed: number };

export type ReminderJobOptions = {
  /** A client that may call the scheduler and the release: the service role. */
  database: SupabaseClient;
  voice: VoicePort | null;
  text: TextPort | null;
  log?: (line: string) => void;
};

const SHORT_CODE = /^[a-z0-9_]{1,40}$/;

const must = <Value>(result: { data: Value | null; error: { message: string } | null }, what: string): Value => {
  if (result.error) throw new Error(`${what}: ${result.error.message}`);
  return result.data as Value;
};

/**
 * The reminder text. It names the firm and the visit and how to answer. It
 * never names the claim. Text reminders are built and tested against a fake
 * sender only: no text reaches a real phone (docs/reminders.md).
 */
export const reminderText = (reminder: Pick<ReleasedReminder, "firm_name" | "appointment_starts_at" | "time_zone" | "adjuster_name">): string =>
  `${reminder.firm_name}: a reminder of your inspection on ${formatWhen(reminder.appointment_starts_at, reminder.time_zone)} with ${reminder.adjuster_name}. Reply YES to confirm, or tell us a time that works better. Reply STOP to stop these texts.`;

const placeOne = async (
  reminder: ReleasedReminder,
  options: ReminderJobOptions,
): Promise<{ ok: true; callSid: string | null } | { ok: false; code: string }> => {
  try {
    if (reminder.channel === "voice") {
      if (!options.voice) return { ok: false, code: "no_sender" };
      return await options.voice({ firmSlug: reminder.firm_slug, to: reminder.phone, reminderId: reminder.reminder_id });
    }
    if (!options.text) return { ok: false, code: "no_sender" };
    const sent = await options.text({ to: reminder.phone, body: reminderText(reminder) });
    return sent.ok ? { ok: true, callSid: null } : sent;
  } catch {
    return { ok: false, code: "port_threw" };
  }
};

/** Schedules, releases, and places due reminders. Throws when the database refuses, after every released reminder had its turn, so the cron run fails. */
export const runReminderJobs = async (options: ReminderJobOptions): Promise<ReminderJobOutcome> => {
  const { database } = options;
  const scheduled = must(await database.rpc("reminders_schedule"), "reminders_schedule") as number;
  const channels = [...(options.voice ? ["voice"] : []), ...(options.text ? ["sms"] : [])];
  const released = must(
    await database.rpc("reminders_release", { p_channels: channels, p_limit: REMINDER_BATCH_LIMIT }),
    "reminders_release",
  ) as ReleasedReminder[];
  let placed = 0;
  let failed = 0;
  const problems: string[] = [];
  for (const reminder of released) {
    // One reminder the database can't record doesn't stop the rest. Nothing
    // goes out unless reminder_attempt_placing is on record first. The sweep
    // settles a reminder left in `sending`, and never places it twice.
    try {
      must(await database.rpc("reminder_attempt_placing", { p_attempt_id: reminder.attempt_id }), "reminder_attempt_placing");
      const outcome = await placeOne(reminder, options);
      if (outcome.ok) {
        placed += 1;
        must(await database.rpc("reminder_attempt_placed", { p_attempt_id: reminder.attempt_id, p_call_sid: outcome.callSid }), "reminder_attempt_placed");
      } else {
        failed += 1;
        const code = SHORT_CODE.test(outcome.code) ? outcome.code : "send_failed";
        must(await database.rpc("reminder_attempt_failed", { p_attempt_id: reminder.attempt_id, p_detail: code }), "reminder_attempt_failed");
      }
    } catch (error) {
      problems.push(`attempt ${reminder.attempt_id}: ${error instanceof Error ? error.message : "unknown error"}`);
    }
  }
  options.log?.(`reminders: scheduled ${scheduled}, released ${released.length}, placed ${placed}, failed ${failed}, channels ${channels.join(",") || "none"}`);
  if (problems.length > 0) throw new Error(problems.join("; "));
  return { scheduled, released: released.length, placed, failed };
};
