import { describe, expect, it } from "vitest";

import {
  ACTION_TARGET,
  APPOINTMENT_STATUSES,
  actionsFrom,
  isAppointmentStatus,
  isTransitionAllowed,
  nextStatuses,
} from "../src/domain/appointments";
import {
  LOCKED_PERSON_ONLY_TOPICS,
  POLICY_RULES,
  checkPolicy,
  isAllowedExpiryOutcome,
  keepsLockedTopics,
  needsPerson,
  type PolicyCheckInput,
} from "../src/domain/policy";
import { canDecideProposal, isDecidable, pendingFirst } from "../src/domain/proposals";
import {
  MEMBER_ROLES,
  PERMISSIONS,
  ROLE_PERMISSIONS,
  canReadAuditLog,
  canUseWebApp,
  hasPermission,
  isMemberRole,
} from "../src/domain/roles";
import {
  addBusinessDays,
  isoWeekdayOf,
  localDateTime,
  nextWeekday,
  zonedInstant,
} from "../src/domain/time";
import { buildScenario, coverageOf, finalStatusOf, resolveFiledAt, resolveSlot } from "../src/seed/scenario";

describe("appointment lifecycle", () => {
  it("allows exactly the documented moves", () => {
    const allowed = APPOINTMENT_STATUSES.flatMap((from) =>
      APPOINTMENT_STATUSES.filter((to) => isTransitionAllowed(from, to)).map(
        (to) => `${from}->${to}`,
      ),
    );
    expect(allowed).toEqual([
      "scheduled->confirmed",
      "scheduled->completed",
      "scheduled->cancelled",
      "confirmed->completed",
      "confirmed->cancelled",
    ]);
  });

  it("treats completed and cancelled as terminal", () => {
    expect(nextStatuses("completed")).toEqual([]);
    expect(nextStatuses("cancelled")).toEqual([]);
    expect(actionsFrom("scheduled")).toEqual(["confirm", "complete", "cancel"]);
    expect(actionsFrom("confirmed")).toEqual(["complete", "cancel"]);
  });

  it("maps every action to a legal target from scheduled", () => {
    for (const target of Object.values(ACTION_TARGET)) {
      expect(isTransitionAllowed("scheduled", target)).toBe(true);
    }
  });

  it("recognizes status names that arrive as text", () => {
    expect(isAppointmentStatus("confirmed")).toBe(true);
    expect(isAppointmentStatus("Confirmed")).toBe(false);
    expect(isAppointmentStatus("")).toBe(false);
  });
});

describe("roles and permissions", () => {
  it("gives every role an entry and only known permissions", () => {
    expect(Object.keys(ROLE_PERMISSIONS).sort()).toEqual([...MEMBER_ROLES].sort());
    for (const permissions of Object.values(ROLE_PERMISSIONS)) {
      for (const permission of permissions) expect(PERMISSIONS).toContain(permission);
    }
  });

  it("lets only supervisors and admins decide proposals and cancel directly", () => {
    expect(MEMBER_ROLES.filter((role) => hasPermission(role, "proposals.decide"))).toEqual([
      "admin",
      "supervisor",
    ]);
    expect(MEMBER_ROLES.filter((role) => hasPermission(role, "appointments.cancel"))).toEqual([
      "admin",
      "supervisor",
    ]);
  });

  it("lets adjusters reschedule and propose, and keeps viewers read-only", () => {
    expect(hasPermission("adjuster", "appointments.reschedule")).toBe(true);
    expect(hasPermission("adjuster", "proposals.create")).toBe(true);
    expect(ROLE_PERMISSIONS.viewer).toEqual([]);
  });

  it("lets only admins change the firm's policy or read the audit trail", () => {
    expect(MEMBER_ROLES.filter((role) => hasPermission(role, "policies.update"))).toEqual(["admin"]);
    expect(MEMBER_ROLES.filter(canReadAuditLog)).toEqual(["admin"]);
  });

  it("limits the agent to confirming, rescheduling within policy, filing proposals, and recording its own turns", () => {
    expect([...ROLE_PERMISSIONS.agent].sort()).toEqual([
      "appointments.confirm",
      "appointments.reschedule",
      "channel_conversations.record",
      "contacts.opt_out",
      "conversations.record",
      "handoffs.create",
      "intelligence_events.record",
      "proposals.create",
      "receipts.create",
      "reminders.record",
      "supervision_flags.record",
    ]);
    for (const permission of [
      "proposals.decide",
      "policies.update",
      "supervision.flag",
      "supervision.rule",
      "guidance.publish",
      "appointments.cancel",
      "appointments.book",
      "appointments.complete",
      "claims.create",
      "handoffs.manage",
    ] as const) {
      expect(hasPermission("agent", permission), permission).toBe(false);
    }
  });

  it("keeps the agent out of the web app and lets every person in", () => {
    expect(MEMBER_ROLES.filter((role) => !canUseWebApp(role))).toEqual(["agent"]);
  });

  it("recognizes role names that arrive as text", () => {
    expect(isMemberRole("supervisor")).toBe(true);
    expect(isMemberRole("scheduler")).toBe(false);
  });
});

