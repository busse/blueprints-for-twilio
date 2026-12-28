// Firm isolation one layer above the fake's row-level security: with the
// client scoped to one firm, no console page renders another firm's names,
// claim numbers, phone numbers, summaries, or row ids. A page that widened
// a read or joined rows across firms would fail here.
import { describe, expect, it } from "vitest";

import { canReadCostReport, type MemberRole } from "../../src/domain/roles";
import { buildTables, fakeFor, HARBOR, HERON, type FirmFixture } from "./fixtures";
import { CONSOLE_PAGES, consoleTestApp, escapeHtml, getPage } from "./harness";

const staffOf = (firm: FirmFixture) =>
  Object.entries(firm.users)
    .filter(([key, user]) => user.role !== "agent" && key !== "basil")
    .map(([key, user]) => ({ key, role: user.role as MemberRole }));

const pairs: [FirmFixture, FirmFixture][] = [
  [HARBOR, HERON],
  [HERON, HARBOR],
];

describe.each(pairs)("pages for %s", (firm, other) => {
  it.each(staffOf(firm))("show nothing of the other firm to $key ($role)", async ({ key, role }) => {
    const tables = buildTables();
    const ownProposals = (tables.proposals ?? []).filter((row) => row["firm_id"] === firm.id).map((row) => String(row["id"]));
    const paths = [
      ...CONSOLE_PAGES,
      ...ownProposals.map((id) => `/console/approvals/${id}`),
      ...(canReadCostReport(role) ? ["/console/ledger"] : []),
    ];
    for (const path of paths) {
      const page = await getPage(consoleTestApp(fakeFor(firm, key, tables)), path);
      expect(page.status, path).toBe(200);
      expect(page.html, path).toContain(escapeHtml(firm.name));
      for (const marker of other.markers) {
        expect(page.html, `${path} leaks ${marker}`).not.toContain(escapeHtml(marker));
      }
    }
  });

  it("render the firm's own rows, so the check above is not vacuous", async () => {
    const page = await getPage(consoleTestApp(fakeFor(firm, Object.keys(firm.users)[0]!)), "/console/handoffs");
    const ownNumber = firm.markers.find((marker) => marker.startsWith("("))!;
    expect(page.html).toContain(ownNumber);
  });
});
