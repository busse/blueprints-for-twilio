// The console against a freshly seeded local Supabase stack, through the
// real app router, the real sign-in route, and the real session
// middleware. Every seeded person signs in through /login and lands on the
// console. Each page is checked for the reader's firm only and for the
// controls and refusals the role should get. Then, in Harbor Ridge, the
// suite decides proposals, changes a setting, and claims and closes a
// handoff through the console's own routes and checks the database.
//
// Its writes touch only rows no later suite counts: the proposal it
// approves is on an inspection with no receipts, so the seeded cost
// figures don't move, and the setting it changes is restored. The reset
// suite restores the baseline at the end of the run.
//
// It skips itself unless the stack's URL and keys are set, which
// scripts/stack-env.sh does. When they're set, it refuses to run unless
// the database carries the test database marker (scripts/test-database.ts).
// scripts/run-stack-tests.sh runs it after the routes suite.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

import { formatPhone } from "../../src/console/format";
import { canReadMisses } from "../../src/console/misses/view-models";
import { HANDOFF_MESSAGES, POLICY_MESSAGES, PROPOSAL_MESSAGES } from "../../src/console/writes";
import { canReadCostReport, canUseWebApp, hasPermission } from "../../src/domain/roles";
import type { Env } from "../../src/env";
import { app } from "../../src/index";
import { buildScenario, resolveSlot, type FirmPlan, type SeedUser } from "../../src/seed/scenario";
import { requireTestDatabase } from "../../scripts/test-database";

const SUPABASE_URL = process.env["SUPABASE_URL"] ?? "";
const SUPABASE_ANON_KEY = process.env["SUPABASE_ANON_KEY"] ?? "";
const SERVICE_ROLE_KEY = process.env["SUPABASE_SERVICE_ROLE_KEY"] ?? "";
const stackAvailable = SUPABASE_URL !== "" && SUPABASE_ANON_KEY !== "" && SERVICE_ROLE_KEY !== "";
if (stackAvailable) await requireTestDatabase(SUPABASE_URL, SERVICE_ROLE_KEY);

/** The app's bindings carry no service-role key. Only this suite's own checks use it. */
const env: Env = { SUPABASE_URL, SUPABASE_ANON_KEY, APP_BUILD_ID: "console-stack-test" };

const clientOptions = { auth: { persistSession: false, autoRefreshToken: false } };

const plan = buildScenario();
const [harborRidge] = plan.firms as [FirmPlan, ...FirmPlan[]];

const escapeHtml = (text: string): string =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

const webUsers = (firm: FirmPlan): SeedUser[] => firm.users.filter((user) => user.active && canUseWebApp(user.role));

const userOf = (firm: FirmPlan, key: string): SeedUser => firm.users.find((user) => user.key === key)!;

const markersOf = (firm: FirmPlan): string[] => [
  firm.name,
  ...firm.users.map((user) => user.displayName),
  ...firm.policyholders.map((holder) => holder.fullName),
  ...firm.policyholders.flatMap((holder) => [holder.phone, formatPhone(holder.phone)]),
  ...firm.claims.map((claim) => claim.claimNumber),
  ...firm.agentRecords.unmatchedHandoffs.flatMap((handoff) => [handoff.phone, formatPhone(handoff.phone)]),
  ...firm.agentRecords.intelligenceEvents.flatMap((event) => (event.summary ? [event.summary] : [])),
];

const PAGES = [
  "/console",
  "/console/approvals",
  "/console/approvals?view=history",
  "/console/handoffs",
  "/console/handoffs?status=claimed",
  "/console/handoffs?status=closed",
  "/console/conversations",
  "/console/policies",
  "/console/ledger",
  "/console/conversations/misses",
] as const;

/** The status a role gets for a page: the ledger and the misses are the pages some roles may not open. */
const expectedStatus = (path: string, user: SeedUser): number =>
  (path === "/console/ledger" && !canReadCostReport(user.role)) || (path === "/console/conversations/misses" && !canReadMisses(user.role)) ? 403 : 200;

const request = (path: string, init: RequestInit = {}) => Promise.resolve(app.request(path, init, env));

