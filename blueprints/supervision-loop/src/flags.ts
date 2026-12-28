// The fixed rule that turns operator results into a flag. A flag is raised
// by this code, never by a model: which operator, which values, and which
// severity are all constants here. The database twins are the enums in
// supabase/migrations/20261212300002_supervision.sql.

import type { SupervisionResult } from "./operators";

export const SUPERVISION_SEVERITIES = ["low", "medium", "high"] as const;
export type SupervisionSeverity = (typeof SUPERVISION_SEVERITIES)[number];

export const SUPERVISION_VERDICTS = ["no_problem", "problem"] as const;
export type SupervisionVerdict = (typeof SUPERVISION_VERDICTS)[number];

export type FlagRule = "rebooked_without_contractor_check";

/** A flag the rule raised, ready for supervision_flag_record. */
export type RaisedFlag = {
  rule: FlagRule;
  operatorName: string;
  /** The validated result object only: enums and booleans. Never text. */
  operatorResult: Record<string, string | boolean>;
  severity: SupervisionSeverity;
};

/**
 * The one rule, over the results of one delivery.
 *
 * rebooked_without_contractor_check
 *   operator  Availability before rebooking
 *   fires     rebooked is true and availability_confirmed is "no"
 *   severity  high when Third-party availability in the same delivery says
 *             contractor, medium otherwise
 *
 * Third-party availability raises nothing alone. Any other value raises nothing.
 */
export const flagsFromResults = (results: readonly SupervisionResult[]): RaisedFlag[] => {
  const thirdParty = results.find((result) => result.key === "third_party");
  const thirdPartyValue = thirdParty?.key === "third_party" ? thirdParty.value.third_party : null;
  return results.flatMap((result): RaisedFlag[] =>
    result.key === "availability_before_rebooking" && result.value.rebooked && result.value.availability_confirmed === "no"
      ? [
          {
            rule: "rebooked_without_contractor_check",
            operatorName: result.operatorName,
            operatorResult: { ...result.value, ...(thirdPartyValue ? { third_party: thirdPartyValue } : {}) },
            severity: thirdPartyValue === "contractor" ? "high" : "medium",
          },
        ]
      : [],
  );
};
