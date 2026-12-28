// Refusals. The console hides actions a role cannot take, and it never
// refuses a write on its own. These tests post the hidden actions anyway
// and check that the request reached the database function, that the fake
// answered with the database's error code, and that the page shows the
// right message with the right status.
import { describe, expect, it } from "vitest";

import { FIELD } from "../../src/console/policy-form";
import {
  APPOINTMENT_MESSAGES,
  classifyAppointmentError,
  classifyDecisionError,
  classifyHandoffError,
  classifyPolicyError,
  HANDOFF_MESSAGES,
  POLICY_MESSAGES,
  PROPOSAL_MESSAGES,
} from "../../src/console/writes";
import { LOCKED_PERSON_ONLY_TOPICS } from "../../src/domain/policy";
import { buildTables, fakeFor, HARBOR, HARBOR_IDS, HERON, sessionTables } from "./fixtures";
import { consoleTestApp, escapeHtml, getPage, postPage } from "./harness";

const CONTRACTION = /\b\w+n't\b|\b\w+'(re|ll|ve|d|m)\b|\bcan't\b|\bwon't\b/i;

describe("refusal messages", () => {
  const messages = [
    ...Object.values(PROPOSAL_MESSAGES),
    ...Object.values(HANDOFF_MESSAGES),
    ...Object.values(APPOINTMENT_MESSAGES),
    ...Object.values(POLICY_MESSAGES),
  ];

  it.each(messages)("uses no contractions or exclamation points: %s", (message) => {
    expect(message).not.toMatch(CONTRACTION);
    expect(message).not.toContain("!");
  });

  it("maps each proposal_decide error code to its message", () => {
    expect(classifyDecisionError({ code: "P0002", message: "proposal not found" })).toEqual({ kind: "missing" });
    expect(classifyDecisionError({ code: "42501", message: "x", hint: "own_proposal" })).toEqual({
      kind: "forbidden",
      message: PROPOSAL_MESSAGES.ownProposal,
    });
    expect(classifyDecisionError({ code: "42501", message: "x" })).toEqual({ kind: "forbidden", message: PROPOSAL_MESSAGES.forbidden });
    expect(classifyDecisionError({ code: "VL003", message: "the proposal is already approved" })).toEqual({
      kind: "conflict",
      message: PROPOSAL_MESSAGES.closed,
    });
    expect(classifyDecisionError({ code: "VL015", message: "x" })).toEqual({ kind: "conflict", message: PROPOSAL_MESSAGES.changedSince });
    expect(classifyDecisionError({ code: "VL002", message: "x" }).kind).toBe("conflict");
    expect(classifyDecisionError({ code: "23P01", message: "x" })).toEqual({ kind: "conflict", message: PROPOSAL_MESSAGES.slotTaken });
    expect(
      classifyDecisionError({
        code: "P0001",
        message: "the requested adjuster is no longer an active adjuster in this firm. Decline the proposal instead",
      }),
    ).toEqual({ kind: "conflict", message: PROPOSAL_MESSAGES.adjusterInactive });
  });

  it("maps handoff, appointment, and policy error codes to their messages", () => {
    expect(classifyHandoffError({ code: "VL003", message: "x" }, "claim").kind).toBe("conflict");
    expect(classifyHandoffError({ code: "42501", message: "x" }, "close")).toEqual({ kind: "forbidden", message: HANDOFF_MESSAGES.forbidden });
    expect(classifyAppointmentError({ code: "P0001", message: "illegal status transition completed -> confirmed" })).toEqual({
      kind: "conflict",
      message: APPOINTMENT_MESSAGES.illegal,
    });
    expect(classifyAppointmentError({ code: "VL001", message: "x" }).kind).toBe("conflict");
    const check = (constraint: string) =>
      classifyPolicyError({ code: "23514", message: `new row for relation "firm_policies" violates check constraint "${constraint}"` });
    expect(check("firm_policies_person_only_locked")).toEqual({ kind: "invalid", message: POLICY_MESSAGES.lockedTopics });
    expect(check("firm_policies_expiry_never_approves")).toEqual({ kind: "invalid", message: POLICY_MESSAGES.expiryNeverApproves });
    expect(check("firm_policies_business_hours")).toEqual({ kind: "invalid", message: POLICY_MESSAGES.businessHours });
    expect(check("firm_policies_quiet_hours")).toEqual({ kind: "invalid", message: POLICY_MESSAGES.quietHours });
    expect(check("firm_policies_inspection_deadline_days_check")).toEqual({ kind: "invalid", message: POLICY_MESSAGES.deadlineDays });
    expect(check("firm_policies_proposal_expiry_minutes_check")).toEqual({ kind: "invalid", message: POLICY_MESSAGES.expiryMinutes });
    expect(check("something_new")).toEqual({ kind: "invalid", message: POLICY_MESSAGES.fixedLimit });
    expect(classifyPolicyError({ code: "42501", message: "x" })).toEqual({ kind: "forbidden", message: POLICY_MESSAGES.forbidden });
  });
});

