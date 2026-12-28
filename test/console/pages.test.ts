// Rendered console pages for each role, through the console router with a
// fake client: which actions each role sees, the labels that must always
// be there, and how the console answers a signed-out or agent session.
import { describe, expect, it } from "vitest";

import { NO_TRANSCRIPT_NOTICE } from "../../src/console/pages/conversations";
import { PASSKEY_NOTICE, SIGNOFF_NOTICES } from "../../src/console/pages/approvals";
import { canReadCostReport, hasPermission, type MemberRole } from "../../src/domain/roles";
import { HARBOR, HARBOR_IDS, fakeFor, profileOf, buildTables, sessionTables } from "./fixtures";
import { createFakeClient } from "./fake-client";
import { CONSOLE_PAGES, consoleTestApp, escapeHtml, getPage } from "./harness";
import { NOW } from "./fixtures";

const STAFF: { key: string; role: MemberRole }[] = [
  { key: "odessa", role: "admin" },
  { key: "milo", role: "supervisor" },
  { key: "corin", role: "adjuster" },
  { key: "wren", role: "viewer" },
];

const render = async (key: string, path: string) => getPage(consoleTestApp(fakeFor(HARBOR, key)), path);

describe.each(STAFF)("the console for $key ($role)", ({ key, role }) => {
  it.each(CONSOLE_PAGES)("renders %s", async (path) => {
    const page = await render(key, path);
    expect(page.status).toBe(200);
    expect(page.html).toContain(escapeHtml(HARBOR.name));
    expect(page.html).toContain(escapeHtml(HARBOR.users[key]!.displayName));
    expect(page.html).toContain('action="/logout"');
  });

  it("shows the navigation with counts of what needs a person", async () => {
    const page = await render(key, "/console");
    for (const href of ["/console", "/console/approvals", "/console/handoffs", "/console/conversations", "/console/policies"]) {
      expect(page.html).toContain(`href="${href}"`);
    }
    expect(page.html.includes('href="/console/ledger"')).toBe(canReadCostReport(role));
    expect(page.html).toMatch(/Approvals<\/span><span class="count">3<span class="visually-hidden"> waiting for a decision/);
    expect(page.html).toMatch(/Handoffs<\/span><span class="count">2<span class="visually-hidden"> open/);
    expect(page.html).toContain('aria-current="page"');
  });

  it("folds every link of the side column behind one phone menu, and keeps two counts beside it", async () => {
    const { html } = await render(key, "/console");
    const linksIn = (markup: string): string[] => [...markup.matchAll(/href="([^"]+)"/g)].map((match) => match[1] ?? "");
    const between = (from: string, to: string): string => html.slice(html.indexOf(from), html.indexOf(to, html.indexOf(from)));
    const phoneMenu = between('<details class="menu">', "</details>");
    const sideColumn = between('<header class="sidebar">', "</nav>");
    expect(linksIn(sideColumn).length).toBeGreaterThan(5);
    // The side column's first link is the brand, which the phone bar leaves out.
    expect(linksIn(phoneMenu)).toEqual(linksIn(sideColumn).slice(1));
    expect(phoneMenu).toContain('action="/logout"');
    expect(linksIn(between('<ul class="waiting"', "</ul>"))).toEqual(["/console/approvals", "/console/handoffs"]);
  });

  it("offers appointment actions only to roles that hold them", async () => {
    const page = await render(key, "/console");
    expect(page.html.includes(`/console/appointments/${HARBOR_IDS.appointments.todayScheduled}/confirm"`)).toBe(
      hasPermission(role, "appointments.confirm"),
    );
    expect(page.html.includes(`/console/appointments/${HARBOR_IDS.appointments.todayConfirmed}/complete"`)).toBe(
      hasPermission(role, "appointments.complete"),
    );
    expect(page.html).not.toContain("/cancel\"");
  });

  it("offers passkey sign-off only to roles that decide proposals", async () => {
    const tables = buildTables();
    tables.passkey_credentials = [
      {
        id: "00000000-0000-4000-a000-000000000001",
        firm_id: HARBOR.id,
        user_id: HARBOR.users[key]!.userId,
        credential_id: "AAAAAAAAAAAAAAAAAAAAAA",
        label: "Phone",
        created_at: NOW.toISOString(),
        last_used_at: null,
      },
    ];
    const page = await getPage(
      consoleTestApp(fakeFor(HARBOR, key, tables), { PASSKEY_VERIFIER_KEY: "v".repeat(32), APP_ORIGIN: "http://localhost" }),
      `/console/approvals/${HARBOR_IDS.proposals.weekend}`,
    );
    const decides = hasPermission(role, "proposals.decide");
    expect(page.html.includes(`/console/approvals/${HARBOR_IDS.proposals.weekend}/approve/sign"`)).toBe(decides);
    expect(page.html.includes(`/console/approvals/${HARBOR_IDS.proposals.weekend}/decline/sign"`)).toBe(decides);
    expect(page.html).not.toContain(`/console/approvals/${HARBOR_IDS.proposals.weekend}/approve"`);
    expect(page.html).toContain(escapeHtml(PASSKEY_NOTICE));
  });

  it("offers session decisions only when the firm turned session sign-off on", async () => {
    const page = await getPage(consoleTestApp(fakeFor(HARBOR, key, sessionTables())), `/console/approvals/${HARBOR_IDS.proposals.weekend}`);
    const decides = hasPermission(role, "proposals.decide");
    expect(page.html.includes(`/console/approvals/${HARBOR_IDS.proposals.weekend}/approve"`)).toBe(decides);
    expect(page.html.includes(`/console/approvals/${HARBOR_IDS.proposals.weekend}/decline"`)).toBe(decides);
    expect(page.html.includes("Approve proposal")).toBe(decides);
    expect(page.html).toContain(escapeHtml(SIGNOFF_NOTICES.session));
    if (!decides) expect(page.html).toContain("A supervisor or an admin of your firm decides them.");
  });

  it("never offers a decision on a settled or overdue proposal", async () => {
    for (const id of [HARBOR_IDS.proposals.overdueCancel, HARBOR_IDS.proposals.approvedEvening]) {
      const page = await render(key, `/console/approvals/${id}`);
      expect(page.status).toBe(200);
      expect(page.html).not.toContain(`/console/approvals/${id}/approve"`);
    }
  });

  it("offers claim and close only to roles that follow up on handoffs", async () => {
    const page = await render(key, "/console/handoffs");
    const manages = hasPermission(role, "handoffs.manage");
    expect(page.html.includes(`/console/handoffs/${HARBOR_IDS.handoffs.coverage}/claim"`)).toBe(manages);
    expect(page.html.includes(`/console/handoffs/${HARBOR_IDS.handoffs.unknownNumber}/close"`)).toBe(manages);
    expect(page.html).toContain("(291) 555-0142, a number not on file");
  });

  it("shows the fixed person-only topics on the Policies page and the form only to admins", async () => {
    const page = await render(key, "/console/policies");
    expect(page.html.match(/Fixed for every firm/g)).toHaveLength(4);
    for (const topic of ["Coverage questions", "Claim value questions", "Liability questions", "Payment questions"]) {
      expect(page.html).toContain(topic);
    }
    expect(page.html.includes('action="/console/policies"')).toBe(hasPermission(role, "policies.update"));
    expect(page.html.includes("Save settings")).toBe(hasPermission(role, "policies.update"));
  });

  it("says plainly that no transcript is stored", async () => {
    const page = await render(key, "/console/conversations");
    expect(page.html).toContain(escapeHtml(NO_TRANSCRIPT_NOTICE));
    expect(page.html.toLowerCase()).not.toContain("transcript of");
  });

  it("opens the ledger only for roles that may read the cost report", async () => {
    const page = await render(key, "/console/ledger");
    if (canReadCostReport(role)) {
      expect(page.status).toBe(200);
      expect(page.html).toContain("Estimates at list prices");
      expect(page.html.match(/Estimate at list prices/g)!.length).toBeGreaterThanOrEqual(3);
      expect(page.html).toContain("Cost per saved inspection, fully loaded");
      expect(page.html).toContain("$0.0258");
      expect(page.html).toContain("$0.114250");
      // The receipts' $0.228500 plus two summaries measured after the end, $0.024340.
      expect(page.html).toContain("With operators measured after the end");
      expect(page.html).toContain("$0.2528");
      expect(page.html).toContain("Adds 4,868 Conversation Intelligence characters");
      expect(page.html).toContain('href="/console/ledger/method"');
    } else {
      expect(page.status).toBe(403);
      expect(page.html).toContain("Your role does not allow reading the ledger.");
    }
  });
});

