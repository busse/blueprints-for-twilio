// The approvals job against a small fake of the service-role client, and
// the scheduled handler's routing between the approvals job and the reset
// job. The stack suite (test/stack/approvals.test.ts) runs both against
// the real local database.
import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it } from "vitest";

import { APPROVAL_JOBS_CRON, approvalTextSenderOf, runApprovalJobs, TEXT_REASONS, type TextMessage, type TextSender } from "../../src/approvals/jobs";
import { worker, type WorkerEnv } from "../../src/worker";

type Row = Record<string, unknown>;

const NOW = new Date("2026-12-14T15:00:00.000Z");

/** A fake service-role client: select, eq, in, order, limit, update with an optional returning select, and rpc. */
const fakeService = (tables: Record<string, Row[]>, expired = 0, hooks: { beforeUpdate?: (table: string, values: Row) => void } = {}) => {
  const from = (table: string) => {
    const filters: ((row: Row) => boolean)[] = [];
    let pending: Row | null = null;
    let returning = false;
    const builder = {
      select: () => {
        if (pending) returning = true;
        return builder;
      },
      order: () => builder,
      limit: () => builder,
      eq(column: string, value: unknown) {
        filters.push((row) => row[column] === value);
        return builder;
      },
      in(column: string, values: unknown[]) {
        filters.push((row) => values.includes(row[column]));
        return builder;
      },
      update(values: Row) {
        pending = values;
        return builder;
      },
      then<Result>(resolve: (value: unknown) => Result) {
        if (pending) hooks.beforeUpdate?.(table, pending);
        const rows = (tables[table] ?? []).filter((row) => filters.every((filter) => filter(row)));
        if (pending) {
          for (const row of rows) Object.assign(row, pending);
          return Promise.resolve({ data: returning ? rows.map((row) => ({ id: row["id"] })) : null, error: null }).then(resolve);
        }
        return Promise.resolve({ data: rows, error: null }).then(resolve);
      },
    };
    return builder;
  };
  const rpc = (name: string) =>
    Promise.resolve(name === "proposals_expire_due" ? { data: expired, error: null } : { data: null, error: { message: "no" } });
  return { from, rpc } as unknown as SupabaseClient;
};

const FIRM = { id: "f1", name: "Harbor Ridge Adjusting", time_zone: "America/New_York" };

const proposal = (id: string, overrides: Row = {}): Row => ({
  id,
  firm_id: "f1",
  change: "move",
  requested_starts_at: "2026-12-19T15:00:00.000Z",
  rules: ["weekend"],
  evidence: { channel: "sms" },
  recommendation: "approve",
  expires_at: "2026-12-14T16:00:00.000Z",
  default_outcome: "decline",
  status: "pending",
  ...overrides,
});

const text = (id: string, proposalId: string, user = "u1", phone = "+15555550142"): Row => ({
  id,
  firm_id: "f1",
  proposal_id: proposalId,
  user_id: user,
  phone,
  status: "prepared",
  detail: null,
});

/** A world where users u1 and u2 are active supervisors with texts on at their numbers. */
const world = (texts: Row[], proposals: Row[] = [proposal("p1")]) => ({
  approval_texts: texts,
  proposals,
  firms: [FIRM],
  approval_text_settings: [
    { firm_id: "f1", user_id: "u1", phone: "+15555550142", texts_enabled: true },
    { firm_id: "f1", user_id: "u2", phone: "+15555550143", texts_enabled: true },
  ],
  memberships: [
    { firm_id: "f1", user_id: "u1", role: "supervisor", active: true },
    { firm_id: "f1", user_id: "u2", role: "supervisor", active: true },
  ],
  role_permissions: [
    { role: "supervisor", permission: "proposals.decide" },
    { role: "admin", permission: "proposals.decide" },
  ],
});

const recorder = (): { sent: TextMessage[]; sender: TextSender } => {
  const sent: TextMessage[] = [];
  return {
    sent,
    sender: async (message) => {
      sent.push(message);
      return { ok: true };
    },
  };
};

const run = (tables: Record<string, Row[]>, sender: TextSender | null, expired = 0) =>
  runApprovalJobs({ database: fakeService(tables, expired), sender, appOrigin: "https://visitline.example", now: NOW });

