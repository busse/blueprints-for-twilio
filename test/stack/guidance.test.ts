// Rulings that share guidance, against the real local database. Guidance
// stays in force while any ruling in force asks for it, a withdrawal ends it
// for all of them, and a ruling from an outdated page is refused. The last
// part checks the correction in 20261229200001_rulings_and_guidance.sql. It
// changes what the assistant does in a database that already has rulings, so
// the rulings it corrects are made with the functions as they were released.
//
// It raises its own flags at Harbor Ridge, and it deletes every flag and
// guidance entry of that firm. The firm records suite reads the supervision
// suite's flag, so this one runs after both.

import { readFileSync } from "node:fs";
import { Client } from "pg";
import type { SupabaseClient } from "@supabase/supabase-js";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { SUPABASE_URL, firmIdOf, firstUserWith, harborRidge, service, signInClient } from "./harness";

const migration = (name: string): string => readFileSync(`supabase/migrations/${name}`, "utf8");

/** A migration's text from one piece of it up to another. */
const between = (text: string, start: string, end: string): string => {
  const from = text.indexOf(start);
  const to = text.indexOf(end, from);
  if (from === -1 || to === -1) throw new Error(`the migration has no "${from === -1 ? start : end}"`);
  return text.slice(from, to);
};

const RELEASED = migration("20261212100001_supervision_loop.sql");
const releasedFunction = (name: string): string => `${between(RELEASED, `create or replace function public.${name}(`, "end $$;")}end $$;`;
const CORRECTION = between(migration("20261229200001_rulings_and_guidance.sql"), "-- Rulings from before this migration", "-- Only the functions above call these two");

// Every local stack's database listens on the port after its API's.
const database = new Client({ connectionString: `postgres://postgres:postgres@127.0.0.1:${Number(new URL(SUPABASE_URL).port) + 1}/postgres` });

type Guidance = { kind: "contractor_availability"; parameters: { appointment_kind: string } } | { kind: "minimum_notice"; parameters: { hours: number } };
const INSPECTIONS: Guidance = { kind: "contractor_availability", parameters: { appointment_kind: "inspection" } };
const POLICY_REVIEWS: Guidance = { kind: "contractor_availability", parameters: { appointment_kind: "policy_review" } };
const noticeOf = (hours: number): Guidance => ({ kind: "minimum_notice", parameters: { hours } });

let firmId = "";
let policyholderId = "";
let admin: SupabaseClient;
let supervisor: SupabaseClient;
let supervisorId = "";
let adjuster: SupabaseClient;
let viewer: SupabaseClient;
let currentFunctions: string[] = [];

const clearFlags = async (): Promise<void> => {
  // Rulings, guidance, and notes go with their flags.
  expect((await service.from("supervision_flags").delete().eq("firm_id", firmId)).error).toBeNull();
};

beforeAll(async () => {
  await database.connect();
  const userWith = (role: string) => firstUserWith(harborRidge, (user) => user.active && user.role === role);
  firmId = await firmIdOf(harborRidge);
  admin = (await signInClient(userWith("admin"))).client;
  const signedIn = await signInClient(userWith("supervisor"));
  supervisor = signedIn.client;
  supervisorId = signedIn.userId;
  adjuster = (await signInClient(userWith("adjuster"))).client;
  viewer = (await signInClient(userWith("viewer"))).client;
  policyholderId = ((await service.from("policyholders").select("id").eq("firm_id", firmId).limit(1).single()).data as { id: string }).id;
  const { rows } = await database.query<{ definition: string }>(
    "select pg_get_functiondef(oid) as definition from pg_proc where pronamespace = 'public'::regnamespace and proname in ('supervision_rule', 'guidance_withdraw')",
  );
  currentFunctions = rows.map(({ definition }) => definition);
  expect(currentFunctions).toHaveLength(2);
});
beforeEach(clearFlags);
afterAll(async () => {
  await clearFlags();
  await database.end();
});

const raiseFlags = async (count: 1 | 2 | 3): Promise<[string, string, string]> => {
  const flags: string[] = [];
  for (let raised = 0; raised < count; raised += 1) {
    const { data, error } = await adjuster.rpc("supervision_flag_raise", { p_policyholder_id: policyholderId, p_appointment_id: null, p_severity: "medium", p_note: `Flag ${raised + 1}` });
    expect(error, error?.message).toBeNull();
    flags.push(data as string);
  }
  return flags as [string, string, string];
};

const rulingOf = (flagId: string, verdict: "problem" | "no_problem", guidance: Guidance | null = null) => ({
  p_flag_id: flagId,
  p_verdict: verdict,
  p_note: null,
  p_guidance_kind: guidance?.kind ?? null,
  p_guidance_parameters: guidance?.parameters ?? null,
  p_guidance_note: null,
});
const ask = async (flagId: string, guidance: Guidance = INSPECTIONS, client = supervisor): Promise<void> => {
  const { error } = await client.rpc("supervision_rule", rulingOf(flagId, "problem", guidance));
  expect(error, error?.message).toBeNull();
};
const clear = async (flagId: string, client = supervisor): Promise<void> => {
  const { error } = await client.rpc("supervision_rule", rulingOf(flagId, "no_problem"));
  expect(error, error?.message).toBeNull();
};

type Entry = { id: string; kind: string; parameters: Record<string, unknown>; version: number; status: string; ended_by: string | null; ended_at: string | null };
const entries = async (): Promise<Entry[]> => {
  const { data, error } = await service.from("guidance_entries").select("id, kind, parameters, version, status, ended_by, ended_at").eq("firm_id", firmId).order("kind").order("version");
  expect(error).toBeNull();
  return (data ?? []) as Entry[];
};
const statuses = async (): Promise<string[]> => (await entries()).map(({ status }) => status);
const withdrawActive = async (client = supervisor): Promise<void> => {
  const active = (await entries()).find(({ status }) => status === "active");
  expect((await client.rpc("guidance_withdraw", { p_guidance_id: active?.id })).error).toBeNull();
};
const auditOf = async (entry: Entry | undefined) => {
  const { data, error } = await service.from("audit_log").select("action, actor_id, detail").eq("entity_id", entry?.id ?? "").order("id");
  expect(error).toBeNull();
  return (data ?? []) as { action: string; actor_id: string | null; detail: Record<string, unknown> }[];
};

describe("guidance that two rulings asked for", () => {
  it("stays when the later ruling is changed, with an audit row, and ends with the last one", async () => {
    const [first, second] = await raiseFlags(2);
    await ask(first);
    await ask(second);
    expect(await statuses()).toEqual(["replaced", "active"]);
    await clear(second);
    const [kept] = await entries();
    expect(kept).toMatchObject({ version: 1, status: "active", ended_by: null, ended_at: null });
    expect(await auditOf(kept)).toMatchObject([
      { action: "guidance.published" },
      { action: "guidance.restored", actor_id: supervisorId, detail: { kind: "contractor_availability", version: 1, reason: "still_asked_for" } },
    ]);
    await clear(first);
    expect(await statuses()).toEqual(["withdrawn", "withdrawn"]);
  });

  it("stays when the earlier ruling is changed", async () => {
    const [first, second] = await raiseFlags(2);
    await ask(first);
    await ask(second);
    await clear(first);
    expect(await statuses()).toEqual(["replaced", "active"]);
    await clear(second);
    expect(await statuses()).toEqual(["replaced", "withdrawn"]);
  });

  it("passes to the newest of the rulings that are left, with that ruling's own hours", async () => {
    const [first, second, third] = await raiseFlags(3);
    await ask(first, noticeOf(24));
    await ask(second, noticeOf(36));
    await ask(third, noticeOf(48));
    await clear(third);
    expect((await entries()).filter(({ status }) => status === "active")).toMatchObject([{ version: 2, parameters: { hours: 36 } }]);
  });

  it("stays for one appointment kind when the other ruling changes to another kind", async () => {
    const [first, second] = await raiseFlags(2);
    await ask(first);
    await ask(second);
    await ask(second, POLICY_REVIEWS);
    const active = (await entries()).filter(({ status }) => status === "active").map(({ parameters }) => parameters["appointment_kind"]);
    expect(active.sort()).toEqual(["inspection", "policy_review"]);
  });

  it("ends for both when it's withdrawn, with an audit row for each, and changing one later doesn't bring it back", async () => {
    const [first, second] = await raiseFlags(2);
    await ask(first);
    await ask(second);
    await withdrawActive();
    const ended = await entries();
    expect(ended).toMatchObject([{ status: "withdrawn", ended_by: supervisorId }, { status: "withdrawn", ended_by: supervisorId }]);
    expect(ended[0]!.ended_at).toBe(ended[1]!.ended_at);
    for (const entry of ended) expect((await auditOf(entry)).at(-1)).toMatchObject({ action: "guidance.withdrawn", actor_id: supervisorId, detail: { reason: "withdrawn" } });
    await clear(second);
    expect(await statuses()).toEqual(["withdrawn", "withdrawn"]);
  });
});

describe("a ruling from an outdated page", () => {
  const ruleSeen = (client: SupabaseClient, seen: string | null, flagId: string, verdict: "problem" | "no_problem", guidance: Guidance | null = null) =>
    client.rpc("supervision_rule_if_unchanged", { ...rulingOf(flagId, verdict, guidance), p_seen_ruling_id: seen });

  it("is refused and leaves the other person's ruling and guidance in force", async () => {
    const [flagId] = await raiseFlags(1);
    const first = await ruleSeen(admin, null, flagId, "problem", INSPECTIONS);
    expect(first.error, first.error?.message).toBeNull();
    expect((await ruleSeen(supervisor, null, flagId, "no_problem")).error?.code).toBe("VL017");
    expect(await statuses()).toEqual(["active"]);
    // Someone who has read the ruling in force can still supersede it.
    expect((await ruleSeen(supervisor, first.data as string, flagId, "no_problem")).error).toBeNull();
    expect((await ruleSeen(admin, first.data as string, flagId, "problem", INSPECTIONS)).error?.code).toBe("VL017");
    expect(await statuses()).toEqual(["withdrawn"]);
  });

  it("is recorded once when two people rule at the same moment", async () => {
    for (let round = 0; round < 8; round += 1) {
      await clearFlags();
      const [flagId] = await raiseFlags(1);
      const answers = await Promise.all([ruleSeen(admin, null, flagId, "problem", INSPECTIONS), ruleSeen(supervisor, null, flagId, "no_problem")]);
      expect(answers.map(({ error }) => error?.code ?? "saved").sort()).toEqual(["VL017", "saved"]);
    }
  });

  it("is refused to a viewer whatever they saw", async () => {
    const [flagId] = await raiseFlags(1);
    expect((await ruleSeen(viewer, null, flagId, "no_problem")).error?.code).toBe("42501");
  });
});

describe("two people at the same moment", () => {
  it("leave no guidance active when both change the rulings that asked for it", async () => {
    for (let round = 0; round < 8; round += 1) {
      await clearFlags();
      const [first, second] = await raiseFlags(2);
      await ask(first);
      await ask(second);
      await Promise.all([clear(first), clear(second, admin)]);
      expect(await statuses()).not.toContain("active");
    }
  });
});

describe("rulings made before the migration", () => {
  /** Runs some rulings with the released functions, and puts today's functions back whatever happens. */
  const asReleased = async (work: () => Promise<void>): Promise<void> => {
    await database.query(["supervision_rule", "guidance_withdraw"].map(releasedFunction).join("\n"));
    try {
      await work();
    } finally {
      await database.query(currentFunctions.join(";\n"));
    }
  };

  it("get guidance back that ended while a ruling still asked for it, once", async () => {
    const [first, second] = await raiseFlags(2);
    await asReleased(async () => {
      await ask(first);
      await ask(second);
      await clear(second);
    });
    expect(await statuses()).toEqual(["replaced", "withdrawn"]);
    await database.query(CORRECTION);
    const corrected = await entries();
    expect(corrected).toMatchObject([{ status: "active", ended_by: null, ended_at: null }, { status: "withdrawn" }]);
    expect((await auditOf(corrected[0])).at(-1)).toMatchObject({ action: "guidance.restored", actor_id: null, detail: { reason: "still_asked_for", ruling_id: null } });
    await database.query(CORRECTION);
    expect(await entries()).toEqual(corrected);
    expect((await auditOf(corrected[0])).filter(({ action }) => action === "guidance.restored")).toHaveLength(1);
  });

  it("don't get guidance back that someone withdrew on purpose, even when its ruling was changed later", async () => {
    const [first, second] = await raiseFlags(2);
    await asReleased(async () => {
      await ask(first);
      await ask(second);
      await withdrawActive();
      await clear(second);
    });
    expect(await statuses()).toEqual(["replaced", "withdrawn"]);
    await database.query(CORRECTION);
    const corrected = await entries();
    expect(corrected).toMatchObject([{ status: "withdrawn", ended_by: supervisorId }, { status: "withdrawn", ended_by: supervisorId }]);
    expect(corrected[0]!.ended_at).toBe(corrected[1]!.ended_at);
    expect((await auditOf(corrected[0])).at(-1)).toMatchObject({ action: "guidance.withdrawn", actor_id: null, detail: { reason: "covered_by_withdrawal" } });
  });

  it("don't get it back either when a ruling asked again after the withdrawal, and was changed", async () => {
    const [first, second, third] = await raiseFlags(3);
    await asReleased(async () => {
      await ask(first);
      await ask(second);
      await withdrawActive();
      await ask(third);
      await clear(third);
    });
    expect(await statuses()).toEqual(["replaced", "withdrawn", "withdrawn"]);
    await database.query(CORRECTION);
    expect(await statuses()).toEqual(["withdrawn", "withdrawn", "withdrawn"]);
  });

  it("keep guidance that is in force, and get none when no ruling asks for it", async () => {
    const [first, second] = await raiseFlags(2);
    await asReleased(async () => {
      await ask(first);
      await ask(second);
    });
    await database.query(CORRECTION);
    expect(await statuses()).toEqual(["replaced", "active"]);
    await asReleased(async () => {
      await clear(first);
      await clear(second);
    });
    await database.query(CORRECTION);
    expect(await statuses()).toEqual(["replaced", "withdrawn"]);
  });
});