describe("wall-clock time helpers", () => {
  it("reads an instant in a time zone, including the weekday", () => {
    const local = localDateTime(new Date("2026-12-12T15:00:00Z"), "America/New_York");
    expect(local).toEqual({ year: 2026, month: 12, day: 12, hour: 10, minute: 0, second: 0, isoWeekday: 6 });
  });

  it("finds the instant for a local wall time on both sides of a clock change", () => {
    expect(zonedInstant({ year: 2026, month: 12, day: 14 }, "09:00", "America/New_York").toISOString()).toBe(
      "2026-12-14T14:00:00.000Z",
    );
    expect(zonedInstant({ year: 2026, month: 7, day: 14 }, "09:00", "America/Chicago").toISOString()).toBe(
      "2026-07-14T14:00:00.000Z",
    );
    expect(zonedInstant({ year: 2026, month: 3, day: 9 }, "09:00", "America/New_York").toISOString()).toBe(
      "2026-03-09T13:00:00.000Z",
    );
  });

  it("counts business days over a weekend, forward and back", () => {
    const friday = { year: 2026, month: 12, day: 11 };
    expect(isoWeekdayOf(friday)).toBe(5);
    expect(addBusinessDays(friday, 1)).toEqual({ year: 2026, month: 12, day: 14 });
    expect(addBusinessDays({ year: 2026, month: 12, day: 14 }, -1)).toEqual(friday);
    expect(addBusinessDays({ year: 2026, month: 12, day: 12 }, 1)).toEqual({ year: 2026, month: 12, day: 14 });
    expect(nextWeekday(friday, 6)).toEqual({ year: 2026, month: 12, day: 12 });
    expect(nextWeekday({ year: 2026, month: 12, day: 12 }, 6)).toEqual({ year: 2026, month: 12, day: 19 });
  });
});

// ------------------------------------------------------------ policy check

const BASE_INPUT: PolicyCheckInput = {
  policy: {
    timeZone: "America/New_York",
    businessHoursStart: "08:00",
    businessHoursEnd: "18:00",
    weekendsAllowed: false,
    adjusterChangeAllowed: false,
  },
  appointment: { adjusterId: "adjuster-a", inspectionDeadline: "2026-12-24T05:00:00.000Z" },
  policyholderPostalCode: "00011",
  requestedAdjusterPostalCodes: ["00011", "00012"],
  // Tuesday, December 15, 2026, 10:00 to 12:00 in New York.
  request: {
    change: "move",
    startsAt: "2026-12-15T15:00:00.000Z",
    endsAt: "2026-12-15T17:00:00.000Z",
    adjusterId: "adjuster-a",
  },
};

type InputChange = {
  policy?: Partial<PolicyCheckInput["policy"]>;
  appointment?: Partial<PolicyCheckInput["appointment"]>;
  requestedAdjusterPostalCodes?: string[];
  request?: Partial<Extract<PolicyCheckInput["request"], { change: "move" }>>;
};

const withChanges = (changes: InputChange): PolicyCheckInput => ({
  ...BASE_INPUT,
  policy: { ...BASE_INPUT.policy, ...changes.policy },
  appointment: { ...BASE_INPUT.appointment, ...changes.appointment },
  requestedAdjusterPostalCodes: changes.requestedAdjusterPostalCodes ?? BASE_INPUT.requestedAdjusterPostalCodes,
  request: { ...(BASE_INPUT.request as Extract<PolicyCheckInput["request"], { change: "move" }>), ...changes.request },
});

const SATURDAY_MORNING = { startsAt: "2026-12-19T14:00:00.000Z", endsAt: "2026-12-19T16:00:00.000Z" };