const post = (path: string, fields: Record<string, string | string[]>, cookie?: string) => {
  const body = new URLSearchParams();
  for (const [name, value] of Object.entries(fields)) {
    for (const item of Array.isArray(value) ? value : [value]) body.append(name, item);
  }
  return request(path, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", ...(cookie ? { cookie } : {}) },
    body: body.toString(),
  });
};

const sessions = new Map<string, string>();
const sessionKey = (firm: FirmPlan, user: SeedUser) => `${firm.slug}/${user.key}`;
const cookieOf = (firm: FirmPlan, key: string) => sessions.get(sessionKey(firm, userOf(firm, key)))!;

/** Pending proposals that can still be decided, by firm, with who filed each. */
const decidable = new Map<string, { id: string; createdBy: string | null }[]>();
const userIds = new Map<string, string>();
const landings: { email: string; status: number; location: string | null }[] = [];

let service: SupabaseClient;

describe.skipIf(!stackAvailable)("the console on the local stack", () => {
  beforeAll(async () => {
    service = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, clientOptions);
    for (const firm of plan.firms) {
      const { data: firmRow } = await service.from("firms").select("id").eq("slug", firm.slug).single();
      expect(firmRow, `${firm.slug} is not seeded. Run npm run test:stack.`).not.toBeNull();
      const firmId = (firmRow as { id: string }).id;
      // This suite checks the session-only decision path, which only the
      // service operator can turn on. test/stack/approvals.test.ts checks
      // passkey sign-off. The row is removed again after the suite.
      const allowed = await service.from("approval_settings").upsert({ firm_id: firmId, session_signoff_allowed: true });
      expect(allowed.error).toBeNull();
      for (const user of webUsers(firm)) {
        const response = await post("/login", { email: user.email, password: user.password });
        landings.push({ email: user.email, status: response.status, location: response.headers.get("location") });
        const cookie = response.headers
          .getSetCookie()
          .map((value) => value.split(";")[0])
          .join("; ");
        sessions.set(sessionKey(firm, user), cookie);
      }
      const proposals = await service
        .from("proposals")
        .select("id, created_by")
        .eq("firm_id", firmId)
        .eq("status", "pending")
        .gt("expires_at", new Date().toISOString());
      expect(proposals.error).toBeNull();
      decidable.set(
        firm.slug,
        (proposals.data ?? []).map((row) => ({ id: String(row.id), createdBy: (row.created_by as string | null) ?? null })),
      );
      const roster = await service.from("memberships").select("user_id, display_name").eq("firm_id", firmId);
      for (const row of roster.data ?? []) userIds.set(`${firm.slug}/${String(row.display_name)}`, String(row.user_id));
    }
  }, 120_000);

  afterAll(async () => {
    const restored = await service.from("approval_settings").delete().not("firm_id", "is", null);
    expect(restored.error).toBeNull();
  });

  it("signs every person in through /login and lands them on the console", () => {
    expect(landings.length).toBe(plan.firms.reduce((total, firm) => total + webUsers(firm).length, 0));
    for (const landing of landings) {
      expect(landing, landing.email).toEqual({ email: landing.email, status: 303, location: "/console" });
    }
  });

  it("honors a safe next path, and sends the front page to the console", async () => {
    const supervisor = userOf(harborRidge, "milo");
    const response = await post("/login", { email: supervisor.email, password: supervisor.password, next: "/console/approvals" });
    expect(response.headers.get("location")).toBe("/console/approvals");
    const offSite = await post("/login", { email: supervisor.email, password: supervisor.password, next: "//elsewhere.example/" });
    expect(offSite.headers.get("location")).toBe("/console");
    const front = await request("/", { headers: { cookie: cookieOf(harborRidge, "milo") } });
    expect([front.status, front.headers.get("location")]).toEqual([302, "/console"]);
    const signedIn = await request("/login", { headers: { cookie: cookieOf(harborRidge, "milo") } });
    expect(signedIn.headers.get("location")).toBe("/console");
  });

  for (const firm of plan.firms) {
    for (const user of webUsers(firm)) {
      it(`${firm.slug}/${user.key} (${user.role}) gets each page or its refusal, and only the firm's own rows`, async () => {
        const cookie = sessions.get(sessionKey(firm, user))!;
        const paths = [...PAGES, ...(decidable.get(firm.slug) ?? []).map((proposal) => `/console/approvals/${proposal.id}`)];
        for (const path of paths) {
          const response = await request(path, { headers: { cookie } });
          expect(response.status, path).toBe(expectedStatus(path, user));
          const html = await response.text();
          expect(html, path).toContain(escapeHtml(firm.name));
          if (response.status === 403) {
            expect(html, path).toContain(path === "/console/conversations/misses" ? "Your role does not allow reading misses." : "Your role does not allow reading the ledger.");
          }
          for (const other of plan.firms.filter((candidate) => candidate.slug !== firm.slug)) {
            for (const marker of markersOf(other)) {
              expect(html, `${path} leaks ${marker}`).not.toContain(escapeHtml(marker));
            }
          }
        }
      });

      it(`${firm.slug}/${user.key} (${user.role}) sees the controls the role may use`, async () => {
        const cookie = sessions.get(sessionKey(firm, user))!;
        const userId = userIds.get(`${firm.slug}/${user.displayName}`);
        for (const proposal of decidable.get(firm.slug) ?? []) {
          const html = await (await request(`/console/approvals/${proposal.id}`, { headers: { cookie } })).text();
          const expected = hasPermission(user.role, "proposals.decide") && proposal.createdBy !== userId;
          expect(html.includes(`/console/approvals/${proposal.id}/approve"`), proposal.id).toBe(expected);
        }
        const handoffs = await (await request("/console/handoffs", { headers: { cookie } })).text();
        expect(handoffs.includes('/claim"')).toBe(hasPermission(user.role, "handoffs.manage"));
        const policies = await (await request("/console/policies", { headers: { cookie } })).text();
        expect(policies.includes('action="/console/policies"')).toBe(hasPermission(user.role, "policies.update"));
        expect(policies.match(/Fixed for every firm/g)).toHaveLength(4);
      });
    }

    it(`${firm.slug}: hidden actions posted anyway are refused by the database`, async () => {
      const viewer = webUsers(firm).find((user) => user.role === "viewer");
      const proposal = (decidable.get(firm.slug) ?? [])[0];
      if (viewer && proposal) {
        const response = await post(`/console/approvals/${proposal.id}/approve`, {}, sessions.get(sessionKey(firm, viewer)));
        expect(response.status).toBe(403);
        expect(await response.text()).toContain(escapeHtml(PROPOSAL_MESSAGES.forbidden));
        const { data } = await service.from("proposals").select("status").eq("id", proposal.id).single();
        expect(data!.status).toBe("pending");
      }
    });
  }

  it("refuses the agent account at sign-in, so it never reaches the console", async () => {
    const agent = harborRidge.users.find((user) => !canUseWebApp(user.role))!;
    const response = await post("/login", { email: agent.email, password: agent.password });
    expect(response.status).toBe(401);
  });

  describe("decisions, settings, and handoffs in Harbor Ridge", () => {
    const firmId = async () => ((await service.from("firms").select("id").eq("slug", harborRidge.slug).single()).data as { id: string }).id;
    const membershipId = async (key: string) =>
      (
        (await service
          .from("memberships")
          .select("id")
          .eq("firm_id", await firmId())
          .eq("display_name", userOf(harborRidge, key).displayName)
          .single()).data as { id: string }
      ).id;

    it("refuses the person who filed a proposal, and an admin can decline it", async () => {
      const supervisor = userOf(harborRidge, "milo");
      const client = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, clientOptions);
      await client.auth.signInWithPassword({ email: supervisor.email, password: supervisor.password });
      const withReceipts = new Set(
        ((await service.from("receipts").select("appointment_id").eq("firm_id", await firmId())).data ?? []).map((row) => row.appointment_id),
      );
      const withPending = new Set(
        ((await service.from("proposals").select("appointment_id").eq("firm_id", await firmId()).eq("status", "pending")).data ?? []).map(
          (row) => row.appointment_id,
        ),
      );
      const { data: candidates } = await service
        .from("appointments")
        .select("id, starts_at, ends_at, adjuster_id")
        .eq("firm_id", await firmId())
        .eq("kind", "inspection")
        .in("status", ["scheduled", "confirmed"])
        .gt("starts_at", new Date().toISOString())
        .order("starts_at");
      const target = (candidates ?? []).find((row) => !withReceipts.has(row.id) && !withPending.has(row.id))!;
      expect(target, "an upcoming inspection with no receipts and no pending proposal").toBeDefined();
      const saturday = resolveSlot({ day: "saturday", at: "10:00", minutes: 60 }, new Date(), harborRidge.timeZone);
      const filed = await client.rpc("proposal_create", {
        p_appointment_id: target.id,
        p_change: "move",
        p_recommendation: "decline",
        p_starts_at: saturday.startsAt,
        p_ends_at: saturday.endsAt,
        p_evidence: { request: "Synthetic request from the console stack suite." },
      });
      expect(filed.error, filed.error?.message).toBeNull();
      const proposalId = String(filed.data);

      const page = await (await request(`/console/approvals/${proposalId}`, { headers: { cookie: cookieOf(harborRidge, "milo") } })).text();
      expect(page).not.toContain(`/console/approvals/${proposalId}/approve"`);
      const own = await post(`/console/approvals/${proposalId}/approve`, {}, cookieOf(harborRidge, "milo"));
      expect(own.status).toBe(403);
      expect(await own.text()).toContain(escapeHtml(PROPOSAL_MESSAGES.ownProposal));
      expect((await service.from("proposals").select("status").eq("id", proposalId).single()).data!.status).toBe("pending");

      const declined = await post(`/console/approvals/${proposalId}/decline`, {}, cookieOf(harborRidge, "odessa"));
      expect(declined.status).toBe(303);
      expect(declined.headers.get("location")).toBe("/console/approvals?saved=decline");
      expect((await service.from("proposals").select("status").eq("id", proposalId).single()).data!.status).toBe("declined");
      const unchanged = (await service.from("appointments").select("starts_at").eq("id", target.id).single()).data!;
      expect(Date.parse(unchanged.starts_at)).toBe(Date.parse(target.starts_at));
    });

    it("a supervisor approves a seeded proposal they did not file, and the appointment changes", async () => {
      const { data: proposal } = await service
        .from("proposals")
        .select("id, appointment_id, requested_starts_at, requested_adjuster_id, created_by")
        .eq("firm_id", await firmId())
        .eq("status", "pending")
        .eq("created_by", userIds.get(`${harborRidge.slug}/${userOf(harborRidge, "talia").displayName}`)!)
        .single();
      expect(proposal, "the seeded proposal Talia filed").not.toBeNull();
      const before = (await service.from("appointments").select("adjuster_id").eq("id", proposal!.appointment_id).single()).data!;
      expect(before.adjuster_id).not.toBe(proposal!.requested_adjuster_id);

      const approved = await post(`/console/approvals/${proposal!.id}/approve`, {}, cookieOf(harborRidge, "milo"));
      expect(approved.status).toBe(303);
      expect(approved.headers.get("location")).toBe("/console/approvals?saved=approve");

      expect((await service.from("proposals").select("status").eq("id", proposal!.id).single()).data!.status).toBe("approved");
      const after = (await service.from("appointments").select("adjuster_id, starts_at").eq("id", proposal!.appointment_id).single()).data!;
      expect(after.adjuster_id).toBe(proposal!.requested_adjuster_id);
      expect(after.adjuster_id).toBe(await membershipId("emrys"));
      expect(Date.parse(after.starts_at)).toBe(Date.parse(proposal!.requested_starts_at));

      const again = await post(`/console/approvals/${proposal!.id}/approve`, {}, cookieOf(harborRidge, "milo"));
      expect(again.status).toBe(409);
      expect(await again.text()).toContain(escapeHtml(PROPOSAL_MESSAGES.closed));
    });

    it("an admin changes a setting, cannot remove a person-only topic, and a supervisor cannot change either", async () => {
      const readPolicy = async () =>
        (await service.from("firm_policies").select("weekends_allowed, person_only_topics, proposal_expiry_minutes").eq("firm_id", await firmId()).single()).data!;
      const original = await readPolicy();
      const form = (overrides: Record<string, string | string[]> = {}) => ({
        inspection_deadline_days: String(harborRidge.policy.inspectionDeadlineDays),
        business_hours_start: harborRidge.policy.businessHoursStart,
        business_hours_end: harborRidge.policy.businessHoursEnd,
        weekends: harborRidge.policy.weekendsAllowed ? "assistant" : "approval",
        adjuster_change: harborRidge.policy.adjusterChangeAllowed ? "assistant" : "approval",
        quiet_hours_start: harborRidge.policy.quietHoursStart,
        quiet_hours_end: harborRidge.policy.quietHoursEnd,
        proposal_expiry_minutes: String(harborRidge.policy.proposalExpiryMinutes),
        expiry_outcome: "decline",
        person_only_topic: ["coverage", "claim_value", "liability", "payment"],
        ...overrides,
      });

      const changed = await post("/console/policies", form({ proposal_expiry_minutes: "45" }), cookieOf(harborRidge, "odessa"));
      expect(changed.status).toBe(303);
      expect((await readPolicy()).proposal_expiry_minutes).toBe(45);

      const dropped = await post(
        "/console/policies",
        form({ person_only_topic: ["claim_value", "liability", "payment"] }),
        cookieOf(harborRidge, "odessa"),
      );
      expect(dropped.status).toBe(400);
      expect(await dropped.text()).toContain(escapeHtml(POLICY_MESSAGES.lockedTopics));
      expect((await readPolicy()).person_only_topics).toEqual(original.person_only_topics);

      const supervisor = await post("/console/policies", form({ proposal_expiry_minutes: "60" }), cookieOf(harborRidge, "milo"));
      expect(supervisor.status).toBe(403);
      expect(await supervisor.text()).toContain(escapeHtml(POLICY_MESSAGES.forbidden));

      const restored = await post("/console/policies", form(), cookieOf(harborRidge, "odessa"));
      expect(restored.status).toBe(303);
      expect(await readPolicy()).toEqual(original);
    });

    it("an adjuster claims and closes a handoff, and a second claim is refused", async () => {
      const { data: open } = await service
        .from("handoffs")
        .select("id")
        .eq("firm_id", await firmId())
        .eq("status", "open")
        .order("created_at")
        .limit(1)
        .single();
      expect(open, "an open seeded handoff").not.toBeNull();
      const cookie = cookieOf(harborRidge, "corin");
      const viewer = await post(`/console/handoffs/${open!.id}/claim`, {}, cookieOf(harborRidge, "wren"));
      expect(viewer.status).toBe(403);
      expect(await viewer.text()).toContain(escapeHtml(HANDOFF_MESSAGES.forbidden));

      const claimed = await post(`/console/handoffs/${open!.id}/claim`, {}, cookie);
      expect(claimed.status).toBe(303);
      const corinId = userIds.get(`${harborRidge.slug}/${userOf(harborRidge, "corin").displayName}`);
      expect((await service.from("handoffs").select("status, claimed_by").eq("id", open!.id).single()).data).toEqual({
        status: "claimed",
        claimed_by: corinId,
      });
      const again = await post(`/console/handoffs/${open!.id}/claim`, {}, cookie);
      expect(again.status).toBe(409);
      expect(await again.text()).toContain(escapeHtml(HANDOFF_MESSAGES.alreadyTaken));

      const closed = await post(`/console/handoffs/${open!.id}/close`, {}, cookie);
      expect(closed.status).toBe(303);
      expect((await service.from("handoffs").select("status, closed_by").eq("id", open!.id).single()).data).toEqual({
        status: "closed",
        closed_by: corinId,
      });
      const page = await (await request("/console/handoffs?status=closed", { headers: { cookie } })).text();
      expect(page).toContain(`handoff-${open!.id}`);
    });
  });
});