describe("deciding a proposal", () => {
  const decide = async (key: string, proposalId: string, decision: "approve" | "decline", tables = sessionTables()) => {
    const session = fakeFor(HARBOR, key, tables);
    const page = await postPage(consoleTestApp(session), `/console/approvals/${proposalId}/${decision}`);
    const proposal = (tables.proposals ?? []).find((row) => row["id"] === proposalId);
    return { page, session, proposal };
  };

  it.each(["wren", "corin"])("refuses %s through the database when the hidden button is posted anyway", async (key) => {
    const { page, session, proposal } = await decide(key, HARBOR_IDS.proposals.weekend, "approve");
    expect(session.calls.map((call) => call.name)).toEqual(["proposal_decide"]);
    expect(page.status).toBe(403);
    expect(page.html).toContain(escapeHtml(PROPOSAL_MESSAGES.forbidden));
    expect(page.html).toContain('role="alert"');
    expect(proposal?.["status"]).toBe("pending");
  });

  it("refuses the person who filed the proposal", async () => {
    const tables = sessionTables();
    const weekend = tables.proposals!.find((row) => row["id"] === HARBOR_IDS.proposals.weekend)!;
    weekend["created_by"] = HARBOR.users["milo"]!.userId;
    const { page, proposal } = await decide("milo", HARBOR_IDS.proposals.weekend, "approve", tables);
    expect(page.status).toBe(403);
    expect(page.html).toContain(escapeHtml(PROPOSAL_MESSAGES.ownProposal));
    expect(proposal?.["status"]).toBe("pending");
  });

  it("refuses a proposal past its deadline and one already decided", async () => {
    for (const id of [HARBOR_IDS.proposals.overdueCancel, HARBOR_IDS.proposals.approvedEvening]) {
      const { page } = await decide("milo", id, "approve");
      expect(page.status).toBe(409);
      expect(page.html).toContain(escapeHtml(PROPOSAL_MESSAGES.closed));
    }
  });

  it("refuses to approve a move to an adjuster who is no longer active, and still allows a decline", async () => {
    const tables = sessionTables();
    const approve = await decide("milo", HARBOR_IDS.proposals.inactiveAdjuster, "approve", tables);
    expect(approve.page.status).toBe(409);
    expect(approve.page.html).toContain(escapeHtml(PROPOSAL_MESSAGES.adjusterInactive));
    expect(approve.proposal?.["status"]).toBe("pending");
    const decline = await decide("milo", HARBOR_IDS.proposals.inactiveAdjuster, "decline", tables);
    expect(decline.page.status).toBe(303);
    expect(decline.proposal?.["status"]).toBe("declined");
  });

  it("approves through the audited function and confirms it after the redirect", async () => {
    const tables = sessionTables();
    const { page, proposal, session } = await decide("milo", HARBOR_IDS.proposals.weekend, "approve", tables);
    expect(page.status).toBe(303);
    expect(page.location).toBe("/console/approvals?saved=approve");
    expect(session.calls).toEqual([
      { name: "proposal_decide", args: { p_proposal_id: HARBOR_IDS.proposals.weekend, p_decision: "approve" } },
    ]);
    expect(proposal?.["status"]).toBe("approved");
    const after = await getPage(consoleTestApp(fakeFor(HARBOR, "milo", tables)), "/console/approvals?saved=approve");
    expect(after.html).toContain("Proposal approved and the change applied.");
  });

  it("answers another firm's proposal as missing", async () => {
    const tables = sessionTables();
    const heronProposal = tables.proposals!.find((row) => row["firm_id"] === HERON.id)!;
    const { page } = await decide("milo", String(heronProposal["id"]), "approve", tables);
    expect(page.status).toBe(404);
    expect(heronProposal["status"]).toBe("pending");
  });

  it("ignores a decision word the database does not know", async () => {
    const session = fakeFor(HARBOR, "milo");
    const page = await postPage(consoleTestApp(session), `/console/approvals/${HARBOR_IDS.proposals.weekend}/maybe`);
    expect(page.status).toBe(404);
    expect(session.calls).toEqual([]);
  });
});