describe("checkPolicy", () => {
  it("passes an open weekday slot with the same adjuster in territory before the deadline", () => {
    expect(checkPolicy(BASE_INPUT)).toEqual({ decision: "within_policy", rules: [] });
  });

  it.each<[string, InputChange, string[]]>([
    ["past the deadline", { request: { startsAt: "2026-12-28T15:00:00.000Z", endsAt: "2026-12-28T17:00:00.000Z" } }, ["past_deadline"]],
    ["an end exactly at the deadline", { appointment: { inspectionDeadline: "2026-12-15T17:00:00.000Z" } }, []],
    ["a weekend slot", { request: SATURDAY_MORNING }, ["weekend"]],
    ["a weekend slot where the firm allows weekends", { policy: { weekendsAllowed: true }, request: SATURDAY_MORNING }, []],
    ["a start before business hours", { request: { startsAt: "2026-12-15T12:30:00.000Z", endsAt: "2026-12-15T14:00:00.000Z" } }, ["outside_business_hours"]],
    ["an end after business hours", { request: { startsAt: "2026-12-15T22:00:00.000Z", endsAt: "2026-12-15T23:30:00.000Z" } }, ["outside_business_hours"]],
    ["a slot that ends exactly at closing", { request: { startsAt: "2026-12-15T21:00:00.000Z", endsAt: "2026-12-15T23:00:00.000Z" } }, []],
    ["a slot that crosses local midnight", { policy: { businessHoursStart: "00:00", businessHoursEnd: "23:59" }, request: { startsAt: "2026-12-16T04:00:00.000Z", endsAt: "2026-12-16T06:00:00.000Z" } }, ["outside_business_hours"]],
    ["a different adjuster", { request: { adjusterId: "adjuster-b" } }, ["different_adjuster"]],
    ["a different adjuster where the firm allows it", { policy: { adjusterChangeAllowed: true }, request: { adjusterId: "adjuster-b" } }, []],
    ["an adjuster who does not cover the postal code", { requestedAdjusterPostalCodes: ["00014"] }, ["out_of_territory"]],
    ["a policy review, which has no deadline", { appointment: { inspectionDeadline: null }, request: { startsAt: "2027-02-02T15:00:00.000Z", endsAt: "2027-02-02T17:00:00.000Z" } }, []],
  ])("handles %s", (_label, changes, rules) => {
    const result = checkPolicy(withChanges(changes));
    expect(result.rules).toEqual(rules);
    expect(result.decision).toBe(rules.length === 0 ? "within_policy" : "needs_approval");
  });

  it("reads business hours in the firm's time zone", () => {
    // 07:30 in Chicago is 08:30 in New York.
    const early = { request: { startsAt: "2026-12-15T13:30:00.000Z", endsAt: "2026-12-15T15:00:00.000Z" } };
    expect(checkPolicy(withChanges(early)).rules).toEqual([]);
    expect(checkPolicy(withChanges({ ...early, policy: { timeZone: "America/Chicago" } })).rules).toEqual([
      "outside_business_hours",
    ]);
  });

  it("reports every rule a change triggers, in the database's order", () => {
    const result = checkPolicy(
      withChanges({
        request: {
          // Saturday, January 2, 2027, 19:00 to 21:00 in New York.
          startsAt: "2027-01-03T00:00:00.000Z",
          endsAt: "2027-01-03T02:00:00.000Z",
          adjusterId: "adjuster-b",
        },
        requestedAdjusterPostalCodes: [],
      }),
    );
    expect(result).toEqual({
      decision: "needs_approval",
      rules: ["past_deadline", "weekend", "outside_business_hours", "different_adjuster", "out_of_territory"],
    });
  });

  it("combines a weekend with after-hours, and a new adjuster with an uncovered territory", () => {
    expect(
      checkPolicy(withChanges({ request: { startsAt: "2026-12-19T23:00:00.000Z", endsAt: "2026-12-20T00:30:00.000Z" } })).rules,
    ).toEqual(["weekend", "outside_business_hours"]);
    expect(
      checkPolicy(withChanges({ request: { adjusterId: "adjuster-b" }, requestedAdjusterPostalCodes: ["99999"] })).rules,
    ).toEqual(["different_adjuster", "out_of_territory"]);
  });

  it("always sends a cancellation for approval, and only for that rule", () => {
    expect(checkPolicy({ ...BASE_INPUT, request: { change: "cancel" } })).toEqual({
      decision: "needs_approval",
      rules: ["cancellation"],
    });
  });

  it("lists the rules in the same order as the database enum", () => {
    expect(POLICY_RULES).toEqual([
      "past_deadline",
      "weekend",
      "outside_business_hours",
      "different_adjuster",
      "out_of_territory",
      "cancellation",
    ]);
  });
});

