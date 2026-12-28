// Flags and rulings: the vocabularies (TypeScript twins of the enums in
// supabase/migrations/20261212100001_supervision_loop.sql) and the fixed
// rules that turn operator results into flags. A flag is raised by these
// rules in code, never by a model: which operator, which value, and which
// threshold are all constants here.

import type { SupervisionResult } from "./operators";

export const SUPERVISION_SEVERITIES = ["low", "medium", "high"] as const;
export type SupervisionSeverity = (typeof SUPERVISION_SEVERITIES)[number];

export const SUPERVISION_FLAG_SOURCES = ["operator", "person"] as const;
export type SupervisionFlagSource = (typeof SUPERVISION_FLAG_SOURCES)[number];

export const SUPERVISION_FLAG_STATES = ["open", "ruled"] as const;
export type SupervisionFlagState = (typeof SUPERVISION_FLAG_STATES)[number];

export const SUPERVISION_VERDICTS = ["no_problem", "problem"] as const;
export type SupervisionVerdict = (typeof SUPERVISION_VERDICTS)[number];

export const isSeverity = (value: unknown): value is SupervisionSeverity =>
  typeof value === "string" && (SUPERVISION_SEVERITIES as readonly string[]).includes(value);

export const isVerdict = (value: unknown): value is SupervisionVerdict =>
  typeof value === "string" && (SUPERVISION_VERDICTS as readonly string[]).includes(value);

/** The rule a hand-raised flag carries. */
export const PERSON_RULE = "raised_by_person";

/** The rules in code that raise a flag from operator results. */
export const FLAG_RULES = ["rebooked_without_contractor_check", "assistant_did_not_follow_through"] as const;
export type FlagRule = (typeof FLAG_RULES)[number];

/** The confidence at or above which a "no" from the follow-through operator raises a flag. */
export const FOLLOW_THROUGH_CONFIDENCE_THRESHOLD = 0.7;

/** A flag a rule raised, ready for supervision_flag_record. */
export type RaisedFlag = {
  rule: FlagRule;
  operatorName: string;
  /** The validated result object only: enums, booleans, and numbers. Never text. */
  operatorResult: Record<string, string | number | boolean>;
  severity: SupervisionSeverity;
};

/**
 * The fixed rules, over the results of one delivery.
 *
 * rebooked_without_contractor_check
 *   operator  Availability before rebooking
 *   fires     rebooked is true and availability_confirmed is "no"
 *   severity  high when Third-party availability in the same delivery says
 *             contractor, medium otherwise
 *
 * assistant_did_not_follow_through
 *   operator  Assistant follow-through
 *   fires     followed_through is "no" with confidence at or above 0.7
 *   severity  medium
 *
 * Third-party availability raises nothing alone. It only sets the first
 * rule's severity. Any other result, value, or confidence raises nothing.
 */
export const flagsFromResults = (results: readonly SupervisionResult[]): RaisedFlag[] => {
  const flags: RaisedFlag[] = [];
  const thirdParty = results.find((result) => result.key === "third_party");
  const contractorInvolved = thirdParty?.key === "third_party" && thirdParty.value.third_party === "contractor";
  for (const result of results) {
    if (result.key === "availability_before_rebooking" && result.value.rebooked && result.value.availability_confirmed === "no") {
      flags.push({
        rule: "rebooked_without_contractor_check",
        operatorName: result.operatorName,
        operatorResult: { ...result.value, ...(thirdParty?.key === "third_party" ? { third_party: thirdParty.value.third_party } : {}) },
        severity: contractorInvolved ? "high" : "medium",
      });
    }
    if (
      result.key === "follow_through" &&
      result.value.followed_through === "no" &&
      result.value.confidence >= FOLLOW_THROUGH_CONFIDENCE_THRESHOLD
    ) {
      flags.push({ rule: "assistant_did_not_follow_through", operatorName: result.operatorName, operatorResult: { ...result.value }, severity: "medium" });
    }
  }
  return flags;
};

export const FLAG_RULE_LABEL: Record<FlagRule | typeof PERSON_RULE, string> = {
  rebooked_without_contractor_check: "Moved without confirming the contractor could attend",
  assistant_did_not_follow_through: "Did not do what it said it would do",
  raised_by_person: "Raised by a person",
};

export const SEVERITY_LABEL: Record<SupervisionSeverity, string> = { low: "Low", medium: "Medium", high: "High" };

export const VERDICT_LABEL: Record<SupervisionVerdict, string> = {
  no_problem: "No problem",
  problem: "A problem",
};
