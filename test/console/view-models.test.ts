// The console's view models and formats, built from fixture rows with no
// client at all.
import { describe, expect, it } from "vitest";

import {
  formatClock,
  formatDate,
  formatEstimateShort,
  formatMinutes,
  formatPhone,
  formatShare,
  formatTimeRange,
} from "../../src/console/format";
import type {
  AppointmentRow,
  AuditRow,
  ChannelConversationRow,
  ClaimRow,
  FirmPolicyRow,
  HandoffRow,
  IntelligenceRow,
  MembershipRow,
  PolicyholderRow,
  ProposalRow,
  ReceiptRow,
} from "../../src/console/rows";
import {
  buildApprovalDetail,
  buildApprovals,
  buildConversations,
  buildHandoffs,
  buildPolicies,
  buildToday,
  describeRules,
  evidenceLines,
  todayWindow,
  type Reader,
} from "../../src/console/view-models";
import type { ChangeRow } from "../../src/console/changes";
import { appointmentChangesFor } from "./fake-client";
import { buildTables, HARBOR, HARBOR_IDS, NOW } from "./fixtures";

const rowsFor = (firmId: string) => {
  const tables = buildTables();
  const of = <Row>(name: keyof typeof tables) =>
    ((tables[name] ?? []) as Record<string, unknown>[]).filter((row) => row["firm_id"] === firmId) as unknown as Row[];
  return {
    roster: of<MembershipRow>("memberships"),
    policyholders: of<PolicyholderRow>("policyholders"),
    claims: of<ClaimRow>("claims"),
    appointments: of<AppointmentRow>("appointments"),
    proposals: of<ProposalRow>("proposals"),
    handoffs: of<HandoffRow>("handoffs"),
    receipts: of<ReceiptRow>("receipts"),
    audit: of<AuditRow>("audit_log"),
    // What appointment_changes gives a firm's staff for every visit in the fixtures.
    changes: appointmentChangesFor(
      tables,
      { firmId, userId: "reader", role: "viewer" },
      of<AppointmentRow>("appointments").map((appointment) => appointment.id),
      NOW,
    ) as unknown as ChangeRow[],
    records: of<ChannelConversationRow>("channel_conversations"),
    intelligence: of<IntelligenceRow>("intelligence_events"),
    policy: of<FirmPolicyRow>("firm_policies")[0]!,
  };
};

const readerAs = (key: keyof typeof HARBOR.users): Reader => ({
  userId: HARBOR.users[key]!.userId,
  role: HARBOR.users[key]!.role,
  timeZone: HARBOR.timeZone,
  now: NOW,
});

describe("formats", () => {
  it("shows dates and times in the firm's time zone, in the style guide's formats", () => {
    expect(formatDate("2026-12-14T19:00:00.000Z", "America/New_York")).toBe("December 14, 2026");
    expect(formatClock("2026-12-14T19:00:00.000Z", "America/New_York")).toBe("2:00pm");
    expect(formatClock("2026-12-14T19:00:00.000Z", "America/Chicago")).toBe("1:00pm");
    expect(formatClock("2026-12-14T17:00:00.000Z", "America/New_York")).toBe("12:00pm");
    expect(formatTimeRange("2026-12-14T14:00:00.000Z", "2026-12-14T16:00:00.000Z", "America/New_York")).toBe("9:00–11:00am");
    expect(formatTimeRange("2026-12-14T16:30:00.000Z", "2026-12-14T18:00:00.000Z", "America/New_York")).toBe("11:30am–1:00pm");
  });

  it("formats durations, phone numbers, shares, and short estimates", () => {
    expect(formatMinutes(120)).toBe("2 hours");
    expect(formatMinutes(90)).toBe("90 minutes");
    expect(formatMinutes(2880)).toBe("2 days");
    expect(formatPhone("+12915550142")).toBe("(291) 555-0142");
    expect(formatShare(1, 3)).toBe("33%");
    expect(formatEstimateShort(25_850)).toBe("$0.0259");
    expect(formatEstimateShort(1_234_567)).toBe("$1.2346");
  });

  it("joins rule names into one phrase", () => {
    expect(describeRules(["weekend"])).toBe("Weekend visit");
    expect(describeRules(["different_adjuster", "out_of_territory"])).toBe(
      "Different adjuster and outside the adjuster's territory",
    );
  });
});

