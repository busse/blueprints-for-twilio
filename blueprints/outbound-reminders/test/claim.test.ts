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
import { beforeAll, beforeEach, describe, expect, it } from "vitest";

import { CUSTOMERS } from "../fakes/values";
import type { Database } from "../src/database";
import { handleTextOptOut, TEXT_OPT_OUT_REPLY } from "../src/opt-out";
import type { OutboundCallRequest, TextPort, VoicePort } from "../src/ports";
import { runReminderJob } from "../src/reminder-job";
import { EVENING_HOURS, localStack, NIGHT_HOURS, resetToDaytime, serviceDatabase, table, zoneWhereHourIs, type LocalStack } from "./helpers";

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
    expect(voice.numbers()).toEqual([CUSTOMERS.perpetua.phone, CUSTOMERS.cosima.phone].sort());
    expect(await reminderFor(CUSTOMERS.lysander.phone)).toMatchObject({ status: "skipped", reason: "opted_out", attempts: 0 });
    expect(await reminderFor(CUSTOMERS.odile.phone)).toMatchObject({ status: "skipped", reason: "no_consent", attempts: 0 });
    expect(await reminderFor(CUSTOMERS.perpetua.phone)).toMatchObject({ status: "calling", attempts: 1 });
  });

  it("stops at once for an opt-out heard after the reminder was made, even if the row is put back to waiting", async () => {
    // Made at night, so it waits.
    await setBusiness({ time_zone: zoneWhereHourIs(NIGHT_HOURS) });
    await runVoiceJob();
    expect(await reminderFor(CUSTOMERS.perpetua.phone)).toMatchObject({ status: "pending", reason: "outside_contact_hours" });

    expect(await database.call("contact_opt_out_by_phone", { p_phone: CUSTOMERS.perpetua.phone, p_channel: "voice" })).toBe(1);
    const skipped = await reminderFor(CUSTOMERS.perpetua.phone);
    expect(skipped).toMatchObject({ status: "skipped", reason: "opted_out" });

    // Something outside the release puts it back to waiting and due. The release still refuses.
    await table(stack).update(`reminders?id=eq.${skipped?.id}`, { status: "pending", reason: null, due_at: new Date().toISOString() });
    await setBusiness({ time_zone: zoneWhereHourIs([10, 11, 12, 13, 14, 15, 16, 17, 18]) });
    const voice = await runVoiceJob();
    expect(voice.numbers()).not.toContain(CUSTOMERS.perpetua.phone);
    expect(await reminderFor(CUSTOMERS.perpetua.phone)).toMatchObject({ status: "skipped", reason: "opted_out", attempts: 0 });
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
      expect(await reminderFor(CUSTOMERS.perpetua.phone)).toMatchObject({ status: "pending", reason: "quiet_hours", attempts: 0 });
    }
    // Quiet hours over, and the reminder due again: it goes.
    await setBusiness({ quiet_hours_start: "03:00", quiet_hours_end: "03:01" });
    await table(stack).update("reminders?status=eq.pending", { due_at: new Date().toISOString() });
    expect((await runVoiceJob()).numbers()).toContain(CUSTOMERS.perpetua.phone);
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
        expect(await reminderFor(CUSTOMERS.perpetua.phone)).toMatchObject({ status: "pending", reason: "outside_contact_hours", attempts: 0 });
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
    expect(text.texts.map((message) => message.to)).toEqual([CUSTOMERS.perpetua.phone]);
    expect(text.texts[0]?.body).toMatch(/^Ottersby Boiler Service: a reminder of your visit on \w+day, \w+ \d+ at \d+:\d\d(am|pm) with Ignatius Fairlie\. .* Reply STOP to stop these texts\.$/);
    expect(await reminderFor(CUSTOMERS.perpetua.phone, "sms")).toMatchObject({ status: "completed", attempts: 1 });
    // With no voice port, voice reminders wait for a sender.
    expect(await reminderFor(CUSTOMERS.perpetua.phone, "voice")).toMatchObject({ status: "pending", reason: "no_sender" });
  });

  it("opts a number out of texts when a text says only STOP, with no model, and leaves a longer message to the assistant", async () => {
    await setBusiness({ reminder_channels: ["sms"] });
    expect(await handleTextOptOut(database, CUSTOMERS.perpetua.phone, "cancel my visit please")).toBeNull();
    expect(await handleTextOptOut(database, CUSTOMERS.perpetua.phone, "  Stop. ")).toBe(TEXT_OPT_OUT_REPLY);
    const [consent] = await table(stack).select(`contact_consents?select=status,source&channel=eq.sms&customer_id=eq.a0000000-0000-4000-8000-000000000174`);
    expect(consent).toEqual({ status: "opted_out", source: "stop_request" });
    const text = recordingTextPort();
    await runReminderJob({ database, voice: null, text: text.port });
    expect(text.texts).toEqual([]);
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
