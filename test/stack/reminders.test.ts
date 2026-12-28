// Outbound reminders against the real local database. Run it through
// scripts/run-stack-tests.sh on a freshly seeded stack. It changes Harbor
// Ridge's time zone, reminder settings, consent, and reminders, and puts
// them back at the end. The reset suite after it restores the baseline.
//
// The database decides when a reminder may go out from its own clock. To
// test the contact hours whatever time of day the suite runs, it moves
// Harbor Ridge to a time zone where it's now the middle of the day, or the
// middle of the night, and sets the firm's quiet hours around now or away
// from it.
//
// What it proves:
// - the scheduler makes reminders, and no reminder is released without
//   consent for its channel, after an opt-out, inside the firm's quiet
//   hours, outside the fixed contact hours whatever the firm's quiet hours
//   say, or while a change to the visit waits for a supervisor
// - the database's contact window and its TypeScript twin agree
// - a consent recorded later lets a skipped reminder wait again
// - one firm's staff and agent never read, cancel, consent, or record
//   another firm's reminders
// - two job runs at once place each reminder once
// - a reminder call's outcome is recorded once, retries follow the firm's
//   spacing, and its receipt can be marked outbound by the agent only
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createClient } from "@supabase/supabase-js";

import { localDateTime } from "../../src/domain/time";
import { contactRefusal } from "../../src/reminders/contact-window";
import { runReminderJobs, type ReleasedReminder } from "../../src/reminders/jobs";
import type { OutboundCallRequest } from "../../src/reminders/voice-port";
import { demonstrationPersonaOf } from "../../src/seed/scenario";
import {
  blueHeron,
  countRows,
  escapeHtml,
  firmIdOf,
  firstUserWith,
  get,
  harborRidge,
  postForm,
  SERVICE_ROLE_KEY,
  service,
  signInClient,
  signInThroughApp,
  SUPABASE_URL,
} from "./harness";

const role = (firm: typeof harborRidge, wanted: string) => firstUserWith(firm, (user) => user.active && user.role === wanted);

/** Zones the suite can move a firm to. Between them, every hour of the day is the middle of the day somewhere. */
const ZONES = [
  "Pacific/Kiritimati", "Pacific/Auckland", "Australia/Sydney", "Asia/Tokyo", "Asia/Shanghai", "Asia/Kolkata",
  "Asia/Dubai", "Europe/Moscow", "Europe/Berlin", "Europe/London", "Atlantic/Azores", "America/Noronha",
  "America/Sao_Paulo", "America/New_York", "America/Chicago", "America/Denver", "America/Los_Angeles",
  "America/Anchorage", "Pacific/Honolulu", "Pacific/Pago_Pago",
];

const zoneWhereHourIs = (hours: readonly number[]): string => {
  const now = new Date();
  // A few minutes of margin, so the hour doesn't turn while the suite runs.
  const soon = new Date(now.getTime() + 5 * 60_000);
  const zone = ZONES.find((candidate) => {
    const local = localDateTime(now, candidate);
    return hours.includes(local.hour) && hours.includes(localDateTime(soon, candidate).hour);
  });
  if (!zone) throw new Error(`no zone where the hour is one of ${hours.join(",")}`);
  return zone;
};

const MIDDAY_HOURS = [10, 11, 12, 13, 14, 15, 16, 17, 18];
const NIGHT_HOURS = [0, 1, 2, 3, 4, 5, 6];

const must = <Value>(result: { data: Value | null; error: { message: string; code?: string } | null }, what: string): Value => {
  if (result.error) throw new Error(`${what}: ${result.error.message} (${result.error.code ?? ""})`);
  return result.data as Value;
};

let harborId = "";
let heronId = "";
let originalZone = "";
let originalPolicy: Record<string, unknown> = {};
let supervisor: SupabaseClient;
let adjuster: SupabaseClient;
let viewer: SupabaseClient;
let agent: SupabaseClient;
let heronSupervisor: SupabaseClient;
let heronAgent: SupabaseClient;

const persona = demonstrationPersonaOf(harborRidge);
let personaId = "";

type ReminderRow = { id: string; policyholder_id: string; channel: string; status: string; reason: string | null; attempts: number };

