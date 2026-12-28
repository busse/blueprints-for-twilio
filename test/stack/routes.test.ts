// The routes suite. It checks firm isolation one layer above the database,
// in the bytes of rendered pages: every seeded user signs in through the
// app's own login route, and a page served to one firm never contains
// another firm's name, people, claim numbers, policyholders, or row ids. A
// handler that widened a query would fail here even with correct
// row-level security. It reads only.
import { beforeAll, describe, expect, it } from "vitest";

import { canReadIntelligence, canUseWebApp, hasPermission } from "../../src/domain/roles";
import type { FirmPlan } from "../../src/seed/scenario";
import {
  escapeHtml,
  firmIdOf,
  get,
  idsOf,
  plan,
  postForm,
  service,
  signInClient,
  signInThroughApp,
} from "./harness";

const sessions = new Map<string, string>(); // `${slug}/${key}` -> cookie header
const appointmentIds = new Map<string, string[]>();
const proposalIds = new Map<string, string[]>();

/** Every account a person signs in with. The agent account has no web session. */
const webUsers = (firm: FirmPlan) =>
  firm.users.filter((candidate) => candidate.active && canUseWebApp(candidate.role));

const listOf = (map: Map<string, string[]>, slug: string): string[] => map.get(slug) ?? [];

/** Text that belongs to one firm and must never appear on another firm's page. */
const firmMarkers = (firm: FirmPlan): string[] => [
  escapeHtml(firm.name),
  ...firm.users.map((user) => escapeHtml(user.displayName)),
  ...firm.policyholders.map((holder) => escapeHtml(holder.fullName)),
  ...firm.claims.map((claim) => claim.claimNumber),
  ...listOf(appointmentIds, firm.slug),
  ...listOf(proposalIds, firm.slug),
  ...firm.agentRecords.unmatchedHandoffs.map((handoff) => handoff.phone),
  ...firm.agentRecords.intelligenceEvents.flatMap((event) => (event.summary ? [escapeHtml(event.summary)] : [])),
];

beforeAll(async () => {
  for (const firm of plan.firms) {
    const firmId = await firmIdOf(firm);
    appointmentIds.set(firm.slug, await idsOf("appointments", firmId));
    proposalIds.set(firm.slug, await idsOf("proposals", firmId));
    for (const user of webUsers(firm)) {
      sessions.set(`${firm.slug}/${user.key}`, await signInThroughApp(user));
    }
  }
}, 120_000);

const PAGES = ["/", "/console", "/console/approvals", "/console/handoffs", "/console/conversations", "/console/ledger", "/console/ledger/method"] as const;

const historyPath = "/console/approvals?view=history";

describe("every page shows exactly the reader's firm", () => {
  for (const firm of plan.firms) {
    for (const user of webUsers(firm)) {
      it(`${firm.slug}/${user.key} (${user.role})`, async () => {
        const cookie = sessions.get(`${firm.slug}/${user.key}`);
        const read = async (path: string) => (await get(path, cookie)).text();
        const today = await read("/console");
        const waiting = await read("/console/approvals");
        const history = await read(historyPath);

        expect(today).toContain(escapeHtml(firm.name));
        expect(today).toContain(escapeHtml(user.displayName));
        expect(listOf(appointmentIds, firm.slug)).toHaveLength(firm.expected.appointments);
        // Each proposal is on one of the two tabs, and each inspection it names is the firm's own.
        for (const id of listOf(proposalIds, firm.slug)) expect(waiting + history).toContain(`proposal-${id}`);
        expect(listOf(proposalIds, firm.slug)).toHaveLength(firm.expected.proposals);

        for (const other of plan.firms.filter((candidate) => candidate.slug !== firm.slug)) {
          for (const marker of firmMarkers(other)) {
            for (const [name, html] of Object.entries({ today, waiting, history })) expect(html, `${name} leaks ${marker}`).not.toContain(marker);
          }
        }
      });
    }
  }
});

