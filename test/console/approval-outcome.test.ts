// After a decision, the proposal detail shows the inspection's time when
// the proposal was filed, what was requested, where the inspection is now,
// and the outcome, and it names the passkey that signed. Before these
// fixes it showed the moved time twice after an approval.
import { describe, expect, it } from "vitest";

import { buildApprovalDetail, type Reader } from "../../src/console/view-models";
import type { AppointmentRow, ClaimRow, FirmPolicyRow, MembershipRow, PolicyholderRow, ProposalRow } from "../../src/console/rows";
import { buildTables, fakeFor, HARBOR, HARBOR_IDS, NOW } from "./fixtures";
import { consoleTestApp, escapeHtml, getPage } from "./harness";

const reader: Reader = { userId: HARBOR.users["milo"]!.userId, role: "supervisor", timeZone: HARBOR.timeZone, now: NOW };

const FILED = { starts: "2026-12-15T19:00:00.000Z", ends: "2026-12-15T20:00:00.000Z" };

/** The weekend proposal after a decision: the appointment sits at the requested time, as approval leaves it. */
const settled = (change: Partial<ProposalRow>, moved = true) => {
  const tables = buildTables();
  const of = <Row>(name: keyof typeof tables) =>
    ((tables[name] ?? []) as Record<string, unknown>[]).filter((row) => row["firm_id"] === HARBOR.id) as unknown as Row[];
  const proposals = of<ProposalRow>("proposals").map((proposal) =>
    proposal.id === HARBOR_IDS.proposals.weekend
      ? {
          ...proposal,
          original_starts_at: FILED.starts,
          original_ends_at: FILED.ends,
          original_adjuster_id: proposal.requested_adjuster_id,
          decided_at: "2026-12-14T14:30:00.000Z",
          decided_by: HARBOR.users["odessa"]!.userId,
          ...change,
        }
      : proposal,
  );
  const proposal = proposals.find((candidate) => candidate.id === HARBOR_IDS.proposals.weekend)!;
  const appointments = of<AppointmentRow>("appointments").map((appointment) =>
    moved && appointment.id === proposal.appointment_id
      ? { ...appointment, starts_at: proposal.requested_starts_at!, ends_at: proposal.requested_ends_at! }
      : appointment,
  );
  return buildApprovalDetail(
    proposal,
    {
      roster: of<MembershipRow>("memberships"),
      proposals,
      appointments,
      claims: of<ClaimRow>("claims"),
      policyholders: of<PolicyholderRow>("policyholders"),
      policy: of<FirmPolicyRow>("firm_policies")[0]!,
    },
    reader,
  );
};

describe("the proposal detail after a decision", () => {
  it("after approval, shows the time when filed, the requested time, and the inspection now, which differ", () => {
    const detail = settled({ status: "approved", decided_with: "passkey" });
    expect(detail.timeLabel).toBe("Time when filed");
    expect(detail.current).toBe("Tuesday, December 15, 2026, 2:00–3:00pm");
    expect(detail.requested).toBe("Saturday, December 19, 2026, 9:00–10:00am");
    expect(detail.inspectionNow).toMatch(/^Saturday, December 19, 2026, 9:00–10:00am, with /);
    expect(detail.result).toBe("Approved, so the inspection moved to the requested time.");
  });

  it("after decline and after expiry, says the inspection kept its time when filed", () => {
    const declined = settled({ status: "declined", decided_with: "passkey" }, false);
    expect(declined.result).toBe("Declined, so the inspection kept its time when filed.");
    expect(declined.inspectionNow).toMatch(/^Tuesday, December 15, 2026, 2:00–3:00pm, with /);
    const expired = settled({ status: "expired", decided_by: null, decided_with: null }, false);
    expect(expired.result).toMatch(/declined by default and the inspection kept its time when filed\.$/);
    expect(expired.signedWith).toBeNull();
  });

  it("names the passkey that signed and when it was added", () => {
    const detail = settled({
      status: "approved",
      decided_with: "passkey",
      decided_credential_label: "Work phone",
      decided_credential_created_at: "2026-12-10T16:00:00.000Z",
    });
    expect(detail.signedWith).toBe('Signed with the passkey "Work phone", added December 10, 2026 at 11:00am.');
  });

  it("says when a decision used the session or was seeded history", () => {
    expect(settled({ status: "approved", decided_with: "session" }).signedWith).toMatch(/signed-in session, with no passkey/);
    expect(settled({ status: "approved", decided_with: "recorded" }).signedWith).toMatch(/^Recorded as history/);
  });

  it("while it waits, still says Current time and shows no outcome", () => {
    const detail = settled({ status: "pending", decided_at: null, decided_by: null }, false);
    expect(detail.timeLabel).toBe("Current time");
    expect(detail.inspectionNow).toBeNull();
    expect(detail.result).toBeNull();
  });

  it("renders the passkey's name on the page", async () => {
    const tables = buildTables();
    const row = tables.proposals!.find((proposal) => proposal["id"] === HARBOR_IDS.proposals.approvedEvening)!;
    Object.assign(row, { decided_with: "passkey", decided_credential_label: "Work phone", decided_credential_created_at: "2026-12-10T16:00:00.000Z" });
    const page = await getPage(consoleTestApp(fakeFor(HARBOR, "wren", tables)), `/console/approvals/${String(row["id"])}`);
    expect(page.html).toContain(escapeHtml('Signed with the passkey "Work phone", added December 10, 2026 at 11:00am.'));
    expect(page.html).toContain("Time when filed");
  });
});