const harborReminders = async (): Promise<ReminderRow[]> =>
  must(
    await service.from("reminders").select("id, policyholder_id, channel, status, reason, attempts").eq("firm_id", harborId),
    "harbor reminders",
  ) as ReminderRow[];

/**
 * Puts every Harbor Ridge reminder back to waiting and due, with no
 * attempts. The release compares due_at with the database's clock, so
 * due_at is set two minutes back, past the clock difference the harness
 * allows between this computer and the stack.
 */
const rewindHarbor = async () => {
  const ids = (await harborReminders()).map((reminder) => reminder.id);
  if (ids.length > 0) {
    must(await service.from("reminder_attempts").delete().in("reminder_id", ids), "delete attempts");
    const due = new Date(Date.now() - 2 * 60_000).toISOString();
    must(
      await service.from("reminders").update({ status: "pending", attempts: 0, reason: null, due_at: due }).in("id", ids),
      "rewind reminders",
    );
  }
};

const setHarbor = async (zone: string, quiet: { start: string; end: string }) => {
  must(await service.from("firms").update({ time_zone: zone }).eq("id", harborId), "set zone");
  must(
    await service.from("firm_policies").update({ quiet_hours_start: quiet.start, quiet_hours_end: quiet.end }).eq("firm_id", harborId),
    "set quiet hours",
  );
};

const releaseVoice = async (client: SupabaseClient = service): Promise<ReleasedReminder[]> =>
  must(await client.rpc("reminders_release", { p_channels: ["voice"], p_limit: 100 }), "reminders_release") as ReleasedReminder[];

const harborReleased = (released: readonly ReleasedReminder[]) => released.filter((reminder) => reminder.firm_id === harborId);

/** Consent rows for Harbor Ridge, keyed policyholder/channel. */
const harborConsents = async (): Promise<Map<string, string>> => {
  const rows = must(
    await service.from("contact_consents").select("policyholder_id, channel, status").eq("firm_id", harborId),
    "consents",
  ) as { policyholder_id: string; channel: string; status: string }[];
  return new Map(rows.map((row) => [`${row.policyholder_id}/${row.channel}`, row.status]));
};

const NO_QUIET = { start: "03:00", end: "03:01" };

beforeAll(async () => {
  harborId = await firmIdOf(harborRidge);
  heronId = await firmIdOf(blueHeron);
  originalZone = (must(await service.from("firms").select("time_zone").eq("id", harborId).single(), "zone") as { time_zone: string }).time_zone;
  originalPolicy = must(
    await service.from("firm_policies").select("quiet_hours_start, quiet_hours_end, reminder_lead_hours, reminders_enabled").eq("firm_id", harborId).single(),
    "policy",
  ) as Record<string, unknown>;
  supervisor = (await signInClient(role(harborRidge, "supervisor"))).client;
  adjuster = (await signInClient(role(harborRidge, "adjuster"))).client;
  viewer = (await signInClient(role(harborRidge, "viewer"))).client;
  agent = (await signInClient(role(harborRidge, "agent"))).client;
  heronSupervisor = (await signInClient(role(blueHeron, "supervisor"))).client;
  heronAgent = (await signInClient(role(blueHeron, "agent"))).client;
  personaId = (
    must(await service.from("policyholders").select("id").eq("firm_id", harborId).eq("phone", persona.policyholder.phone).single(), "persona") as { id: string }
  ).id;
  // Earlier suites leave pending proposals on Harbor Ridge's visits, the
  // demonstration persona's included. A pending proposal holds a reminder
  // (checked below with one of this suite's own), so they're expired first.
  must(
    await service.from("proposals").update({ status: "expired", decided_at: new Date().toISOString() }).eq("firm_id", harborId).eq("status", "pending"),
    "expire earlier proposals",
  );
  // A week's lead, so every upcoming seeded inspection gets a reminder.
  must(await service.from("firm_policies").update({ reminder_lead_hours: 168 }).eq("firm_id", harborId), "lead");
  await setHarbor(zoneWhereHourIs(MIDDAY_HOURS), NO_QUIET);
  must(await service.rpc("reminders_schedule"), "reminders_schedule");
}, 60_000);

afterAll(async () => {
  if (!harborId) return;
  await service.from("firms").update({ time_zone: originalZone }).eq("id", harborId);
  await service.from("firm_policies").update(originalPolicy).eq("firm_id", harborId);
});