describe("the Today page model", () => {
  it("reads today and the next working day, skipping the weekend", () => {
    const friday = new Date("2026-12-18T15:00:00.000Z");
    const window = todayWindow(friday, "America/New_York");
    expect(window.next).toEqual({ year: 2026, month: 12, day: 21 });
    expect(window.from).toBe("2026-12-18T05:00:00.000Z");
    expect(window.until).toBe("2026-12-22T05:00:00.000Z");
  });

  it("groups visits by day and adjuster and counts only what the rows hold", () => {
    const rows = rowsFor(HARBOR.id);
    const model = buildToday(rows, readerAs("odessa"));
    expect(model.days.map((day) => day.heading)).toEqual(["Today, Monday, December 14, 2026", "Tuesday, December 15, 2026"]);
    expect(model.days[0]!.adjusters.map((group) => group.name)).toEqual(["Corin Ashdown", "Emrys Vale", "Talia Brennick"]);
    expect(Object.fromEntries(model.figures.map((figure) => [figure.label, figure.value]))).toEqual({
      "Inspections today": "2",
      Confirmed: "1",
      "Rebooked by the assistant": "1",
      "Waiting on a person": "5",
    });
    expect(model.figures[3]!.detail).toBe("3 approvals, 2 handoffs");
  });

  it("lists what needs a person, approvals soonest deadline first, then open handoffs", () => {
    const model = buildToday(rowsFor(HARBOR.id), readerAs("milo"));
    expect(model.attention.map((item) => item.id)).toEqual([
      HARBOR_IDS.proposals.otherAdjuster,
      HARBOR_IDS.proposals.weekend,
      HARBOR_IDS.proposals.inactiveAdjuster,
      HARBOR_IDS.handoffs.unknownNumber,
      HARBOR_IDS.handoffs.coverage,
    ]);
    expect(model.attention[0]!.due).toBe("Due 11:00am today");
    expect(model.attention[3]!.subject).toBe("(291) 555-0142, a number not on file");
  });

  it("offers each role only the appointment actions it holds", () => {
    const rows = rowsFor(HARBOR.id);
    const actionsOf = (key: keyof typeof HARBOR.users) =>
      buildToday(rows, readerAs(key)).days.flatMap((day) => day.adjusters.flatMap((group) => group.visits.flatMap((visit) => visit.actions)));
    expect(actionsOf("wren")).toEqual([]);
    expect(new Set(actionsOf("corin"))).toEqual(new Set(["confirm", "complete"]));
    expect(actionsOf("odessa")).not.toContain("cancel");
    const cancelled = buildToday(rows, readerAs("odessa"))
      .days[0]!.adjusters.flatMap((group) => group.visits)
      .find((visit) => visit.id === HARBOR_IDS.appointments.todayCancelled)!;
    expect(cancelled.actions).toEqual([]);
  });

  it("shows every role that may see a visit the same recent change, from appointment_changes", () => {
    const rows = rowsFor(HARBOR.id);
    const visitOf = (model: ReturnType<typeof buildToday>) =>
      model.days[0]!.adjusters.flatMap((group) => group.visits).find((visit) => visit.id === HARBOR_IDS.appointments.todayConfirmed)!;
    for (const key of ["odessa", "milo", "corin", "wren"] as const) {
      expect(visitOf(buildToday(rows, readerAs(key))).change, key).toMatch(
        /^Confirmed by Harbor Ridge scheduling assistant, December 13, 2026 at /,
      );
    }
    // With no changes on record, a visit says nothing changed. Nothing is read from the audit trail itself.
    expect(visitOf(buildToday({ ...rows, changes: [] }, readerAs("odessa"))).change).toBeNull();
  });
});