describe("sessions the console does not serve", () => {
  it("sends a signed-out visitor to sign in and remembers the page", async () => {
    const page = await getPage(consoleTestApp(null), "/console/approvals");
    expect(page.status).toBe(302);
    expect(page.location).toBe("/login?next=%2Fconsole%2Fapprovals");
  });

  it("refuses the agent account", async () => {
    const profile = profileOf(HARBOR, "assistant");
    const fake = createFakeClient({
      tables: buildTables(),
      scope: { firmId: HARBOR.id, userId: profile.userId, role: "agent" },
      now: NOW,
    });
    const page = await getPage(consoleTestApp({ ...fake, profile }), "/console");
    expect(page.status).toBe(403);
    expect(page.html).toContain("cannot use the firm console");
  });
});

describe("paths that name nothing", () => {
  it("answers a malformed or unknown proposal id with a not-found page", async () => {
    expect((await render("milo", "/console/approvals/not-an-id")).status).toBe(404);
    const unknown = await render("milo", "/console/approvals/00000000-0000-4000-8000-00000000ffff");
    expect(unknown.status).toBe(404);
    expect(unknown.html).toContain("This item was not found.");
  });

  it("falls back to the open tab for an unknown handoff status", async () => {
    const page = await render("milo", "/console/handoffs?status=everything");
    expect(page.status).toBe(200);
    expect(page.html).toContain("Open handoffs");
  });
});

describe("a failed read", () => {
  it("is an error, never an empty list", async () => {
    const profile = profileOf(HARBOR, "milo");
    const fake = createFakeClient({
      tables: buildTables(),
      scope: { firmId: HARBOR.id, userId: profile.userId, role: "supervisor" },
      now: NOW,
      failingTable: "handoffs",
    });
    const page = await getPage(consoleTestApp({ ...fake, profile }), "/console/handoffs");
    expect(page.status).toBe(500);
    expect(page.html).not.toContain("No handoffs are waiting");
  });
});

describe("the stylesheet", () => {
  it("is served as CSS with no session", async () => {
    const response = await consoleTestApp(null).request("/console/console.css");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/css");
    expect(await response.text()).toContain(":focus-visible");
  });
});