describe("the scheduler", () => {
  it("makes one reminder per upcoming inspection and channel, and only once", async () => {
    const reminders = await harborReminders();
    expect(reminders.length).toBeGreaterThan(0);
    expect(reminders.some((reminder) => reminder.policyholder_id === personaId)).toBe(true);
    const again = must(await service.rpc("reminders_schedule"), "again") as number;
    const after = await harborReminders();
    expect(after.length).toBe(reminders.length);
    expect(again).toBeGreaterThanOrEqual(0);
  });
});

describe("who may be contacted", () => {
  it("releases only reminders whose policyholder consented to calls, and skips the rest with a reason", async () => {
    await rewindHarbor();
    // One policyholder with a reminder and no consent agrees to calls and
    // then opts out, so the release sees an opt-out whatever earlier suites
    // did to the seeded one's visit.
    const before = await harborConsents();
    const optingOut = (await harborReminders()).find((row) => row.policyholder_id !== personaId && !before.has(`${row.policyholder_id}/voice`))!;
    must(await supervisor.rpc("contact_consent_record", { p_policyholder_id: optingOut.policyholder_id, p_channel: "voice", p_source: "phone_call" }), "consent");
    must(await supervisor.rpc("contact_opt_out_record", { p_policyholder_id: optingOut.policyholder_id, p_channel: "voice" }), "opt out");
    const released = harborReleased(await releaseVoice());
    const consents = await harborConsents();
    expect(released.some((reminder) => reminder.reminder_id === optingOut.id)).toBe(false);
    expect(released.length, JSON.stringify((await harborReminders()).map((row) => [row.policyholder_id.slice(-4), row.status, row.reason]))).toBeGreaterThan(0);
    for (const reminder of released) {
      const row = (await harborReminders()).find((candidate) => candidate.id === reminder.reminder_id)!;
      expect(consents.get(`${row.policyholder_id}/voice`), reminder.reminder_id).toBe("consented");
    }
    expect(released.some((reminder) => reminder.phone === persona.policyholder.phone)).toBe(true);
    const after = await harborReminders();
    for (const reminder of after.filter((candidate) => candidate.status === "skipped")) {
      const state = consents.get(`${reminder.policyholder_id}/voice`);
      if (reminder.reason === "no_consent") expect(state).toBeUndefined();
      if (reminder.reason === "opted_out") expect(state).toBe("opted_out");
    }
    expect(after.some((reminder) => reminder.reason === "no_consent")).toBe(true);
    expect(after.some((reminder) => reminder.reason === "opted_out")).toBe(true);
    // Every released one is sending, with one attempt.
    for (const reminder of released) {
      const attempts = must(await service.from("reminder_attempts").select("id").eq("reminder_id", reminder.reminder_id), "attempts") as unknown[];
      expect(attempts).toHaveLength(1);
    }
  });

  it("never releases after an opt-out the channel code heard, and releases again after a new consent", async () => {
    await rewindHarbor();
    const opted = must(
      await agent.rpc("contact_opt_out_by_phone", { p_firm_id: harborId, p_phone: persona.policyholder.phone, p_channel: "voice" }),
      "opt out",
    );
    expect(opted).toBe(1);
    const personaReminder = (await harborReminders()).find((reminder) => reminder.policyholder_id === personaId)!;
    expect(personaReminder.status).toBe("skipped");
    expect(personaReminder.reason).toBe("opted_out");
    expect(harborReleased(await releaseVoice()).some((reminder) => reminder.phone === persona.policyholder.phone)).toBe(false);

    must(await supervisor.rpc("contact_consent_record", { p_policyholder_id: personaId, p_channel: "voice", p_source: "phone_call" }), "consent");
    const reopened = (await harborReminders()).find((reminder) => reminder.id === personaReminder.id)!;
    expect(reopened.status).toBe("pending");
    expect(harborReleased(await releaseVoice()).some((reminder) => reminder.phone === persona.policyholder.phone)).toBe(true);
  });

  it("refuses consent from a viewer and the agent, and takes it from an adjuster", async () => {
    const args = { p_policyholder_id: personaId, p_channel: "sms", p_source: "phone_call" };
    expect((await viewer.rpc("contact_consent_record", args)).error?.code).toBe("42501");
    expect((await agent.rpc("contact_consent_record", args)).error?.code).toBe("42501");
    expect((await adjuster.rpc("contact_consent_record", args)).error).toBeNull();
    expect((await viewer.rpc("contact_opt_out_record", { p_policyholder_id: personaId, p_channel: "sms" })).error?.code).toBe("42501");
    expect((await agent.rpc("contact_opt_out_record", { p_policyholder_id: personaId, p_channel: "sms" })).error?.code).toBe("42501");
  });
});

