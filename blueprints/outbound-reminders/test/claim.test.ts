// The blueprint's claim, against real Postgres in this blueprint's own local
// Supabase stack. Each test runs the real reminders job (src/reminder-job.ts)
// with the real database functions and a port that records every call or
// text it was asked to place, then checks who was contacted.
//
// The database decides from its own clock. To test the contact hours
// whatever time of day the suite runs, the tests move the fictional
// business to a time zone where it's now the middle of the day, or the
// evening, or the night, and set its quiet hours around now or away from it.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "pg";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";

import { CUSTOMERS } from "../fakes/values";
import type { Database } from "../src/database";
import { handleTextOptOut, TEXT_OPT_OUT_REPLY } from "../src/opt-out";
import type { OutboundCallRequest, TextPort, VoicePort } from "../src/ports";
import { runReminderJob } from "../src/reminder-job";
import { blueprintRoot, EVENING_HOURS, localStack, NIGHT_HOURS, resetToDaytime, serviceDatabase, table, zoneWhereHourIs, type LocalStack } from "./helpers";

let stack: LocalStack;
let database: Database;

const recordingVoicePort = () => {
  const calls: OutboundCallRequest[] = [];
  const port: VoicePort = async (request) => {
    calls.push(request);
    return { ok: true, callSid: `CA${randomBytes(16).toString("hex")}` };
  };
  return { port, calls, numbers: () => calls.map((call) => call.to).sort() };
};

const recordingTextPort = () => {
  const texts: { to: string; body: string }[] = [];
  const port: TextPort = async (message) => {
    texts.push(message);
    return { ok: true, callSid: null };
  };
  return { port, texts };
};

type ReminderRow = { id: string; customer_id: string; channel: string; status: string; reason: string | null; attempts: number };

const reminders = async (): Promise<ReminderRow[]> => (await table(stack).select("reminders?select=id,customer_id,channel,status,reason,attempts&order=customer_id")) as ReminderRow[];

const reminderFor = async (customerPhone: string, channel = "voice"): Promise<ReminderRow | undefined> => {
  const [customer] = await table(stack).select(`customers?select=id&phone=eq.${encodeURIComponent(customerPhone)}`);
  return (await reminders()).find((row) => row.customer_id === customer?.["id"] && row.channel === channel);
};

const setBusiness = (values: Record<string, unknown>) => table(stack).update("business_settings?id=eq.true", values);

const runVoiceJob = async () => {
  const voice = recordingVoicePort();
  await runReminderJob({ database, voice: voice.port, text: null });
  return voice;
};

beforeAll(() => {
  stack = localStack();
  database = serviceDatabase(stack);
});

beforeEach(async () => {
  await resetToDaytime(stack);
});

