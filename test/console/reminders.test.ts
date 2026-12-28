// The Reminders page through the console router with a fake client: what
// each role sees and may do, the reasons in words, consent and opt-out
// through the audited functions, and nothing from another firm.
import { describe, expect, it } from "vitest";

import { hasPermission, type MemberRole } from "../../src/domain/roles";
import { REMINDER_MESSAGES, REMINDER_REASON } from "../../src/console/reminders";
import type { FakeTables } from "./fake-client";
import { buildTables, fakeFor, HARBOR, HARBOR_IDS, HERON, NOW, uuid } from "./fixtures";
import { consoleTestApp, escapeHtml, getPage, postPage, visibleText } from "./harness";
import { lintHtml } from "./accessibility";

const HOUR = 3_600_000;
const later = (hours: number) => new Date(NOW.getTime() + hours * HOUR).toISOString();

const IDS = {
  waiting: uuid(0x501),
  quiet: uuid(0x502),
  reached: uuid(0x503),
  skipped: uuid(0x504),
  heron: uuid(0x505),
  attempt: uuid(0x511),
};

const tablesWithReminders = (): FakeTables => {
  const tables = buildTables();
  const holders = tables.policyholders ?? [];
  const heronHolder = holders.find((holder) => holder["firm_id"] === HERON.id)!;
  const reminder = (id: string, firmId: string, holderId: unknown, status: string, reason: string | null, attempts = 0) => ({
    id,
    firm_id: firmId,
    appointment_id: HARBOR_IDS.appointments.tomorrowEvening,
    policyholder_id: holderId,
    channel: "voice",
    appointment_starts_at: later(30),
    due_at: later(1),
    status,
    attempts,
    reason,
    updated_at: later(-1),
  });
  tables.reminders = [
    reminder(IDS.waiting, HARBOR.id, HARBOR_IDS.holders.p3, "pending", null),
    reminder(IDS.quiet, HARBOR.id, HARBOR_IDS.holders.p4, "pending", "quiet_hours"),
    reminder(IDS.reached, HARBOR.id, HARBOR_IDS.holders.p5, "completed", null, 1),
    reminder(IDS.skipped, HARBOR.id, HARBOR_IDS.holders.p8, "skipped", "no_consent"),
    reminder(IDS.heron, HERON.id, heronHolder["id"], "pending", null),
  ];
  tables.reminder_attempts = [
    {
      id: IDS.attempt,
      firm_id: HARBOR.id,
      reminder_id: IDS.reached,
      attempt: 1,
      channel: "voice",
      outcome: "answered",
      detail: null,
      started_at: later(-2),
      finished_at: later(-2),
    },
  ];
  tables.contact_consents = [
    { firm_id: HARBOR.id, policyholder_id: HARBOR_IDS.holders.p3, channel: "voice", status: "consented", source: "phone_call", recorded_at: later(-48) },
    { firm_id: HARBOR.id, policyholder_id: HARBOR_IDS.holders.p4, channel: "voice", status: "opted_out", source: "stop_request", recorded_at: later(-3) },
    { firm_id: HERON.id, policyholder_id: heronHolder["id"], channel: "voice", status: "consented", source: "claim_intake", recorded_at: later(-48) },
  ];
  return tables;
};

const nameOf = (tables: FakeTables, id: string): string => String((tables.policyholders ?? []).find((holder) => holder["id"] === id)!["full_name"]);

const STAFF: { key: string; role: MemberRole }[] = [
  { key: "odessa", role: "admin" },
  { key: "milo", role: "supervisor" },
  { key: "corin", role: "adjuster" },
  { key: "wren", role: "viewer" },
];

describe.each(STAFF)("the Reminders page for $key ($role)", ({ key, role }) => {
  it("lists waiting reminders with their reasons, and offers controls only to roles that hold them", async () => {
    const tables = tablesWithReminders();
    const page = await getPage(consoleTestApp(fakeFor(HARBOR, key, tables)), "/console/reminders");
    expect(page.status).toBe(200);
    const text = visibleText(page.html);
    expect(text).toContain(nameOf(tables, HARBOR_IDS.holders.p3));
    expect(text).toContain(REMINDER_REASON["quiet_hours"]!);
    expect(text).toContain("Waiting (2)");
    expect(page.html.includes(`/console/reminders/${IDS.waiting}/cancel`)).toBe(hasPermission(role, "reminders.manage"));
    expect(page.html.includes('action="/console/reminders/consent"')).toBe(hasPermission(role, "reminders.manage"));
    expect(page.html.includes('action="/console/reminders/opt-out"')).toBe(hasPermission(role, "reminders.manage"));
    expect(text).toContain("no text reaches a real phone");
  });
});

