// Who or what changed each visit, for the Today page. The read runs on the
// signed-in person's own client. appointment_changes gives any of the
// firm's staff the action, the actor's name, and when, never the audit
// row's detail. A failed read throws.

import type { SupabaseClient } from "@supabase/supabase-js";

/** One change to a visit, as appointment_changes returns it. */
export type ChangeRow = {
  appointment_id: string;
  action: string;
  actor_name: string | null;
  actor_kind: "person" | "assistant" | "job";
  changed_at: string;
};

type ReadResult = { data: unknown; error: { message: string } | null };

const rowsOf = async <Row>(what: string, query: PromiseLike<ReadResult>): Promise<Row[]> => {
  const { data, error } = await query;
  if (error) throw new Error(`read ${what}: ${error.message}`);
  return (data ?? []) as Row[];
};

export const loadChanges = (database: SupabaseClient, appointmentIds: readonly string[]): Promise<ChangeRow[]> =>
  appointmentIds.length === 0
    ? Promise.resolve([])
    : rowsOf("appointment_changes", database.rpc("appointment_changes", { p_appointment_ids: [...new Set(appointmentIds)] }));
