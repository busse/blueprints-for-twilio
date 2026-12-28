// The Misses page's one read, misses_read, on the signed-in person's own
// client. The function runs as the caller, so row-level security scopes
// every row to the caller's firm, and it refuses anyone but the firm's
// admins and supervisors with 42501.

import type { SupabaseClient } from "@supabase/supabase-js";

import type { FirmProfile } from "../../env";
import type { ReportRange } from "../../views/costs";
import type { MissesPayload } from "./view-models";

type ReadResult = { data: unknown; error: { message: string; code?: string } | null };

export const loadMisses = async (
  database: SupabaseClient,
  profile: FirmProfile,
  range: ReportRange,
): Promise<MissesPayload | "forbidden"> => {
  const { data, error }: ReadResult = await database.rpc("misses_read", {
    p_firm_id: profile.firm.id,
    p_from: range.from,
    p_to: range.to,
  });
  if (error?.code === "42501") return "forbidden";
  if (error) throw new Error(`misses_read: ${error.message}`);
  return data as MissesPayload;
};
