// The console's eight pages: which ones each role sees in the menu, the
// blueprint each one names, and that the pages an earlier version had are
// gone. Also the reminder settings on the Policies page.
import { describe, expect, it } from "vitest";

import { app } from "../../src/index";
import { FIRM_NOTE } from "../../src/console/layout";
import type { FakeError, FakeScope } from "./fake-client";
import { buildTables, fakeFor, HARBOR, HARBOR_IDS } from "./fixtures";
import { consoleTestApp, getPage, postPage, visibleText } from "./harness";

const ok = (data: unknown = null) => ({ data, error: null });
const refuse = (code: string, message: string, hint?: string): { data: null; error: FakeError } => ({ data: null, error: { code, message, ...(hint ? { hint } : {}) } });

const functions = {
  firm_reminder_settings_update: (args: Record<string, unknown>, scope: FakeScope) => {
    if (args["p_firm_id"] !== scope.firmId || scope.role !== "admin") return refuse("42501", "requires permission policies.update in this firm");
    if (Number(args["p_min_lead_hours"]) >= Number(args["p_lead_hours"])) {
      return refuse("23514", 'new row for relation "firm_policies" violates check constraint "firm_policies_reminder_leads"');
    }
    return ok();
  },
};

const as = (key: string) => {
  const fake = fakeFor(HARBOR, key, buildTables(), { functions });
  return { fake, app: consoleTestApp(fake) };
};

const ROLE_KEYS = ["odessa", "milo", "corin", "wren"] as const;

/** Each page in menu order: its name, the line under it, and whether that line is a blueprint. */
const PAGES = [
  { label: "Today", shows: "The day at a glance", blueprint: false, href: "/console" },
  { label: "Approvals", shows: "Human approval", blueprint: true, href: "/console/approvals" },
  { label: "Handoffs", shows: "Questions for a person", blueprint: false, href: "/console/handoffs" },
  { label: "Conversations", shows: "Agent Connect", blueprint: true, href: "/console/conversations" },
  { label: "Supervision", shows: "Supervision loop", blueprint: true, href: "/console/supervision" },
  { label: "Reminders", shows: "Outbound reminders", blueprint: true, href: "/console/reminders" },
  { label: "Policies", shows: "The assistant's limits", blueprint: false, href: "/console/policies" },
  { label: "Ledger", shows: "Per-conversation receipts", blueprint: true, href: "/console/ledger" },
] as const;

const menuOf = (html: string): string[] =>
  [...(/<header class="sidebar">[\s\S]*?<nav class="nav"[^>]*>([\s\S]*?)<\/nav>/.exec(html)?.[1] ?? "").matchAll(/<a href="([^"]*)"/g)].map((match) => match[1] ?? "");

describe("the console's eight pages", () => {
  it.each(["odessa", "milo"])("are all in the menu for %s, in order, each with its line", async (key) => {
    const page = await getPage(as(key).app, "/console");
    expect(menuOf(page.html)).toEqual(PAGES.map((item) => item.href));
    for (const item of PAGES) expect(visibleText(page.html), item.label).toContain(`${item.label} ${item.shows}`);
  });

  it.each(["corin", "wren"])("link %s to nothing that would refuse them", async (key) => {
    const guidance = await getPage(as(key).app, "/console/supervision/guidance");
    expect(guidance.html).not.toContain('href="/console/supervision"');
    const approvals = await getPage(as(key).app, "/console/approvals");
    expect(approvals.html).not.toContain('href="/console/approvals/passkeys"');
  });

  it.each(["corin", "wren"])("leave out the Ledger and open guidance in place of Supervision for %s", async (key) => {
    const page = await getPage(as(key).app, "/console");
    expect(menuOf(page.html)).toEqual(
      PAGES.filter((item) => item.label !== "Ledger").map((item) => (item.label === "Supervision" ? "/console/supervision/guidance" : item.href)),
    );
  });

  it("say on the page itself which blueprint it shows, so a phone shows it with the menu closed", async () => {
    for (const item of PAGES) {
      const page = await getPage(as("milo").app, item.href);
      expect(page.status, item.label).toBe(200);
      const line = `This page shows the ${item.shows} blueprint.`;
      expect(visibleText(page.html).includes(line), item.label).toBe(item.blueprint);
    }
  });

  it("say that the firm is one of four", async () => {
    expect(visibleText((await getPage(as("wren").app, "/console")).html)).toContain(FIRM_NOTE);
  });

  it.each([
    "/console/day",
    "/console/storm",
    "/console/contractors",
    `/console/contractor/${"a".repeat(43)}`,
    "/console/admin",
    "/console/misses",
  ])("no longer include %s", async (path) => {
    expect((await getPage(as("odessa").app, path)).status).toBe(404);
  });

  it("show who made the latest change to a visit", async () => {
    const page = await getPage(as("wren").app, "/console");
    expect(page.html).toContain(`appointment-${HARBOR_IDS.appointments.todayConfirmed}`);
  });
});

describe("the pages outside the console", () => {
  const env = { SUPABASE_URL: "http://127.0.0.1:1", SUPABASE_ANON_KEY: "anon", APP_BUILD_ID: "test" };

  it.each(["/", "/proposals", "/handoffs", "/reports/costs", "/intelligence", "/operator"])("%s sends a signed-out visitor to sign in", async (path) => {
    const response = await app.request(path, {}, env);
    expect([response.status, response.headers.get("location")]).toEqual([302, "/login"]);
  });
});

describe("the reminder settings on the Policies page", () => {
  it("shows the settings to every role and the form to admins only", async () => {
    for (const key of ROLE_KEYS) {
      const page = await getPage(as(key).app, "/console/policies");
      expect(visibleText(page.html), key).toContain("Visits per adjuster per day");
      expect(page.html.includes('action="/console/policies/reminders"'), key).toBe(key === "odessa");
    }
  });

  it("saves through the database, which holds every range", async () => {
    const admin = as("odessa");
    const fields = { reminders_enabled: "yes", reminder_channel: ["voice", "sms"], reminder_lead_hours: "24", reminder_min_lead_hours: "2", reminder_max_attempts: "3", reminder_retry_minutes: "60" };
    const saved = await postPage(admin.app, "/console/policies/reminders", fields);
    expect(saved.location).toBe("/console/policies?saved=reminder_settings");
    expect(admin.fake.calls.at(-1)?.args).toMatchObject({ p_channels: ["voice", "sms"], p_lead_hours: 24 });
    const backwards = await postPage(admin.app, "/console/policies/reminders", { ...fields, reminder_min_lead_hours: "30" });
    expect(backwards.status).toBe(400);
    expect(visibleText(backwards.html)).toContain("more hours before the visit than the minimum lead");
    expect((await postPage(as("milo").app, "/console/policies/reminders", fields)).status).toBe(403);
  });
});