// test/console/stack.test.ts checks which roles are offered a decision.
describe("Today's controls follow the role", () => {
  for (const firm of plan.firms) {
    for (const user of webUsers(firm)) {
      it(`${firm.slug}/${user.key} sees the controls a ${user.role} may use`, async () => {
        const cookie = sessions.get(`${firm.slug}/${user.key}`);
        const today = await (await get("/console", cookie)).text();
        if (!hasPermission(user.role, "appointments.confirm")) expect(today).not.toContain('/confirm"');
        if (!hasPermission(user.role, "appointments.complete")) expect(today).not.toContain('/complete"');
      });
    }
  }
});

describe("the handoffs page", () => {
  for (const firm of plan.firms) {
    for (const user of webUsers(firm)) {
      it(`${firm.slug}/${user.key} sees the firm's handoffs by status, with controls for the role`, async () => {
        const cookie = sessions.get(`${firm.slug}/${user.key}`);
        const pages = new Map<string, string>();
        for (const status of ["open", "claimed", "closed"]) pages.set(status, await (await get(`/console/handoffs?status=${status}`, cookie)).text());
        const firmId = await firmIdOf(firm);
        const { data, error } = await service.from("handoffs").select("id, status").eq("firm_id", firmId);
        expect(error).toBeNull();
        const rows = (data ?? []) as { id: string; status: string }[];
        expect(rows).toHaveLength(firm.expected.handoffs);
        for (const row of rows) {
          for (const [status, html] of pages) expect(html.includes(`handoff-${row.id}`), `${row.status} on ${status}`).toBe(row.status === status);
        }
        const all = [...pages.values()].join("");
        const canManage = hasPermission(user.role, "handoffs.manage");
        expect(all.includes('/claim"')).toBe(canManage && firm.expected.handoffsByStatus.open > 0);
        expect(all.includes('/close"')).toBe(canManage);
        for (const other of plan.firms.filter((candidate) => candidate.slug !== firm.slug)) {
          for (const marker of firmMarkers(other)) expect(all, `handoffs page leaks ${marker}`).not.toContain(marker);
          const otherRows = (await service.from("handoffs").select("id").eq("firm_id", await firmIdOf(other))).data ?? [];
          for (const row of otherRows) expect(all).not.toContain(row.id as string);
        }
      });
    }
  }

  it("a viewer's claim is refused with 403 and changes nothing", async () => {
    const [firm] = plan.firms;
    const viewer = firm!.users.find((user) => user.active && user.role === "viewer")!;
    const firmId = await firmIdOf(firm!);
    const open = (await service.from("handoffs").select("id").eq("firm_id", firmId).eq("status", "open").limit(1).single()).data as { id: string };
    const response = await postForm(`/console/handoffs/${open.id}/claim`, {}, sessions.get(`${firm!.slug}/${viewer.key}`));
    expect(response.status).toBe(403);
    expect((await service.from("handoffs").select("status").eq("id", open.id).single()).data).toEqual({ status: "open" });
  });
});

describe("Conversation Intelligence results on the Conversations page", () => {
  for (const firm of plan.firms) {
    for (const user of webUsers(firm)) {
      it(`${firm.slug}/${user.key} (${user.role}) reads the firm's results only if the role may`, async () => {
        const response = await get("/console/conversations", sessions.get(`${firm.slug}/${user.key}`));
        const html = await response.text();
        expect(response.status).toBe(200);
        const firmId = await firmIdOf(firm);
        const ids = ((await service.from("intelligence_events").select("id").eq("firm_id", firmId)).data ?? []).map((row) => row.id as string);
        expect(ids).toHaveLength(firm.expected.intelligenceEvents);
        const mayRead = canReadIntelligence(user.role);
        for (const id of ids) expect(html.includes(`intelligence-${id}`), id).toBe(mayRead);
        for (const event of firm.agentRecords.intelligenceEvents) {
          if (event.summary) expect(html.includes(escapeHtml(event.summary))).toBe(mayRead);
        }
        for (const other of plan.firms.filter((candidate) => candidate.slug !== firm.slug)) {
          for (const marker of firmMarkers(other)) expect(html, `conversations page leaks ${marker}`).not.toContain(marker);
        }
      });
    }
  }
});

