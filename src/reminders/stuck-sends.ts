// The sweep for sends a run took and never finished. The Worker's
// scheduled handler runs it every minute, before the approvals and
// reminders jobs, on the same cron (src/worker.ts). It runs on the job
// plane with the service role.
//
// Taking a reminder or an approval text and sending it aren't one
// transaction: a Worker that stops after the take leaves the row in
// `sending`, where no run picks it up again. sends_sweep_stuck in
// supabase/migrations/20261214100001_reminder_visit_a2h_evidence_stuck_sends.sql
// decides what happens to each one left there longer than its fixed limit
// of 10 minutes:
//
// - A send that never started (no placing_at on the reminder's attempt, no
//   send_started_at on the text) goes back to waiting with the reason
//   run_interrupted, and the next run sends it.
// - A send that may have started is closed as failed with the reason
//   send_unconfirmed, and is never retried, so nothing reaches a phone
//   twice.
//
// The limit and both rules live in the database. This module only calls
// the function and logs the counts.

import type { SupabaseClient } from "@supabase/supabase-js";

export type StuckSendSweep = {
  reminders_requeued: number;
  reminders_closed: number;
  texts_requeued: number;
  texts_closed: number;
};

/** Runs the sweep. Throws when the database refuses, so the cron run fails. */
export const sweepStuckSends = async (database: SupabaseClient, log?: (line: string) => void): Promise<StuckSendSweep> => {
  const { data, error } = await database.rpc("sends_sweep_stuck");
  if (error) throw new Error(`sends_sweep_stuck: ${error.message}`);
  const counts = data as StuckSendSweep;
  log?.(
    `stuck sends: reminders requeued ${counts.reminders_requeued}, closed ${counts.reminders_closed}, ` +
      `approval texts requeued ${counts.texts_requeued}, closed ${counts.texts_closed}`,
  );
  return counts;
};
