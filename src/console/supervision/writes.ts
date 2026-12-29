// The Supervision section's writes. Each calls an audited function on the
// signed-in person's own client and hands it the request without judging
// it first, so the database decides. This module turns error codes into
// messages, written with no contractions.

import type { SupabaseClient } from "@supabase/supabase-js";

import type { DatabaseError, Refusal, WriteOutcome } from "../writes";
import type { RaiseFlagRequest, RulingRequest } from "./view-models";

export const SUPERVISION_MESSAGES = {
  ownFlag: "You raised this flag, so you cannot rule on it. Another supervisor or an admin of your firm must rule on it.",
  ruleForbidden: "Your role does not allow ruling on flags or publishing guidance. A supervisor or an admin of your firm does that.",
  sameRuling: "This flag already has that ruling in force, so nothing changed. To change it, record a different verdict or publish guidance.",
  ruledByOther:
    "Another person ruled on this flag after you opened it, so your ruling was not saved. Read theirs under Rulings. If you still see it differently, record a new ruling.",
  ruledByYou: "You already ruled on this flag, so this second ruling was not saved. The one in force is under Rulings.",
  raiseForbidden: "Your role does not allow raising a flag. An adjuster, a supervisor, or an admin of your firm can raise one.",
  guidanceEnded: "This guidance was already replaced or withdrawn, so nothing changed.",
  invalid: "A value broke one of the database's limits, so nothing was saved. Check the guidance and the notes, and try again.",
} as const;

const classify = (error: DatabaseError, forbidden: string): Refusal => {
  if (error.code === "P0002") return { kind: "missing" };
  if (error.code === "42501" && error.hint === "own_flag") return { kind: "forbidden", message: SUPERVISION_MESSAGES.ownFlag };
  if (error.code === "42501") return { kind: "forbidden", message: forbidden };
  if (error.code === "VL008") return { kind: "conflict", message: SUPERVISION_MESSAGES.sameRuling };
  if (error.code === "VL017") return { kind: "conflict", message: SUPERVISION_MESSAGES.ruledByOther };
  if (error.code === "VL003") return { kind: "conflict", message: SUPERVISION_MESSAGES.guidanceEnded };
  if (error.code === "23514") return { kind: "invalid", message: SUPERVISION_MESSAGES.invalid };
  return { kind: "conflict", message: `The database refused this and changed nothing. It said: ${error.message}.` };
};

export const classifyRulingError = (error: DatabaseError): Refusal => classify(error, SUPERVISION_MESSAGES.ruleForbidden);
export const classifyRaiseError = (error: DatabaseError): Refusal => classify(error, SUPERVISION_MESSAGES.raiseForbidden);

export type RulingOutcome = { ok: true } | { ok: false; refusal: Refusal; ruledSince: boolean };

/**
 * Records a ruling, and publishes its guidance in the same transaction when
 * it has one. The database refuses it when the ruling in force isn't the one
 * the page showed, so nobody replaces a ruling they never saw.
 */
export const ruleOnFlag = async (database: SupabaseClient, flagId: string, request: RulingRequest): Promise<RulingOutcome> => {
  const { error } = await database.rpc("supervision_rule_if_unchanged", {
    p_flag_id: flagId,
    p_seen_ruling_id: request.seenRulingId,
    p_verdict: request.verdict,
    p_note: request.note,
    p_guidance_kind: request.guidance?.kind ?? null,
    p_guidance_parameters: request.guidance?.parameters ?? null,
    p_guidance_note: request.guidanceNote,
  });
  return error ? { ok: false, refusal: classifyRulingError(error), ruledSince: error.code === "VL017" } : { ok: true };
};

export const withdrawGuidance = async (database: SupabaseClient, guidanceId: string): Promise<WriteOutcome> => {
  const { error } = await database.rpc("guidance_withdraw", { p_guidance_id: guidanceId });
  return error ? { ok: false, refusal: classifyRulingError(error) } : { ok: true };
};

export const raiseFlag = async (database: SupabaseClient, request: RaiseFlagRequest): Promise<WriteOutcome> => {
  const { error } = await database.rpc("supervision_flag_raise", {
    p_policyholder_id: request.policyholderId,
    p_appointment_id: request.appointmentId,
    p_severity: request.severity,
    p_note: request.note,
  });
  return error ? { ok: false, refusal: classifyRaiseError(error) } : { ok: true };
};