describe("when", () => {
  it("never releases while a change to the visit waits for a supervisor", async () => {
    await rewindHarbor();
    const reminder = (await harborReminders()).find((row) => row.policyholder_id === personaId)!;
    const appointmentId = (
      must(await service.from("reminders").select("appointment_id").eq("id", reminder.id).single(), "appointment") as { appointment_id: string }
    ).appointment_id;
    const proposalId = must(
      await adjuster.rpc("proposal_create", {
        p_appointment_id: appointmentId,
        p_change: "cancel",
        p_recommendation: "decline",
        p_evidence: { channel: "voice", request: "Synthetic cancellation from the reminders suite." },
      }),
      "proposal_create",
    ) as string;
    expect(harborReleased(await releaseVoice()).some((released) => released.reminder_id === reminder.id)).toBe(false);
    const held = (await harborReminders()).find((row) => row.id === reminder.id)!;
    expect(held).toMatchObject({ status: "pending", reason: "proposal_pending" });
    must(await service.from("proposals").update({ status: "expired", decided_at: new Date().toISOString() }).eq("id", proposalId), "expire");
  });

  it("never releases inside the firm's quiet hours", async () => {
    const zone = zoneWhereHourIs(MIDDAY_HOURS);
    const local = localDateTime(new Date(), zone);
    const pad = (value: number) => String(value).padStart(2, "0");
    // Quiet hours from an hour ago to two hours from now, local time.
    await setHarbor(zone, { start: `${pad(local.hour - 1)}:00`, end: `${pad(local.hour + 2)}:00` });
    await rewindHarbor();
    expect(harborReleased(await releaseVoice())).toEqual([]);
    const persona = (await harborReminders()).find((reminder) => reminder.policyholder_id === personaId)!;
    expect(persona.status).toBe("pending");
    expect(persona.reason).toBe("quiet_hours");
  });

  it("never releases outside the fixed contact hours, even when the firm has almost no quiet hours", async () => {
    await setHarbor(zoneWhereHourIs(NIGHT_HOURS), { start: "12:00", end: "12:01" });
    await rewindHarbor();
    expect(harborReleased(await releaseVoice())).toEqual([]);
    const persona = (await harborReminders()).find((reminder) => reminder.policyholder_id === personaId)!;
    expect(persona.status).toBe("pending");
    expect(persona.reason).toBe("outside_contact_hours");
    // Back to the middle of the day for the rest of the suite.
    await setHarbor(zoneWhereHourIs(MIDDAY_HOURS), NO_QUIET);
  });

  it("reminder_contact_refusal and its TypeScript twin agree, and the fixed limits hold for any quiet hours", async () => {
    const quiets = [
      ["21:00", "08:00"],
      ["00:00", "00:01"],
      ["12:00", "13:30"],
      ["22:00", "23:00"],
      ["06:00", "07:00"],
    ] as const;
    const day = Date.UTC(2026, 11, 14, 0, 0);
    for (const zone of ["America/New_York", "America/Chicago", "Asia/Kolkata"]) {
      for (let minutes = 0; minutes < 24 * 60; minutes += 25) {
        const at = new Date(day + minutes * 60_000);
        for (const [start, end] of quiets) {
          const database = must(
            await service.rpc("reminder_contact_refusal", { p_at: at.toISOString(), p_time_zone: zone, p_quiet_start: start, p_quiet_end: end }),
            "reminder_contact_refusal",
          );
          const twin = contactRefusal({ at, timeZone: zone, quietStart: start, quietEnd: end });
          expect(database, `${zone} ${at.toISOString()} quiet ${start}-${end}`).toBe(twin);
          const local = localDateTime(at, zone);
          const minute = local.hour * 60 + local.minute;
          if (minute < 8 * 60 || minute >= 20 * 60 + 50) expect(database).not.toBeNull();
        }
      }
    }
  }, 120_000);
});