describe("the Approvals page model", () => {
  it("lists decidable proposals soonest deadline first and keeps the rest in history", () => {
    const model = buildApprovals(rowsFor(HARBOR.id), readerAs("milo"));
    expect(model.pending.map((item) => item.id)).toEqual([
      HARBOR_IDS.proposals.otherAdjuster,
      HARBOR_IDS.proposals.weekend,
      HARBOR_IDS.proposals.inactiveAdjuster,
    ]);
    expect(model.history.map((item) => [item.id, item.status.label])).toEqual([
      [HARBOR_IDS.proposals.overdueCancel, "Past its deadline"],
      [HARBOR_IDS.proposals.approvedEvening, "Approved"],
    ]);
    expect(model.history[0]!.outcome).toContain("is recorded the next time the expiry job runs");
    expect(model.history[1]!.outcome).toMatch(/^Approved by Milo Fairweather, December 13, 2026 at /);
  });

  const detailFor = (proposalId: string, key: keyof typeof HARBOR.users, change?: Partial<ProposalRow>) => {
    const rows = rowsFor(HARBOR.id);
    const proposals = rows.proposals.map((proposal) => (proposal.id === proposalId ? { ...proposal, ...change } : proposal));
    const proposal = proposals.find((candidate) => candidate.id === proposalId)!;
    return buildApprovalDetail(proposal, { ...rows, proposals }, readerAs(key));
  };

  it("shows the claim, both times, the rule, the evidence, the recommendation, and what happens if nobody answers", () => {
    const detail = detailFor(HARBOR_IDS.proposals.weekend, "milo");
    expect(detail.claimNumber).toBe("HR2612005");
    expect(detail.policyholderName).toBe("Thaddeus Wolcombe");
    expect(detail.current).toBe("Tuesday, December 15, 2026, 2:00–3:00pm");
    expect(detail.requested).toBe("Saturday, December 19, 2026, 9:00–10:00am");
    expect(detail.ruleExplanations).toEqual([
      {
        label: "Weekend visit",
        explanation: "The requested time falls on a weekend, and weekend visits needed a supervisor's approval when this was filed.",
      },
    ]);
    expect(detail.recommendation).toBe("Harbor Ridge scheduling assistant recommends approving this request.");
    expect(detail.ifNobodyAnswers).toBe(
      "If nobody decides by December 14, 2026 at 12:00pm, the proposal is declined and the inspection stays on Tuesday, December 15, 2026, 2:00–3:00pm.",
    );
    expect(detail.decision).toEqual({ canDecide: true });
  });

  it("explains why a reader cannot decide", () => {
    const reasonOf = (detail: ReturnType<typeof detailFor>) => (detail.decision.canDecide ? null : detail.decision.reason);
    expect(reasonOf(detailFor(HARBOR_IDS.proposals.weekend, "wren"))).toBe(
      "Your role can read proposals. A supervisor or an admin of your firm decides them.",
    );
    expect(reasonOf(detailFor(HARBOR_IDS.proposals.weekend, "corin"))).toBe(
      "Your role can read proposals. A supervisor or an admin of your firm decides them.",
    );
    expect(reasonOf(detailFor(HARBOR_IDS.proposals.weekend, "milo", { created_by: HARBOR.users["milo"]!.userId }))).toBe(
      "You filed this proposal, so you cannot decide it. Another supervisor or an admin of your firm must decide it.",
    );
    expect(reasonOf(detailFor(HARBOR_IDS.proposals.overdueCancel, "milo"))).toMatch(/passed its deadline/);
    expect(reasonOf(detailFor(HARBOR_IDS.proposals.approvedEvening, "milo"))).toMatch(/already settled/);
  });

  it("shows text evidence, known fields first, and counts what it leaves out", () => {
    expect(evidenceLines({ attachments: { count: 0 }, channel: "voice", request: "Saturday works better." })).toEqual({
      lines: [
        { label: "What the policyholder asked for", value: "Saturday works better." },
        { label: "Channel", value: "Phone call" },
      ],
      skipped: 1,
    });
  });
});

describe("the Handoffs page model", () => {
  it("counts handoffs by status and lists each tab in the order a person works it", () => {
    const rows = rowsFor(HARBOR.id);
    const open = buildHandoffs(rows, "open", readerAs("corin"));
    expect(open.counts).toEqual({ open: 2, claimed: 1, closed: 1 });
    expect(open.items.map((item) => item.id)).toEqual([HARBOR_IDS.handoffs.unknownNumber, HARBOR_IDS.handoffs.coverage]);
    expect(open.items[0]!.subject).toBe("(291) 555-0142, a number not on file");
    expect(open.items[0]!.fromUnknownNumber).toBe(true);
    expect(open.items[1]!.topic).toBe("Coverage");
    expect(open.items.map((item) => item.actions)).toEqual([
      ["claim", "close"],
      ["claim", "close"],
    ]);
    expect(buildHandoffs(rows, "claimed", readerAs("corin")).items[0]!.actions).toEqual(["close"]);
    expect(buildHandoffs(rows, "closed", readerAs("corin")).items[0]!.actions).toEqual([]);
  });

  it("offers no actions to a viewer", () => {
    const model = buildHandoffs(rowsFor(HARBOR.id), "open", readerAs("wren"));
    expect(model.canManage).toBe(false);
    expect(model.items.flatMap((item) => item.actions)).toEqual([]);
  });
});