describe("claim: no reminder is released without consent, after an opt-out, in quiet hours, or outside the fixed contact hours, and two concurrent runs send each reminder once", () => {
  it("calls only customers who agreed to calls, and skips an opt-out and a customer with no consent", async () => {
    const voice = await runVoiceJob();
    expect(voice.numbers()).toEqual([CUSTOMERS.becky.phone, CUSTOMERS.tara.phone].sort());
    expect(await reminderFor(CUSTOMERS.doug.phone)).toMatchObject({ status: "skipped", reason: "opted_out", attempts: 0 });
    expect(await reminderFor(CUSTOMERS.patty.phone)).toMatchObject({ status: "skipped", reason: "no_consent", attempts: 0 });
    expect(await reminderFor(CUSTOMERS.becky.phone)).toMatchObject({ status: "calling", attempts: 1 });
  });

  it("stops at once for an opt-out heard after the reminder was made, even if the row is put back to waiting", async () => {
    // Made at night, so it waits.
    await setBusiness({ time_zone: zoneWhereHourIs(NIGHT_HOURS) });
    await runVoiceJob();
    expect(await reminderFor(CUSTOMERS.becky.phone)).toMatchObject({ status: "pending", reason: "outside_contact_hours" });

    expect(await database.call("contact_opt_out_by_phone", { p_phone: CUSTOMERS.becky.phone, p_channel: "voice" })).toBe(1);
    const skipped = await reminderFor(CUSTOMERS.becky.phone);
    expect(skipped).toMatchObject({ status: "skipped", reason: "opted_out" });

    // Something outside the release puts it back to waiting and due. The release still refuses.
    await table(stack).update(`reminders?id=eq.${skipped?.id}`, { status: "pending", reason: null, due_at: new Date().toISOString() });
    await setBusiness({ time_zone: zoneWhereHourIs([10, 11, 12, 13, 14, 15, 16, 17, 18]) });
    const voice = await runVoiceJob();
    expect(voice.numbers()).not.toContain(CUSTOMERS.becky.phone);
    expect(await reminderFor(CUSTOMERS.becky.phone)).toMatchObject({ status: "skipped", reason: "opted_out", attempts: 0 });
  });

  it("holds every reminder inside the business's quiet hours, and lets it go once they end", async () => {
    for (const quiet of [
      { quiet_hours_start: "00:00", quiet_hours_end: "23:59" },
      { quiet_hours_start: "08:01", quiet_hours_end: "08:00" }, // wraps midnight, open for one minute
    ]) {
      await resetToDaytime(stack);
      await setBusiness(quiet);
      const voice = await runVoiceJob();
      expect(voice.calls, JSON.stringify(quiet)).toEqual([]);
      expect(await reminderFor(CUSTOMERS.becky.phone)).toMatchObject({ status: "pending", reason: "quiet_hours", attempts: 0 });
    }
    // Quiet hours over, and the reminder due again: it goes.
    await setBusiness({ quiet_hours_start: "03:00", quiet_hours_end: "03:01" });
    await table(stack).update("reminders?status=eq.pending", { due_at: new Date().toISOString() });
    expect((await runVoiceJob()).numbers()).toContain(CUSTOMERS.becky.phone);
  });

  it("holds every reminder outside the fixed contact hours, whatever quiet hours the business sets", async () => {
    const quietSettings = [
      { quiet_hours_start: "03:00", quiet_hours_end: "03:01" },
      { quiet_hours_start: "12:00", quiet_hours_end: "12:00" },
      { quiet_hours_start: "09:00", quiet_hours_end: "17:00" },
      { quiet_hours_start: "23:59", quiet_hours_end: "00:00" },
    ];
    for (const hours of [NIGHT_HOURS, EVENING_HOURS]) {
      for (const quiet of quietSettings) {
        await resetToDaytime(stack);
        await setBusiness({ time_zone: zoneWhereHourIs(hours), ...quiet });
        const voice = await runVoiceJob();
        expect(voice.calls, `${hours.join(",")} ${JSON.stringify(quiet)}`).toEqual([]);
        expect(await reminderFor(CUSTOMERS.becky.phone)).toMatchObject({ status: "pending", reason: "outside_contact_hours", attempts: 0 });
      }
    }
  });

  it("gives the business no setting for the fixed contact hours", async () => {
    const [settings] = await table(stack).select("business_settings?select=*");
    expect(Object.keys(settings ?? {}).filter((column) => /contact|window|calling/.test(column))).toEqual([]);
    await expect(setBusiness({ contact_hours_start: "06:00" })).rejects.toThrow(/contact_hours_start/);
  });

  it("places each reminder once when several runs start at the same moment", async () => {
    const runs = Array.from({ length: 6 }, () => recordingVoicePort());
    await Promise.all(runs.map((voice) => runReminderJob({ database, voice: voice.port, text: null })));
    const placed = runs.flatMap((voice) => voice.calls.map((call) => call.reminderId));
    expect(placed).toHaveLength(2);
    expect(new Set(placed).size).toBe(2);
    const attempts = await table(stack).select("reminder_attempts?select=reminder_id,attempt");
    expect(attempts).toHaveLength(2);
    // A second round finds nothing to place.
    const again = await runVoiceJob();
    expect(again.calls).toEqual([]);
  });

  it("sends a text reminder only to a customer who agreed to texts, through the text port", async () => {
    await setBusiness({ reminder_channels: ["voice", "sms"] });
    const text = recordingTextPort();
    await runReminderJob({ database, voice: null, text: text.port });
    expect(text.texts.map((message) => message.to)).toEqual([CUSTOMERS.becky.phone]);
    expect(text.texts[0]?.body).toMatch(/^Ottersby Boiler Service: a reminder of your visit on \w+day, \w+ \d+ at \d+:\d\d(am|pm) with Rick Dawson\. .* Reply STOP to stop these texts\.$/);
    expect(await reminderFor(CUSTOMERS.becky.phone, "sms")).toMatchObject({ status: "completed", attempts: 1 });
    // With no voice port, voice reminders wait for a sender.
    expect(await reminderFor(CUSTOMERS.becky.phone, "voice")).toMatchObject({ status: "pending", reason: "no_sender" });
  });

  it("opts a number out of texts when a text says only STOP, with no model, and leaves a longer message to the assistant", async () => {
    await setBusiness({ reminder_channels: ["sms"] });
    expect(await handleTextOptOut(database, CUSTOMERS.becky.phone, "cancel my visit please")).toBeNull();
    expect(await handleTextOptOut(database, CUSTOMERS.becky.phone, "  Stop. ")).toBe(TEXT_OPT_OUT_REPLY);
    const [consent] = await table(stack).select(`contact_consents?select=status,source&channel=eq.sms&customer_id=eq.a0000000-0000-4000-8000-000000000174`);
    expect(consent).toEqual({ status: "opted_out", source: "stop_request" });
    const text = recordingTextPort();
    await runReminderJob({ database, voice: null, text: text.port });
    expect(text.texts).toEqual([]);
  });

  const beckyVisit = "appointments?id=eq.b0000000-0000-4000-8000-000000000174";
  /** Finishes Becky's latest call with this outcome, the way the Worker does. */
  const finishCall = async (outcome: string) => {
    const reminder = (await reminderFor(CUSTOMERS.becky.phone))!;
    const [attempt] = await table(stack).select(`reminder_attempts?select=call_sid&reminder_id=eq.${reminder.id}&order=attempt.desc&limit=1`);
    expect(await database.call("reminder_call_outcome", { p_reminder_id: reminder.id, p_call_sid: attempt?.["call_sid"], p_outcome: outcome })).toBe("recorded");
    return reminder.id;
  };
  const makeDue = (id: string) => table(stack).update(`reminders?id=eq.${id}`, { due_at: new Date().toISOString() });

  it("doesn't call about a visit that was canceled, done, or moved after the reminder was made", async () => {
    for (const [change, reason] of [
      [{ status: "cancelled" }, "appointment_cancelled"],
      [{ status: "completed" }, "appointment_completed"],
      [{ starts_at: new Date(Date.now() + 100 * 3_600_000).toISOString(), ends_at: new Date(Date.now() + 101 * 3_600_000).toISOString() }, "appointment_changed"],
    ] as const) {
      await resetToDaytime(stack);
      await database.call("reminders_schedule");
      await table(stack).update(beckyVisit, change);
      expect((await runVoiceJob()).numbers(), reason).toEqual([CUSTOMERS.tara.phone]);
      expect(await reminderFor(CUSTOMERS.becky.phone)).toMatchObject({ status: "skipped", reason, attempts: 0 });
    }
  });

  it("waits the set time before it tries again, and stops at the set number of tries", async () => {
    await setBusiness({ reminder_max_attempts: 2, reminder_retry_minutes: 90 });
    expect((await runVoiceJob()).numbers()).toContain(CUSTOMERS.becky.phone);
    const id = await finishCall("no_answer");
    const [waiting] = await table(stack).select(`reminders?select=due_at,status&id=eq.${id}`);
    const minutes = (Date.parse(String(waiting?.["due_at"])) - Date.now()) / 60_000;
    expect(waiting?.["status"]).toBe("pending");
    expect(minutes).toBeGreaterThan(85);
    expect(minutes).toBeLessThan(95);
    expect((await runVoiceJob()).calls).toEqual([]);

    await makeDue(id);
    expect((await runVoiceJob()).numbers()).toEqual([CUSTOMERS.becky.phone]);
    await finishCall("no_answer");
    expect(await reminderFor(CUSTOMERS.becky.phone)).toMatchObject({ status: "exhausted", reason: "no_answer", attempts: 2 });
    // The release has its own limit, for a row that something else put back.
    await table(stack).update(`reminders?id=eq.${id}`, { status: "pending", due_at: new Date().toISOString() });
    expect((await runVoiceJob()).calls).toEqual([]);
    expect(await reminderFor(CUSTOMERS.becky.phone)).toMatchObject({ status: "exhausted", attempts: 2 });
  });

  it("never tries again after a wrong number", async () => {
    await runVoiceJob();
    const id = await finishCall("wrong_person");
    expect(await reminderFor(CUSTOMERS.becky.phone)).toMatchObject({ status: "skipped", reason: "wrong_person", attempts: 1 });
    await makeDue(id);
    expect((await runVoiceJob()).calls).toEqual([]);
  });

  it("tries again after someone else answered the customer's phone", async () => {
    await runVoiceJob();
    const id = await finishCall("unconfirmed");
    expect(await reminderFor(CUSTOMERS.becky.phone)).toMatchObject({ status: "pending", reason: "unconfirmed", attempts: 1 });
    await makeDue(id);
    expect((await runVoiceJob()).numbers()).toEqual([CUSTOMERS.becky.phone]);
  });

  it("brings a database with older calls up to date: a wrong number that waited for another try is skipped, and nothing else changes", async () => {
    const readMigration = (name: string) => readFileSync(join(blueprintRoot, "supabase/migrations", name), "utf8");
    const latest = readMigration("20261229230001_wrong_number_is_final.sql");
    const older = /create function public\.reminder_after_attempt\(.*?end \$\$;/s.exec(readMigration("20261211130001_outbound_reminders.sql"))?.[0];
    const connection = new Client({ connectionString: "postgres://postgres:postgres@127.0.0.1:54482/postgres" });
    await connection.connect();
    const statusOf = async (id: string) => (await reminders()).find((row) => row.id === id);
    try {
      await connection.query(String(older).replace("create function", "create or replace function"));
      await runVoiceJob();
      const id = await finishCall("wrong_person");
      expect(await statusOf(id)).toMatchObject({ status: "pending", reason: "wrong_person", attempts: 1 });
      // The evening's quiet hours write their own reason over that one.
      await makeDue(id);
      await setBusiness({ quiet_hours_start: "00:00", quiet_hours_end: "23:59" });
      expect((await runVoiceJob()).calls).toEqual([]);
      await setBusiness({ quiet_hours_start: "03:00", quiet_hours_end: "03:01" });
      expect(await statusOf(id)).toMatchObject({ status: "pending", reason: "quiet_hours", attempts: 1 });
      const tara = (await reminderFor(CUSTOMERS.tara.phone))!;
      await table(stack).update(`reminders?id=eq.${tara.id}`, { status: "pending", reason: "no_answer", due_at: new Date().toISOString() });
      await connection.query(latest);
      expect(await statusOf(id)).toMatchObject({ status: "skipped", reason: "wrong_person", attempts: 1 });
      await makeDue(id);
      expect((await runVoiceJob()).numbers()).toEqual([CUSTOMERS.tara.phone]);
      // Applied again, it changes nothing.
      const before = await reminders();
      await connection.query(latest);
      expect(await reminders()).toEqual(before);
    } finally {
      await connection.query(latest);
      // The next migration replaces the same function.
      await connection.query(readMigration("20261229230002_customer_died.sql"));
      await connection.end();
    }
  });

  it("places no more tries about the visit once someone said that the customer has died, even when it's moved, and leaves a record", async () => {
    const attemptOutcomes = async (id: string) => (await table(stack).select(`reminder_attempts?select=outcome&reminder_id=eq.${id}`)).map((row) => row["outcome"]);
    // Said at once, after a yes, and over the goodbye to someone else.
    for (const before of [null, "answered", "unconfirmed"]) {
      await resetToDaytime(stack);
      await runVoiceJob();
      if (before) await finishCall(before);
      const id = await finishCall("customer_died");
      expect(await reminderFor(CUSTOMERS.becky.phone)).toMatchObject({ status: "skipped", reason: "customer_died", attempts: 1 });
      expect(await attemptOutcomes(id)).toEqual(["customer_died"]);
      // Twilio's own report of how the call ended comes later, and changes nothing.
      const [attempt] = await table(stack).select(`reminder_attempts?select=call_sid&reminder_id=eq.${id}`);
      expect(await database.call("reminder_call_outcome", { p_reminder_id: id, p_call_sid: attempt?.["call_sid"], p_outcome: "hung_up" })).toBe("already");
      const soon = Date.now() + 20 * 3_600_000;
      await table(stack).update(beckyVisit, { starts_at: new Date(soon).toISOString(), ends_at: new Date(soon + 3_600_000).toISOString() });
      expect((await runVoiceJob()).calls).toEqual([]);
      expect((await reminders()).filter((row) => row.customer_id === "a0000000-0000-4000-8000-000000000174")).toHaveLength(1);
      expect((await table(stack).select("appointments?select=status&id=eq.b0000000-0000-4000-8000-000000000174"))[0]?.["status"]).not.toBe("cancelled");
    }
  });

  it("holds back a text about the same visit after someone said that the customer has died", async () => {
    await runVoiceJob();
    const call = (await reminderFor(CUSTOMERS.becky.phone))!;
    const [row] = await table(stack).select(`reminders?select=appointment_id,appointment_starts_at,due_at&id=eq.${call.id}`);
    await database.call("reminders_schedule");
    const connection = new Client({ connectionString: "postgres://postgres:postgres@127.0.0.1:54482/postgres" });
    await connection.connect();
    try {
      await connection.query("insert into reminders (appointment_id, customer_id, channel, appointment_starts_at, due_at) values ($1, $2, 'sms', $3, now()) on conflict do nothing", [row?.["appointment_id"], call.customer_id, row?.["appointment_starts_at"]]);
    } finally {
      await connection.end();
    }
    expect(await reminderFor(CUSTOMERS.becky.phone, "sms")).toMatchObject({ status: "pending" });
    await finishCall("customer_died");
    expect(await reminderFor(CUSTOMERS.becky.phone, "sms")).toMatchObject({ status: "skipped", reason: "customer_died" });
    expect(await reminderFor(CUSTOMERS.tara.phone)).toMatchObject({ status: "calling" });
  });

  it("doesn't call again about a visit the customer has just moved, even to a time that's due for a reminder", async () => {
    await runVoiceJob();
    await finishCall("answered");
    const soon = Date.now() + 20 * 3_600_000;
    await table(stack).update(beckyVisit, { starts_at: new Date(soon).toISOString(), ends_at: new Date(soon + 3_600_000).toISOString() });
    expect((await runVoiceJob()).calls).toEqual([]);
    expect((await reminders()).filter((row) => row.customer_id === "a0000000-0000-4000-8000-000000000174")).toHaveLength(1);
  });

  it("lets only the service role release, read, or write anything", async () => {
    for (const key of [stack.anonKey]) {
      const headers = { apikey: key, authorization: `Bearer ${key}`, "content-type": "application/json" };
      const release = await fetch(`${stack.apiUrl}/rest/v1/rpc/reminders_release`, { method: "POST", headers, body: JSON.stringify({ p_channels: ["voice"] }) });
      expect(release.status).toBe(401);
      const read = await fetch(`${stack.apiUrl}/rest/v1/customers?select=phone`, { headers });
      expect(read.status).toBe(401);
    }
    expect(await reminders()).toEqual([]);
  });
});