describe("pages and posts that do not exist", () => {
  it("answers an unknown action or decision with 404", async () => {
    const [firm] = plan.firms;
    const supervisor = firm!.users.find((user) => user.active && user.role === "supervisor")!;
    const cookie = sessions.get(`${firm!.slug}/${supervisor.key}`);
    const [appointmentId] = listOf(appointmentIds, firm!.slug);
    const [proposalId] = listOf(proposalIds, firm!.slug);
    expect((await postForm(`/console/appointments/${appointmentId}/reopen`, {}, cookie)).status).toBe(404);
    expect((await postForm(`/console/approvals/${proposalId}/maybe`, {}, cookie)).status).toBe(404);
    expect((await postForm("/console/appointments/not-a-uuid/confirm", {}, cookie)).status).toBe(404);
  });

  it("sends a signed-out reader of any page to sign-in", async () => {
    for (const path of PAGES) {
      const response = await get(path);
      expect(response.status).toBe(302);
      expect(response.headers.get("location")).toContain("/login");
    }
  });
});

describe("sign-in", () => {
  it("refuses a deactivated account with its own message", async () => {
    for (const firm of plan.firms) {
      for (const user of firm.users.filter((candidate) => !candidate.active)) {
        const response = await postForm("/login", { email: user.email, password: user.password });
        expect(response.status).toBe(401);
        expect(await response.text()).toContain("This account is deactivated.");
        expect(response.headers.getSetCookie()).not.toContainEqual(
          expect.stringMatching(/^visitline-access=[^;]+/),
        );
      }
    }
  });

  it("refuses the agent account for the web app and sets no session", async () => {
    for (const firm of plan.firms) {
      for (const user of firm.users.filter((candidate) => !canUseWebApp(candidate.role))) {
        const response = await postForm("/login", { email: user.email, password: user.password });
        expect(response.status).toBe(401);
        expect(await response.text()).toContain("automated scheduling assistant");
        expect(response.headers.getSetCookie()).not.toContainEqual(
          expect.stringMatching(/^visitline-access=[^;]+/),
        );
      }
    }
  });

  it("treats a cookie carrying the agent's own token as signed out", async () => {
    const [firm] = plan.firms;
    const agent = firm!.users.find((user) => !canUseWebApp(user.role))!;
    const { client } = await signInClient(agent);
    const { data } = await client.auth.getSession();
    const response = await get("/", `visitline-access=${data.session!.access_token}`);
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/login");
  });

  it("gives one message for an unknown account and a wrong password", async () => {
    const [firm] = plan.firms;
    const user = firm!.users[0]!;
    const wrongPassword = await postForm("/login", { email: user.email, password: "wrong-password" });
    const unknown = await postForm("/login", {
      email: "nobody@unknown.example",
      password: "wrong-password",
    });
    expect(wrongPassword.status).toBe(401);
    expect(unknown.status).toBe(401);
    const message = "That email and password combination did not work.";
    expect(await wrongPassword.text()).toContain(message);
    expect(await unknown.text()).toContain(message);
  });

  it("sends a signed-in reader away from the sign-in page, to the console", async () => {
    const [cookie] = sessions.values();
    const response = await get("/login", cookie);
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/console");
  });

  it("drops an off-site next parameter", async () => {
    const [firm] = plan.firms;
    const user = firm!.users[0]!;
    const response = await postForm("/login", {
      email: user.email,
      password: user.password,
      next: "//elsewhere.example/",
    });
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/console");
  });

  it("answers an unknown path with 404 for a signed-in reader", async () => {
    const [cookie] = sessions.values();
    const response = await get("/nothing-here", cookie);
    expect(response.status).toBe(404);
  });
});