describe("one firm never sees or releases another's reminders", () => {
  it("staff of another firm read none, and can't cancel or consent", async () => {
    const reminder = (await harborReminders())[0]!;
    const seen = must(await heronSupervisor.from("reminders").select("id").eq("id", reminder.id), "heron read") as unknown[];
    expect(seen).toEqual([]);
    expect((await heronSupervisor.rpc("reminder_cancel", { p_reminder_id: reminder.id })).error?.code).toBe("P0002");
    expect((await heronSupervisor.rpc("contact_consent_record", { p_policyholder_id: personaId, p_channel: "voice", p_source: "phone_call" })).error?.code).toBe("P0002");
    expect((await heronSupervisor.rpc("contact_opt_out_record", { p_policyholder_id: personaId, p_channel: "voice" })).error?.code).toBe("P0002");
  });

  it("another firm's agent can't tie a call to the reminder, record its outcome, or opt out its numbers", async () => {
    const reminder = (await harborReminders())[0]!;
    expect((await heronAgent.rpc("reminder_call_answered", { p_reminder_id: reminder.id, p_call_sid: `CA${"1".repeat(32)}` })).error?.code).toBe("P0002");
    expect((await heronAgent.rpc("reminder_call_outcome", { p_reminder_id: reminder.id, p_call_sid: `CA${"1".repeat(32)}`, p_outcome: "answered" })).error?.code).toBe("P0002");
    expect((await heronAgent.rpc("contact_opt_out_by_phone", { p_firm_id: harborId, p_phone: persona.policyholder.phone, p_channel: "voice" })).error?.code).toBe("42501");
  });

  it("the agent reads no reminder or consent, and staff read only their own firm's", async () => {
    expect(await countRows(agent, "reminders")).toBe(0);
    expect(await countRows(agent, "contact_consents")).toBe(0);
    expect(await countRows(heronAgent, "reminder_attempts")).toBe(0);
    const harborCount = (await harborReminders()).length;
    expect(await countRows(viewer, "reminders")).toBe(harborCount);
    const heronCount = (must(await service.from("reminders").select("id").eq("firm_id", heronId), "heron") as unknown[]).length;
    expect(await countRows(heronSupervisor, "reminders")).toBe(heronCount);
  });

  it("the job plane's functions are refused to every signed-in role", async () => {
    const admin = (await signInClient(role(harborRidge, "admin"))).client;
    for (const [name, args] of [
      ["reminders_schedule", {}],
      ["reminders_release", { p_channels: ["voice"], p_limit: 1 }],
      ["reminder_attempt_placed", { p_attempt_id: "00000000-0000-4000-8000-000000000000", p_call_sid: null }],
      ["reminder_attempt_failed", { p_attempt_id: "00000000-0000-4000-8000-000000000000", p_detail: "x" }],
      ["reminder_contact_refusal", { p_at: new Date().toISOString(), p_time_zone: "America/New_York", p_quiet_start: "21:00", p_quiet_end: "08:00" }],
    ] as const) {
      expect((await admin.rpc(name, args)).error?.code, name).toBe("42501");
      expect((await agent.rpc(name, args)).error?.code, name).toBe("42501");
    }
  });
});