describe("following up on a handoff", () => {
  it("refuses a viewer through the database", async () => {
    const tables = buildTables();
    const session = fakeFor(HARBOR, "wren", tables);
    const page = await postPage(consoleTestApp(session), `/console/handoffs/${HARBOR_IDS.handoffs.coverage}/claim`);
    expect(session.calls.map((call) => call.name)).toEqual(["handoff_claim"]);
    expect(page.status).toBe(403);
    expect(page.html).toContain(escapeHtml(HANDOFF_MESSAGES.forbidden));
  });

  it("lets an adjuster claim, refuses a second claim, and closes", async () => {
    const tables = buildTables();
    const app = consoleTestApp(fakeFor(HARBOR, "corin", tables));
    const claim = await postPage(app, `/console/handoffs/${HARBOR_IDS.handoffs.unknownNumber}/claim`);
    expect(claim.status).toBe(303);
    expect(claim.location).toBe("/console/handoffs?saved=claim");
    const again = await postPage(app, `/console/handoffs/${HARBOR_IDS.handoffs.unknownNumber}/claim`);
    expect(again.status).toBe(409);
    expect(again.html).toContain(escapeHtml(HANDOFF_MESSAGES.alreadyTaken));
    const close = await postPage(app, `/console/handoffs/${HARBOR_IDS.handoffs.unknownNumber}/close`);
    expect(close.status).toBe(303);
    const row = tables.handoffs!.find((handoff) => handoff["id"] === HARBOR_IDS.handoffs.unknownNumber)!;
    expect(row["status"]).toBe("closed");
  });
});

describe("changing an inspection from the Today page", () => {
  it("refuses a viewer through the database", async () => {
    const session = fakeFor(HARBOR, "wren");
    const page = await postPage(consoleTestApp(session), `/console/appointments/${HARBOR_IDS.appointments.todayScheduled}/confirm`);
    expect(session.calls.map((call) => call.name)).toEqual(["appointment_confirm", "appointment_changes"]);
    expect(page.status).toBe(403);
    expect(page.html).toContain(escapeHtml(APPOINTMENT_MESSAGES.forbidden));
  });

  it("refuses a change the status does not allow", async () => {
    const page = await postPage(
      consoleTestApp(fakeFor(HARBOR, "corin")),
      `/console/appointments/${HARBOR_IDS.appointments.todayCancelled}/complete`,
    );
    expect(page.status).toBe(409);
    expect(page.html).toContain(escapeHtml(APPOINTMENT_MESSAGES.illegal));
  });

  it("confirms through the audited function", async () => {
    const tables = buildTables();
    const page = await postPage(
      consoleTestApp(fakeFor(HARBOR, "corin", tables)),
      `/console/appointments/${HARBOR_IDS.appointments.todayScheduled}/confirm`,
    );
    expect(page.status).toBe(303);
    expect(page.location).toBe("/console?saved=confirm");
    expect(tables.appointments!.find((row) => row["id"] === HARBOR_IDS.appointments.todayScheduled)!["status"]).toBe("confirmed");
  });
});