describe("the Reminders page", () => {
  it("shows each policyholder's consent with how it was given, and an opt-out", async () => {
    const tables = tablesWithReminders();
    const text = visibleText((await getPage(consoleTestApp(fakeFor(HARBOR, "milo", tables)), "/console/reminders")).html);
    expect(text).toContain("Consented");
    expect(text).toContain("Given on a phone call");
    expect(text).toContain("Opted out");
    expect(text).toContain("by saying stop to the assistant");
  });

  it("shows done and skipped reminders on their tabs, with attempts and reasons", async () => {
    const tables = tablesWithReminders();
    const app = consoleTestApp(fakeFor(HARBOR, "milo", tables));
    const done = visibleText((await getPage(app, "/console/reminders?tab=done")).html);
    expect(done).toContain("Attempt 1: Answered by the policyholder");
    const skipped = visibleText((await getPage(app, "/console/reminders?tab=skipped")).html);
    expect(skipped).toContain(REMINDER_REASON["no_consent"]!);
  });

  it("holds nothing from another firm", async () => {
    const tables = tablesWithReminders();
    const heronHolder = (tables.policyholders ?? []).find((holder) => holder["firm_id"] === HERON.id)!;
    const page = await getPage(consoleTestApp(fakeFor(HARBOR, "milo", tables)), "/console/reminders");
    expect(page.html).not.toContain(IDS.heron);
    expect(page.html).not.toContain(escapeHtml(String(heronHolder["full_name"])));
  });

  it("records a consent and an opt-out through the audited functions and confirms each", async () => {
    const tables = tablesWithReminders();
    const fake = fakeFor(HARBOR, "corin", tables);
    const app = consoleTestApp(fake);
    const consent = await postPage(app, "/console/reminders/consent", { policyholder_id: HARBOR_IDS.holders.p8, channel: "voice", source: "claim_intake" });
    expect(consent.status).toBe(303);
    expect(consent.location).toBe("/console/reminders?saved=consent");
    const optOut = await postPage(app, "/console/reminders/opt-out", { policyholder_id: HARBOR_IDS.holders.p3, channel: "voice" });
    expect(optOut.location).toBe("/console/reminders?saved=opt_out");
    expect(fake.calls.map((call) => call.name)).toEqual(["contact_consent_record", "contact_opt_out_record"]);
    expect(tables.reminders!.find((row) => row["id"] === IDS.waiting)!["status"]).toBe("skipped");
    const confirmed = visibleText((await getPage(app, "/console/reminders?saved=opt_out")).html);
    expect(confirmed).toContain("Opt-out recorded.");
  });

  it("sends a viewer's posted consent to the database, which refuses it", async () => {
    const fake = fakeFor(HARBOR, "wren", tablesWithReminders());
    const page = await postPage(consoleTestApp(fake), "/console/reminders/consent", { policyholder_id: HARBOR_IDS.holders.p8, channel: "voice", source: "claim_intake" });
    expect(page.status).toBe(403);
    expect(visibleText(page.html)).toContain(REMINDER_MESSAGES.forbidden);
    expect(fake.calls.map((call) => call.name)).toEqual(["contact_consent_record"]);
  });

  it("refuses a malformed form without calling the database", async () => {
    const fake = fakeFor(HARBOR, "milo", tablesWithReminders());
    const page = await postPage(consoleTestApp(fake), "/console/reminders/consent", { policyholder_id: "not-an-id", channel: "fax", source: "claim_intake" });
    expect(page.status).toBe(400);
    expect(fake.calls).toEqual([]);
  });

  it("cancels a waiting reminder once, and reads another firm's as missing", async () => {
    const tables = tablesWithReminders();
    const app = consoleTestApp(fakeFor(HARBOR, "milo", tables));
    expect((await postPage(app, `/console/reminders/${IDS.waiting}/cancel`)).location).toBe("/console/reminders?saved=reminder_cancelled");
    const again = await postPage(app, `/console/reminders/${IDS.waiting}/cancel`);
    expect(again.status).toBe(409);
    expect(visibleText(again.html)).toContain(REMINDER_MESSAGES.notPending);
    expect((await postPage(app, `/console/reminders/${IDS.heron}/cancel`)).status).toBe(404);
    expect(tables.reminders!.find((row) => row["id"] === IDS.heron)!["status"]).toBe("pending");
  });

  it("passes the markup checks the other pages pass", async () => {
    const page = await getPage(consoleTestApp(fakeFor(HARBOR, "milo", tablesWithReminders())), "/console/reminders");
    expect(lintHtml(page.html)).toEqual([]);
  });
});