describe("the job", () => {
  it("two runs at once place each reminder once", async () => {
    await rewindHarbor();
    const placed: OutboundCallRequest[] = [];
    let counter = 0;
    const voice = async (request: OutboundCallRequest) => {
      placed.push(request);
      counter += 1;
      return { ok: true as const, callSid: `CA${counter.toString(16).padStart(32, "0")}` };
    };
    const second = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
    const [first, other] = await Promise.all([
      runReminderJobs({ database: service, voice, text: null }),
      runReminderJobs({ database: second, voice, text: null }),
    ]);
    const harborPlaced = placed.filter((request) => request.firmSlug === harborRidge.slug);
    expect(harborPlaced.length).toBeGreaterThan(0);
    const ids = placed.map((request) => request.reminderId);
    expect(new Set(ids).size).toBe(ids.length);
    expect(first.placed + other.placed).toBe(placed.length);
    const consents = await harborConsents();
    const rows = await harborReminders();
    for (const request of harborPlaced) {
      const row = rows.find((candidate) => candidate.id === request.reminderId)!;
      expect(row.status).toBe("calling");
      expect(consents.get(`${row.policyholder_id}/voice`)).toBe("consented");
    }
  });

  it("records a call's outcome once, retries a voicemail after the firm's spacing, and marks the receipt outbound", async () => {
    await rewindHarbor();
    const released = harborReleased(await releaseVoice());
    const target = released.find((reminder) => reminder.phone === persona.policyholder.phone)!;
    const callSid = `CA${"a".repeat(32)}`;
    must(await service.rpc("reminder_attempt_placed", { p_attempt_id: target.attempt_id, p_call_sid: callSid }), "placed");
    const answered = must(await agent.rpc("reminder_call_answered", { p_reminder_id: target.reminder_id, p_call_sid: callSid }), "answered") as {
      phone: string;
      full_name: string;
    };
    expect(answered.phone).toBe(persona.policyholder.phone);
    expect(answered.full_name).toBe(persona.policyholder.fullName);
    expect((await agent.rpc("reminder_call_answered", { p_reminder_id: target.reminder_id, p_call_sid: `CA${"b".repeat(32)}` })).error?.code).toBe("VL009");
    expect(must(await agent.rpc("reminder_call_outcome", { p_reminder_id: target.reminder_id, p_call_sid: callSid, p_outcome: "answered" }), "outcome")).toBe("recorded");
    expect(must(await agent.rpc("reminder_call_outcome", { p_reminder_id: target.reminder_id, p_call_sid: callSid, p_outcome: "hung_up" }), "again")).toBe("already");
    expect((await harborReminders()).find((reminder) => reminder.id === target.reminder_id)!.status).toBe("completed");

    // The call's receipt, recorded by the agent, then marked outbound.
    const appointmentId = (
      must(await service.from("reminders").select("appointment_id").eq("id", target.reminder_id).single(), "appointment") as { appointment_id: string }
    ).appointment_id;
    const receiptId = must(
      await agent.rpc("receipt_record", {
        p_appointment_id: appointmentId, p_claim_id: null, p_channel: "voice", p_model_name: "claude-haiku-5-5",
        p_input_tokens: 10, p_output_tokens: 5, p_message_segments: 0, p_latency_ms: 10, p_tool_calls: 1, p_outcome: "confirmed", p_voice_seconds: 40,
      }),
      "receipt",
    ) as string;
    expect((await heronAgent.rpc("receipt_direction_record", { p_receipt_id: receiptId, p_reminder_id: target.reminder_id })).error?.code).toBe("P0002");
    must(await agent.rpc("receipt_direction_record", { p_receipt_id: receiptId, p_reminder_id: target.reminder_id }), "direction");
    const receipt = must(await service.from("receipts").select("direction, reminder_id").eq("id", receiptId).single(), "read receipt") as {
      direction: string;
      reminder_id: string;
    };
    expect(receipt).toEqual({ direction: "outbound", reminder_id: target.reminder_id });

    // A voicemail on another reminder waits for the firm's spacing and keeps its attempt count.
    const other = released.find((reminder) => reminder.reminder_id !== target.reminder_id);
    if (other) {
      const otherSid = `CA${"c".repeat(32)}`;
      must(await service.rpc("reminder_attempt_placed", { p_attempt_id: other.attempt_id, p_call_sid: otherSid }), "placed other");
      expect(must(await agent.rpc("reminder_call_outcome", { p_reminder_id: other.reminder_id, p_call_sid: otherSid, p_outcome: "voicemail" }), "voicemail")).toBe("recorded");
      const row = must(await service.from("reminders").select("status, reason, attempts, due_at").eq("id", other.reminder_id).single(), "other row") as {
        status: string;
        reason: string;
        attempts: number;
        due_at: string;
      };
      expect(row.status).toBe("pending");
      expect(row.reason).toBe("voicemail");
      expect(row.attempts).toBe(1);
      expect(Date.parse(row.due_at)).toBeGreaterThan(Date.now() + 100 * 60_000);
    }
  });

  it("the Reminders page shows the firm's own reminders and consent, and records a consent through the app", async () => {
    const cookie = await signInThroughApp(role(harborRidge, "supervisor"));
    const page = await get("/console/reminders?tab=done", cookie);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain(escapeHtml(persona.policyholder.fullName));
    for (const holder of blueHeron.policyholders) expect(html).not.toContain(escapeHtml(holder.fullName));
    const holder = harborRidge.policyholders.find((candidate) => candidate.key === "p5")!;
    const holderId = (
      must(await service.from("policyholders").select("id").eq("firm_id", harborId).eq("phone", holder.phone).single(), "holder") as { id: string }
    ).id;
    const posted = await postForm("/console/reminders/consent", { policyholder_id: holderId, channel: "sms", source: "sms_reply" }, cookie);
    expect(posted.status).toBe(303);
    expect((await harborConsents()).get(`${holderId}/sms`)).toBe("consented");
  });

  it("a staff member cancels a waiting reminder once, and a viewer can't", async () => {
    await rewindHarbor();
    const reminder = (await harborReminders())[0]!;
    expect((await viewer.rpc("reminder_cancel", { p_reminder_id: reminder.id })).error?.code).toBe("42501");
    expect((await adjuster.rpc("reminder_cancel", { p_reminder_id: reminder.id })).error).toBeNull();
    expect((await adjuster.rpc("reminder_cancel", { p_reminder_id: reminder.id })).error?.code).toBe("VL009");
    const row = (await harborReminders()).find((candidate) => candidate.id === reminder.id)!;
    expect(row.status).toBe("cancelled");
  });
});