describe("changing the firm's settings", () => {
  const validForm = (): Record<string, string | string[]> => ({
    [FIELD.inspectionDeadlineDays]: "10",
    [FIELD.businessHoursStart]: "07:30",
    [FIELD.businessHoursEnd]: "17:00",
    [FIELD.weekends]: "assistant",
    [FIELD.adjusterChange]: "approval",
    [FIELD.quietHoursStart]: "21:00",
    [FIELD.quietHoursEnd]: "08:00",
    [FIELD.proposalExpiryMinutes]: "90",
    [FIELD.expiryOutcome]: "decline",
    [FIELD.personOnlyTopic]: [...LOCKED_PERSON_ONLY_TOPICS],
  });

  const post = async (key: string, fields: Record<string, string | string[]>, tables = buildTables()) => {
    const session = fakeFor(HARBOR, key, tables);
    const page = await postPage(consoleTestApp(session), "/console/policies", fields);
    const policy = tables.firm_policies!.find((row) => row["firm_id"] === HARBOR.id)!;
    return { page, session, policy };
  };

  it("saves an admin's change through firm_policy_update for the admin's own firm", async () => {
    const { page, session, policy } = await post("odessa", validForm());
    expect(page.status).toBe(303);
    expect(page.location).toBe("/console/policies?saved=policy");
    expect(session.calls[0]!.args).toMatchObject({ p_firm_id: HARBOR.id, p_weekends_allowed: true, p_proposal_expiry_minutes: 90 });
    expect(policy["weekends_allowed"]).toBe(true);
    expect(policy["inspection_deadline_days"]).toBe(10);
  });

  it("refuses a supervisor through the database", async () => {
    const { page, session, policy } = await post("milo", validForm());
    expect(session.calls.map((call) => call.name)).toEqual(["firm_policy_update"]);
    expect(page.status).toBe(403);
    expect(page.html).toContain(escapeHtml(POLICY_MESSAGES.forbidden));
    expect(policy["weekends_allowed"]).toBe(false);
  });

  it("refuses a post that drops a fixed person-only topic", async () => {
    const { page, policy } = await post("odessa", { ...validForm(), [FIELD.personOnlyTopic]: ["claim_value", "liability", "payment"] });
    expect(page.status).toBe(400);
    expect(page.html).toContain(escapeHtml(POLICY_MESSAGES.lockedTopics));
    expect(policy["person_only_topics"]).toEqual(["coverage", "claim_value", "liability", "payment"]);
  });

  it("refuses a post that would approve proposals nobody decides", async () => {
    const { page } = await post("odessa", { ...validForm(), [FIELD.expiryOutcome]: "approve" });
    expect(page.status).toBe(400);
    expect(page.html).toContain(escapeHtml(POLICY_MESSAGES.expiryNeverApproves));
  });

  it("shows the database's range and order checks as messages and keeps what was entered", async () => {
    const hours = await post("odessa", { ...validForm(), [FIELD.businessHoursStart]: "18:00", [FIELD.businessHoursEnd]: "08:00" });
    expect(hours.page.status).toBe(400);
    expect(hours.page.html).toContain(escapeHtml(POLICY_MESSAGES.businessHours));
    expect(hours.page.html).toContain('value="18:00"');
    const days = await post("odessa", { ...validForm(), [FIELD.inspectionDeadlineDays]: "120" });
    expect(days.page.html).toContain(escapeHtml(POLICY_MESSAGES.deadlineDays));
    const minutes = await post("odessa", { ...validForm(), [FIELD.proposalExpiryMinutes]: "3" });
    expect(minutes.page.html).toContain(escapeHtml(POLICY_MESSAGES.expiryMinutes));
    const quiet = await post("odessa", { ...validForm(), [FIELD.quietHoursEnd]: "21:00" });
    expect(quiet.page.html).toContain(escapeHtml(POLICY_MESSAGES.quietHours));
  });

  it("asks for a whole number before sending anything", async () => {
    const { page, session } = await post("odessa", { ...validForm(), [FIELD.inspectionDeadlineDays]: "ten" });
    expect(page.status).toBe(400);
    expect(page.html).toContain("Enter the inspection deadline as a whole number of days.");
    expect(session.calls).toEqual([]);
  });

  it("adds scheduling to the person-only list when the box is checked", async () => {
    const { session } = await post("odessa", { ...validForm(), [FIELD.schedulingToPerson]: "yes" });
    expect(session.calls[0]!.args["p_person_only_topics"]).toEqual(["scheduling", ...LOCKED_PERSON_ONLY_TOPICS]);
  });
});