describe("fixed limits", () => {
  it("keeps coverage, claim value, liability, and payment with a person", () => {
    expect(keepsLockedTopics(LOCKED_PERSON_ONLY_TOPICS)).toBe(true);
    expect(keepsLockedTopics(["coverage", "claim_value", "liability"])).toBe(false);
    expect(keepsLockedTopics([])).toBe(false);
    for (const topic of LOCKED_PERSON_ONLY_TOPICS) expect(needsPerson(topic, [])).toBe(true);
    expect(needsPerson("scheduling", [])).toBe(false);
    expect(needsPerson("scheduling", ["scheduling"])).toBe(true);
  });

  it("never lets an expired proposal default to approval", () => {
    expect(isAllowedExpiryOutcome("approve")).toBe(false);
    expect(isAllowedExpiryOutcome("decline")).toBe(true);
  });
});

describe("proposals", () => {
  const now = new Date("2026-12-15T15:00:00Z");

  it("are decidable only while pending and before expiry", () => {
    expect(isDecidable("pending", "2026-12-15T15:01:00Z", now)).toBe(true);
    expect(isDecidable("pending", "2026-12-15T15:00:00Z", now)).toBe(false);
    expect(isDecidable("approved", "2026-12-15T16:00:00Z", now)).toBe(false);
    expect(isDecidable("expired", "2026-12-15T16:00:00Z", now)).toBe(false);
  });

  it("can never be decided by the person who filed them", () => {
    const proposal = { status: "pending" as const, expiresAt: "2026-12-15T16:00:00Z", createdBy: "user-a" };
    expect(canDecideProposal(proposal, "user-a", now)).toBe(false);
    expect(canDecideProposal(proposal, "user-b", now)).toBe(true);
    expect(canDecideProposal({ ...proposal, status: "declined" }, "user-b", now)).toBe(false);
  });

  it("list pending ones first and keep the order within each group", () => {
    const sorted = pendingFirst([
      { id: "a", status: "declined" as const },
      { id: "b", status: "pending" as const },
      { id: "c", status: "approved" as const },
      { id: "d", status: "pending" as const },
    ]);
    expect(sorted.map((item) => item.id)).toEqual(["b", "d", "a", "c"]);
  });
});

// ------------------------------------------------------------ seed plan