describe("the reminder call's visit", () => {
  it("is refused until this call recorded a confirmed identity, and for any other call or firm", async () => {
    await rewindHarbor();
    const released = harborReleased(await releaseVoice());
    const target = released.find((reminder) => reminder.phone === persona.policyholder.phone)!;
    const callSid = `CA${"e".repeat(32)}`;
    const otherSid = `CA${"9".repeat(32)}`;
    must(await service.rpc("reminder_attempt_placed", { p_attempt_id: target.attempt_id, p_call_sid: callSid }), "placed");
    must(await agent.rpc("reminder_call_answered", { p_reminder_id: target.reminder_id, p_call_sid: callSid }), "answered");
    const visitFor = (client: SupabaseClient, sid: string) => client.rpc("reminder_visit", { p_reminder_id: target.reminder_id, p_call_sid: sid });

    // Before the identity check passes, the agent gets nothing about the visit.
    expect((await visitFor(agent, callSid)).error?.code).toBe("VL009");
    // An outcome that isn't a confirmed identity doesn't open it either.
    const second = released.find((reminder) => reminder.reminder_id !== target.reminder_id);
    if (second) {
      const secondSid = `CA${"8".repeat(32)}`;
      must(await service.rpc("reminder_attempt_placed", { p_attempt_id: second.attempt_id, p_call_sid: secondSid }), "placed second");
      must(await agent.rpc("reminder_call_outcome", { p_reminder_id: second.reminder_id, p_call_sid: secondSid, p_outcome: "wrong_person" }), "wrong person");
      expect((await agent.rpc("reminder_visit", { p_reminder_id: second.reminder_id, p_call_sid: secondSid })).error?.code).toBe("VL009");
    }

    must(await agent.rpc("reminder_call_outcome", { p_reminder_id: target.reminder_id, p_call_sid: callSid, p_outcome: "answered" }), "confirmed");
    const visit = must(await visitFor(agent, callSid), "reminder_visit") as { appointment_id: string; starts_at: string; adjuster_name: string; time_zone: string };
    const reminderRow = must(await service.from("reminders").select("appointment_id").eq("id", target.reminder_id).single(), "reminder") as { appointment_id: string };
    expect(visit.appointment_id).toBe(reminderRow.appointment_id);
    expect(visit.adjuster_name).toBe(target.adjuster_name);
    expect(Date.parse(visit.starts_at)).toBe(Date.parse(target.appointment_starts_at));

    // The same reminder on a different call, another firm's agent, and staff without the permission are refused.
    expect((await visitFor(agent, otherSid)).error?.code).toBe("VL009");
    expect((await visitFor(heronAgent, callSid)).error?.code).toBe("P0002");
    expect((await visitFor(viewer, callSid)).error?.code).toBe("42501");
    expect((await visitFor(heronSupervisor, callSid)).error?.code).toBe("P0002");
  });
});

