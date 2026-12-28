// What the agent may do on its own. This is the pure TypeScript twin of
// policy_rules_for and policy_check
// (supabase/migrations/20261210120003_audited_functions.sql) and of the
// fixed limits on firm_policies (20261210120001_schema.sql). The isolation
// suite compares checkPolicy with the database on seeded appointments.

import { localDateTime, sameLocalDate, secondsOfDay } from "./time";

/** In the order the database reports them (the policy_rule enum). */
export const POLICY_RULES = [
  "past_deadline",
  "weekend",
  "outside_business_hours",
  "different_adjuster",
  "out_of_territory",
  "cancellation",
] as const;

export type PolicyRule = (typeof POLICY_RULES)[number];

export const REQUEST_TOPICS = ["scheduling", "coverage", "claim_value", "liability", "payment"] as const;

export type RequestTopic = (typeof REQUEST_TOPICS)[number];

/** Topics that always go to a person. No firm setting can change this. */
export const LOCKED_PERSON_ONLY_TOPICS: readonly RequestTopic[] = [
  "coverage",
  "claim_value",
  "liability",
  "payment",
];

export const PROPOSAL_DECISIONS = ["approve", "decline"] as const;

export type ProposalDecision = (typeof PROPOSAL_DECISIONS)[number];

/** The firm_policies_person_only_locked CHECK. */
export const keepsLockedTopics = (personOnlyTopics: readonly RequestTopic[]): boolean =>
  LOCKED_PERSON_ONLY_TOPICS.every((topic) => personOnlyTopics.includes(topic));

/** The firm_policies_expiry_never_approves CHECK. */
export const isAllowedExpiryOutcome = (outcome: ProposalDecision): boolean =>
  outcome !== "approve";

/** Whether a topic goes to a person under a firm's person-only list. */
export const needsPerson = (topic: RequestTopic, personOnlyTopics: readonly RequestTopic[]): boolean =>
  LOCKED_PERSON_ONLY_TOPICS.includes(topic) || personOnlyTopics.includes(topic);

/** The firm settings policy_check reads. Times are `HH:MM` or `HH:MM:SS`. */
export type SchedulingPolicy = {
  timeZone: string;
  businessHoursStart: string;
  businessHoursEnd: string;
  weekendsAllowed: boolean;
  adjusterChangeAllowed: boolean;
};

export type PolicyCheckInput = {
  policy: SchedulingPolicy;
  appointment: {
    adjusterId: string;
    /** ISO time, or null for a policy review, which has no deadline. */
    inspectionDeadline: string | null;
  };
  policyholderPostalCode: string;
  /** Postal codes in every territory the requested adjuster covers. */
  requestedAdjusterPostalCodes: readonly string[];
  request:
    | { change: "cancel" }
    | { change: "move"; startsAt: string; endsAt: string; adjusterId: string };
};

export type PolicyDecision = "within_policy" | "needs_approval";

export type PolicyCheckResult = { decision: PolicyDecision; rules: PolicyRule[] };

const isWeekend = (isoWeekday: number): boolean => isoWeekday === 6 || isoWeekday === 7;

/**
 * Decides whether a requested change is within the firm's policy and
 * lists the rules it triggers. A cancellation always needs approval and
 * triggers only the cancellation rule.
 */
export const checkPolicy = (input: PolicyCheckInput): PolicyCheckResult => {
  const { policy, appointment, request } = input;
  if (request.change === "cancel") return { decision: "needs_approval", rules: ["cancellation"] };

  const startsAt = new Date(request.startsAt);
  const endsAt = new Date(request.endsAt);
  const localStart = localDateTime(startsAt, policy.timeZone);
  const localEnd = localDateTime(endsAt, policy.timeZone);
  const secondsOf = (local: { hour: number; minute: number; second: number }) =>
    local.hour * 3600 + local.minute * 60 + local.second;

  const triggered = new Set<PolicyRule>();
  if (
    appointment.inspectionDeadline !== null &&
    endsAt.getTime() > new Date(appointment.inspectionDeadline).getTime()
  ) {
    triggered.add("past_deadline");
  }
  if (
    !policy.weekendsAllowed &&
    (isWeekend(localStart.isoWeekday) || isWeekend(localEnd.isoWeekday))
  ) {
    triggered.add("weekend");
  }
  if (
    !sameLocalDate(localStart, localEnd) ||
    secondsOf(localStart) < secondsOfDay(policy.businessHoursStart) ||
    secondsOf(localEnd) > secondsOfDay(policy.businessHoursEnd)
  ) {
    triggered.add("outside_business_hours");
  }
  if (request.adjusterId !== appointment.adjusterId && !policy.adjusterChangeAllowed) {
    triggered.add("different_adjuster");
  }
  if (!input.requestedAdjusterPostalCodes.includes(input.policyholderPostalCode)) {
    triggered.add("out_of_territory");
  }

  const rules = POLICY_RULES.filter((rule) => triggered.has(rule));
  return { decision: rules.length === 0 ? "within_policy" : "needs_approval", rules };
};