describe("the Conversations page model", () => {
  it("groups receipts into conversations with turns, tools, cost, and whether a person was needed", () => {
    const rows = rowsFor(HARBOR.id);
    const model = buildConversations(rows, readerAs("odessa"));
    expect(model.conversations.map((item) => [item.policyholderName, item.channel, item.turns, item.outcome.label, item.personNeeded])).toEqual([
      ["Thaddeus Wolcombe", "Text message", 1, "Filed a proposal", "Yes, a supervisor decides a proposal"],
      ["Augustin Merriweather", "Text message", 2, "Confirmed the visit", "No"],
      ["Thaddeus Wolcombe", "Phone call", 1, "Handed to a person", "Yes, handed to a person"],
      ["Linnea Corwood", "Text message", 1, "Rebooked within policy", "No"],
    ]);
    const confirmed = model.conversations[1]!;
    expect(confirmed.turnLines.map((turn) => turn.timing)).toEqual([
      "Latency 1.2 s",
      "Model 1.3 s over 2 calls, tools 0.1 s, topic check 0.4 s",
    ]);
    expect(confirmed.costMicroUsd).toBe(33_800);
    expect(confirmed.toolCalls).toBe(1);
    expect(model.conversations[2]!.callLength).toBe("2 minutes 41 seconds");
    expect(model.conversations[3]!.partial).toBe(true);
    expect(model.conversations.map((item) => item.outstandingHandoffs)).toEqual([1, 1, 1, 0]);
  });

  it("shows an abandoned call as ended early, and never lets it hide what an earlier receipt did", () => {
    const rows = rowsFor(HARBOR.id);
    const handedOff = rows.receipts.find((receipt) => receipt.channel === "voice" && receipt.outcome === "handed_to_person")!;
    const confirmed = rows.receipts.find((receipt) => receipt.outcome === "confirmed")!;
    const at = (hours: number) => new Date(Date.parse(handedOff.created_at) + hours * 3_600_000).toISOString();
    const withAbandoned = {
      ...rows,
      receipts: [
        ...rows.receipts,
        // A second call from the same caller an hour after the handoff, ended early.
        { ...handedOff, id: "00000000-0000-4000-8000-00000000ab01", outcome: "abandoned" as const, tool_calls: 0, created_at: at(1) },
        // A first call from another caller, ended early.
        { ...handedOff, id: "00000000-0000-4000-8000-00000000ab02", claim_id: confirmed.claim_id, outcome: "abandoned" as const, tool_calls: 0, created_at: at(2) },
      ],
    };
    const model = buildConversations(withAbandoned, readerAs("odessa"));
    const calls = model.conversations.filter((item) => item.channel === "Phone call");
    expect(calls.map((item) => [item.policyholderName, item.turns, item.outcome.label, item.personNeeded])).toEqual([
      ["Augustin Merriweather", 1, "Call ended early", "No"],
      ["Thaddeus Wolcombe", 2, "Handed to a person", "Yes, handed to a person"],
    ]);
    expect(calls[1]!.turnLines.map((turn) => turn.outcome.label)).toEqual(["Handed to a person", "Call ended early"]);
  });

  it("leaves out the sections a role cannot read", () => {
    const rows = rowsFor(HARBOR.id);
    expect(buildConversations(rows, readerAs("odessa")).records).toHaveLength(1);
    const supervisor = buildConversations(rows, readerAs("milo"));
    expect(supervisor.records).toBeNull();
    expect(supervisor.intelligence).toHaveLength(1);
    const adjuster = buildConversations(rows, readerAs("corin"));
    expect(adjuster.records).toBeNull();
    expect(adjuster.intelligence).toBeNull();
  });
});

describe("the Policies page model", () => {
  it("states each setting in plain language and shows the four person-only topics as fixed", () => {
    const model = buildPolicies(rowsFor(HARBOR.id).policy, readerAs("odessa"));
    expect(model.canEdit).toBe(true);
    const fixed = model.lines.filter((line) => line.fixed);
    expect(fixed.map((line) => line.request)).toEqual([
      "Coverage questions",
      "Claim value questions",
      "Liability questions",
      "Payment questions",
    ]);
    expect(fixed.every((line) => line.handling.label === "Person only")).toBe(true);
    const weekend = model.lines.find((line) => line.request === "Weekend visit")!;
    expect(weekend.setting).toBe("Weekend visits need a supervisor's approval");
    expect(weekend.handling.label).toBe("Needs approval");
    expect(model.settings.find((setting) => setting.label === "If nobody decides in time")).toMatchObject({ value: "Decline", fixed: true });
    expect(model.settings.find((setting) => setting.label === "Quiet hours")!.meaning).toMatch(/never go out inside these hours/);
    expect(model.reminders.map((setting) => [setting.label, setting.value])).toEqual([
      ["Reminders", "On"],
      ["Channels", "Phone call"],
      ["When reminders start", "48 hours before the visit"],
      ["Attempts", "3 attempts, 2 hours apart"],
      ["Visits per adjuster per day", "6"],
    ]);
    for (const line of model.lines) expect(line.meaning.length).toBeGreaterThan(0);
  });

  it("follows the settings when they change, and lets only admins edit", () => {
    const policy = { ...rowsFor(HARBOR.id).policy, weekends_allowed: true, person_only_topics: ["scheduling", "coverage", "claim_value", "liability", "payment"] as FirmPolicyRow["person_only_topics"] };
    const model = buildPolicies(policy, readerAs("milo"));
    expect(model.canEdit).toBe(false);
    expect(model.lines.find((line) => line.request === "Weekend visit")!.handling.label).toBe("Assistant acts");
    expect(model.lines[0]!.handling.label).toBe("Person only");
  });
});