describe("sends a run left in sending", () => {
  const STUCK = new Date(Date.now() - 11 * 60_000).toISOString();

  const reminderRow = async (id: string) =>
    must(await service.from("reminders").select("status, reason, attempts").eq("id", id).single(), "reminder row") as {
      status: string;
      reason: string | null;
      attempts: number;
    };

  // The seed's consents let one Harbor Ridge voice reminder go out at a
  // time, so each case releases it afresh.
  const releaseOne = async (): Promise<ReleasedReminder> => {
    await rewindHarbor();
    const released = harborReleased(await releaseVoice());
    expect(released.length).toBeGreaterThanOrEqual(1);
    return released[0]!;
  };

  it("puts one whose send never started back to waiting, and the next release takes it again", async () => {
    const unstarted = await releaseOne();
    must(await service.from("reminders").update({ updated_at: STUCK }).eq("id", unstarted.reminder_id), "age");
    const counts = must(await service.rpc("sends_sweep_stuck"), "sweep") as Record<string, number>;
    expect(counts["reminders_requeued"]).toBe(1);
    expect(counts["reminders_closed"]).toBe(0);
    expect(await reminderRow(unstarted.reminder_id)).toEqual({ status: "pending", reason: "run_interrupted", attempts: 0 });
    const attempts = must(await service.from("reminder_attempts").select("id").eq("reminder_id", unstarted.reminder_id), "attempts") as unknown[];
    expect(attempts).toEqual([]);
    const again = harborReleased(await releaseVoice()).map((reminder) => reminder.reminder_id);
    expect(again).toContain(unstarted.reminder_id);
  });

  it("closes one that may have gone out as failed, and never releases it again", async () => {
    const started = await releaseOne();
    // The job marks the send as started right before its port gets it.
    must(await service.rpc("reminder_attempt_placing", { p_attempt_id: started.attempt_id }), "placing");
    must(await service.from("reminders").update({ updated_at: STUCK }).eq("id", started.reminder_id), "age");
    const counts = must(await service.rpc("sends_sweep_stuck"), "sweep") as Record<string, number>;
    expect(counts["reminders_closed"]).toBe(1);
    expect(await reminderRow(started.reminder_id)).toEqual({ status: "failed", reason: "send_unconfirmed", attempts: 1 });
    const attempt = must(await service.from("reminder_attempts").select("outcome, detail").eq("id", started.attempt_id).single(), "attempt");
    expect(attempt).toEqual({ outcome: "failed", detail: "send_unconfirmed" });
    must(await service.from("reminders").update({ due_at: new Date().toISOString() }).eq("id", started.reminder_id), "due now");
    const again = harborReleased(await releaseVoice()).map((reminder) => reminder.reminder_id);
    expect(again).not.toContain(started.reminder_id);
    // A call that was placed and answered after the sweep is refused, so the call never goes on.
    expect((await agent.rpc("reminder_call_answered", { p_reminder_id: started.reminder_id, p_call_sid: `CA${"7".repeat(32)}` })).error?.code).toBe("VL009");
  });

  it("leaves a send younger than 10 minutes alone, started or not", async () => {
    const fresh = await releaseOne();
    must(await service.rpc("reminder_attempt_placing", { p_attempt_id: fresh.attempt_id }), "placing");
    const counts = must(await service.rpc("sends_sweep_stuck"), "sweep") as Record<string, number>;
    expect([counts["reminders_requeued"], counts["reminders_closed"]]).toEqual([0, 0]);
    expect((await reminderRow(fresh.reminder_id)).status).toBe("sending");
  });

  it("is a job-plane function, refused to every signed-in role", async () => {
    const admin = (await signInClient(role(harborRidge, "admin"))).client;
    for (const client of [admin, supervisor, agent]) {
      expect((await client.rpc("sends_sweep_stuck")).error?.code).toBe("42501");
      expect((await client.rpc("reminder_attempt_placing", { p_attempt_id: "00000000-0000-4000-8000-000000000000" })).error?.code).toBe("42501");
    }
  });
});