describe("the seed plan", () => {
  const plan = buildScenario();

  it("has four firms with distinct slugs and fictional contact details", () => {
    expect(plan.firms.map((firm) => firm.name)).toEqual([
      "Harbor Ridge Adjusting",
      "Blue Heron Claims",
      "Quillfen Mutual claims office",
      "Corrowind Independent Agents",
    ]);
    const emails = plan.firms.flatMap((firm) => firm.users.map((user) => user.email));
    expect(new Set(emails).size).toBe(emails.length);
    for (const email of emails) expect(email).toMatch(/@[a-z-]+\.example$/);
    const phones = plan.firms.flatMap((firm) => [
      ...firm.policyholders.map((holder) => holder.phone),
      ...firm.appointments.flatMap((appointment) => (appointment.contractor ? [appointment.contractor.phone] : [])),
    ]);
    for (const phone of phones) expect(phone).toMatch(/^\+1\d{3}55501\d{2}$/);
  });

  it("gives every firm an active user of every role, one deactivated user, and adjusters in offices", () => {
    for (const firm of plan.firms) {
      for (const role of MEMBER_ROLES) {
        expect(firm.users.some((user) => user.active && user.role === role), `${firm.slug} ${role}`).toBe(true);
      }
      expect(firm.users.filter((user) => !user.active)).toHaveLength(1);
      const adjusters = firm.users.filter((user) => user.active && user.role === "adjuster");
      expect(adjusters.length).toBeGreaterThanOrEqual(2);
      expect(adjusters.length).toBeLessThanOrEqual(3);
      for (const user of firm.users.filter((candidate) => candidate.role === "adjuster")) {
        expect(firm.offices.map((office) => office.key)).toContain(user.officeKey);
      }
    }
  });

  it("never plans a decision by the person who filed the proposal", () => {
    for (const firm of plan.firms) {
      for (const appointment of firm.appointments) {
        for (const step of appointment.steps) {
          if (step.action === "propose" && step.decision) {
            expect(step.decision.by, `${firm.slug} self-decision`).not.toBe(step.by);
          }
        }
      }
    }
  });

  it("has the assistant file proposals and reschedule within policy in every firm", () => {
    for (const firm of plan.firms) {
      const steps = firm.appointments.flatMap((appointment) => appointment.steps);
      expect(steps.some((step) => step.action === "propose" && step.by === "assistant"), firm.slug).toBe(true);
      expect(steps.some((step) => step.action === "reschedule" && step.by === "assistant"), firm.slug).toBe(true);
      expect(firm.users.filter((user) => user.role === "agent")).toHaveLength(1);
    }
  });

  it("gives the four firms different policies", () => {
    const policies = plan.firms.map((firm) => JSON.stringify(firm.policy));
    expect(new Set(policies).size).toBe(4);
  });

  it("only plans steps by active users whose role permits them", () => {
    for (const firm of plan.firms) {
      const roleOf = (key: string) => {
        const user = firm.users.find((candidate) => candidate.key === key);
        expect(user?.active, `${firm.slug}/${key}`).toBe(true);
        return user!.role;
      };
      for (const appointment of firm.appointments) {
        expect(hasPermission(roleOf(appointment.bookedBy), "appointments.book")).toBe(true);
        for (const step of appointment.steps) {
          const permission =
            step.action === "propose" ? "proposals.create" : (`appointments.${step.action}` as const);
          expect(hasPermission(roleOf(step.by), permission), `${firm.slug} ${step.action}`).toBe(true);
          if (step.action === "propose" && step.decision) {
            expect(hasPermission(roleOf(step.decision.by), "proposals.decide")).toBe(true);
          }
        }
      }
    }
  });

  it("has appointments in every status, pending and decided proposals, and receipts in each firm", () => {
    for (const firm of plan.firms) {
      for (const status of APPOINTMENT_STATUSES) {
        expect(firm.expected.appointmentsByStatus[status], `${firm.slug} ${status}`).toBeGreaterThan(0);
      }
      expect(firm.expected.proposalsByStatus.pending).toBeGreaterThanOrEqual(1);
      expect(firm.expected.proposalsByStatus.pending).toBeLessThanOrEqual(2);
      expect(firm.expected.proposalsByStatus.approved + firm.expected.proposalsByStatus.declined).toBe(1);
      expect(firm.expected.receipts).toBeGreaterThanOrEqual(3);
      // Ten policyholders and claims, plus the demonstration persona.
      expect(firm.policyholders).toHaveLength(11);
      expect(firm.claims).toHaveLength(11);
    }
  });

  it("derives expected counts from the plan", () => {
    expect(plan.firms[0]!.expected).toEqual({
      offices: 2,
      memberships: 8,
      territories: 3,
      territoryAdjusters: 4,
      policyholders: 11,
      claims: 11,
      appointments: 12,
      appointmentsByStatus: { scheduled: 6, confirmed: 3, completed: 2, cancelled: 1 },
      proposals: 3,
      proposalsByStatus: { pending: 2, approved: 1, declined: 0, expired: 0 },
      receipts: 6,
      // Asked again on the first text that did nothing, the model instead
      // of code on the first text confirmation, a replaced reply on the
      // first text proposal, and the call's turn limit and asked again.
      receiptSignals: 5,
      firmPolicies: 1,
      handoffs: 4,
      handoffsByStatus: { open: 2, claimed: 1, closed: 1 },
      conversationStates: 1,
      inboundEvents: 1,
      channelConversations: 2,
      intelligenceEvents: 1,
      contractorAvailability: 5,
      // 11 policyholders, 11 claims, 12 bookings (the demonstration
      // persona's included), 9 steps, 2 more for the approval, 6 receipts,
      // 3 handoffs with 1 claim and 1 claim and close, 1 handoff for a
      // number that isn't on file, 1 conversation state, 1 event claimed
      // and completed, 2 Twilio conversations (one for the supervision
      // example), 1 intelligence event, 5 consents, 1 opt-out, and the
      // supervision example's flag.
      contactConsents: 5,
      supervisionFlags: 1,
      auditRows: 53 + 3 + 3 + 1 + 1 + 2 + 2 + 1 + 5 + 1 + 1,
    });
  });

  it("is deterministic", () => {
    expect(buildScenario()).toEqual(plan);
  });

  it("seeds numbers that aren't on file in any firm, and conversation ids no two firms share", () => {
    const policyholderPhones = new Set(plan.firms.flatMap((firm) => firm.policyholders.map((holder) => holder.phone)));
    const unknownNumbers = plan.firms.flatMap((firm) => firm.agentRecords.unmatchedHandoffs.map((handoff) => handoff.phone));
    expect(unknownNumbers).toHaveLength(plan.firms.length);
    for (const phone of unknownNumbers) {
      expect(phone).toMatch(/^\+1\d{3}55501\d{2}$/);
      expect(policyholderPhones.has(phone), phone).toBe(false);
    }
    const conversationIds = plan.firms.flatMap((firm) => firm.agentRecords.channelConversations.map((conversation) => conversation.conversationId));
    expect(new Set(conversationIds).size).toBe(conversationIds.length);
    for (const firm of plan.firms) {
      const own = new Set(firm.agentRecords.channelConversations.map((conversation) => conversation.conversationId));
      for (const event of firm.agentRecords.intelligenceEvents) expect(own.has(event.conversationId)).toBe(true);
    }
  });
});