describe("the approvals job", () => {
  it("expires due proposals and sends each prepared text through the sender", async () => {
    const tables = world([text("t1", "p1"), text("t2", "p1", "u2", "+15555550143")]);
    const { sent, sender } = recorder();
    const outcome = await run(tables, sender, 2);
    expect(outcome).toEqual({ expired: 2, texts: { sent: 2, failed: 0, skipped: 0, held: 0 } });
    expect(sent.map((message) => message.to)).toEqual(["+15555550142", "+15555550143"]);
    expect(sent[0]!.body).toContain("https://visitline.example/console/approvals/p1");
    expect(tables.approval_texts.map((row) => row["status"])).toEqual(["sent", "sent"]);
  });

  it("skips texts for a proposal that is decided or past its deadline", async () => {
    const tables = world(
      [text("t1", "p1"), text("t2", "p2")],
      [proposal("p1", { status: "approved" }), proposal("p2", { expires_at: "2026-12-14T14:00:00.000Z" })],
    );
    const { sent, sender } = recorder();
    expect((await run(tables, sender)).texts).toEqual({ sent: 0, failed: 0, skipped: 2, held: 0 });
    expect(sent).toEqual([]);
    expect(tables.approval_texts.map((row) => row["detail"])).toEqual([TEXT_REASONS.proposalClosed, TEXT_REASONS.proposalClosed]);
  });

  it.each([
    ["texts were turned off", (tables: Record<string, Row[]>): void => void (tables["approval_text_settings"]![0]!["texts_enabled"] = false), TEXT_REASONS.textsOff],
    ["the number changed", (tables: Record<string, Row[]>): void => void (tables["approval_text_settings"]![0]!["phone"] = "+15555550199"), TEXT_REASONS.numberChanged],
    ["the membership was deactivated", (tables: Record<string, Row[]>): void => void (tables["memberships"]![0]!["active"] = false), TEXT_REASONS.notADecider],
    ["the role no longer decides", (tables: Record<string, Row[]>): void => void (tables["memberships"]![0]!["role"] = "viewer"), TEXT_REASONS.notADecider],
  ])("skips a text when %s since it was prepared", async (_name, change, reason) => {
    const tables = world([text("t1", "p1")]);
    change(tables);
    const { sent, sender } = recorder();
    expect((await run(tables, sender)).texts).toEqual({ sent: 0, failed: 0, skipped: 1, held: 0 });
    expect(sent).toEqual([]);
    expect(tables.approval_texts[0]).toMatchObject({ status: "skipped", detail: reason });
  });

  it("records a failed send by its code, never a provider message, and keeps going", async () => {
    const tables = world([text("t1", "p1"), text("t2", "p1", "u2", "+15555550143")]);
    let calls = 0;
    const outcome = await run(tables, async () =>
      ++calls === 1 ? { ok: false, code: "The carrier said +15555550142 is unreachable" } : { ok: true },
    );
    expect(outcome.texts).toEqual({ sent: 1, failed: 1, skipped: 0, held: 0 });
    expect(tables.approval_texts[0]).toMatchObject({ status: "failed", detail: TEXT_REASONS.sendFailed });
    const coded = world([text("t1", "p1")]);
    await run(coded, async () => ({ ok: false, code: "invalid_number" }));
    expect(coded.approval_texts[0]).toMatchObject({ status: "failed", detail: "invalid_number" });
    const throwing = world([text("t1", "p1")]);
    await run(throwing, async () => {
      throw new Error("+15555550142 failed");
    });
    expect(throwing.approval_texts[0]).toMatchObject({ status: "failed", detail: TEXT_REASONS.senderThrew });
  });

  it("claims a text before sending it, so a second run sends nothing", async () => {
    const tables = world([text("t1", "p1")]);
    const { sent, sender } = recorder();
    // The second run reads the text as prepared, but the first claims it first.
    const second = runApprovalJobs({
      database: fakeService(tables, 0, {
        beforeUpdate: (table, values) => {
          if (table === "approval_texts" && values["status"] === "sending") tables.approval_texts[0]!["status"] = "sending";
        },
      }),
      sender,
      appOrigin: "https://visitline.example",
      now: NOW,
    });
    expect((await second).texts.sent).toBe(0);
    expect(sent).toEqual([]);
  });

  it("never sends a text that stayed in sending after a failed mark", async () => {
    const tables = world([{ ...text("t1", "p1"), status: "sending" }]);
    const { sent, sender } = recorder();
    expect((await run(tables, sender)).texts).toEqual({ sent: 0, failed: 0, skipped: 0, held: 0 });
    expect(sent).toEqual([]);
  });

  it("holds texts, sending nothing and claiming nothing, when no sender or no origin is configured", async () => {
    for (const config of [
      { sender: null, appOrigin: "https://visitline.example" },
      { sender: recorder().sender, appOrigin: null },
    ]) {
      const tables = world([text("t1", "p1")]);
      const lines: string[] = [];
      const outcome = await runApprovalJobs({ database: fakeService(tables), ...config, now: NOW, log: (line) => lines.push(line) });
      expect(outcome.texts).toEqual({ sent: 0, failed: 0, skipped: 0, held: 1 });
      expect(tables.approval_texts[0]!["status"]).toBe("prepared");
      expect(lines.join("\n")).toMatch(/held 1 prepared texts/);
    }
  });
});

describe("the scheduled handler", () => {
  const env = { SUPABASE_URL: "http://127.0.0.1:1", SUPABASE_ANON_KEY: "anon", APP_BUILD_ID: "test" } as WorkerEnv;

  it("has no real text sender wired", () => {
    expect(approvalTextSenderOf(env)).toBeNull();
  });

  it("runs the approvals job on the approvals cron and fails the run without the service role", async () => {
    await expect(worker.scheduled({ cron: APPROVAL_JOBS_CRON } as ScheduledController, env)).rejects.toThrow(/scheduled approvals failed/);
  });

  it("runs the reset job on any other cron, as before", async () => {
    await expect(worker.scheduled({ cron: "0 8 * * *" } as ScheduledController, env)).rejects.toThrow(/scheduled reset failed/);
  });

  it("exports no string or number from the Worker entry, which workerd would refuse to start with", async () => {
    const entry = (await import("../../src/worker")) as Record<string, unknown>;
    const scalars = Object.entries(entry).filter(([, value]) => typeof value === "string" || typeof value === "number");
    expect(scalars).toEqual([]);
  });
});