/**
 * Replays each firm's plan for many seed times and checks it against the
 * policy twin: every planned reschedule is within policy, every planned
 * move triggers exactly the expected rules, and no adjuster is ever booked
 * twice at once. This is what keeps the seed working whatever the day and
 * hour it runs.
 */
describe("the seed plan holds at any seed time", () => {
  const plan = buildScenario();
  const seedTimes = [
    ...Array.from({ length: 7 * 6 }, (_, index) => new Date(Date.UTC(2026, 11, 7) + index * 4 * 3_600_000)),
    ...Array.from({ length: 7 * 6 }, (_, index) => new Date(Date.UTC(2026, 2, 5) + index * 4 * 3_600_000)),
  ];

  for (const firm of plan.firms) {
    it(`${firm.slug}`, () => {
      const coverage = coverageOf(firm);
      const policy = { timeZone: firm.timeZone, ...firm.policy };
      for (const seedInstant of seedTimes) {
        const active = new Map<number, { adjusterKey: string; startsAt: number; endsAt: number }>();
        const requireOpen = (index: number, adjusterKey: string, slot: { startsAt: string; endsAt: string }) => {
          const startsAt = Date.parse(slot.startsAt);
          const endsAt = Date.parse(slot.endsAt);
          for (const [otherIndex, other] of active) {
            if (otherIndex === index || other.adjusterKey !== adjusterKey) continue;
            expect(
              startsAt < other.endsAt && other.startsAt < endsAt,
              `${firm.slug} appointment ${index} overlaps ${otherIndex} at ${seedInstant.toISOString()}`,
            ).toBe(false);
          }
          active.set(index, { adjusterKey, startsAt, endsAt });
        };

        for (const [index, appointment] of firm.appointments.entries()) {
          const claim = firm.claims.find((candidate) => candidate.key === appointment.claimKey)!;
          const holder = firm.policyholders.find((candidate) => candidate.key === claim.policyholderKey)!;
          let adjusterKey = appointment.adjusterKey ?? claim.adjusterKey;
          const deadline =
            appointment.kind === "inspection"
              ? new Date(Date.parse(resolveFiledAt(claim, seedInstant)) + firm.policy.inspectionDeadlineDays * 86_400_000).toISOString()
              : null;
          requireOpen(index, adjusterKey, resolveSlot(appointment.slot, seedInstant, firm.timeZone));

          for (const step of appointment.steps) {
            if (step.action === "reschedule" || (step.action === "propose" && step.change === "move")) {
              const slot = resolveSlot(step.slot, seedInstant, firm.timeZone);
              const requestedAdjuster = step.adjusterKey ?? adjusterKey;
              const result = checkPolicy({
                policy,
                appointment: { adjusterId: adjusterKey, inspectionDeadline: deadline },
                policyholderPostalCode: holder.postalCode,
                requestedAdjusterPostalCodes: coverage.get(requestedAdjuster) ?? [],
                request: { change: "move", ...slot, adjusterId: requestedAdjuster },
              });
              const expected = step.action === "reschedule" ? [] : step.expectedRules;
              expect(result.rules, `${firm.slug} appointment ${index} at ${seedInstant.toISOString()}`).toEqual(expected);
              const applied = step.action === "reschedule" || step.decision?.decision === "approve";
              if (applied) {
                adjusterKey = requestedAdjuster;
                requireOpen(index, adjusterKey, slot);
              }
            }
          }
          if (finalStatusOf(appointment) === "cancelled" || finalStatusOf(appointment) === "completed") {
            active.delete(index);
          }
        }
      }
    });
  }
});
