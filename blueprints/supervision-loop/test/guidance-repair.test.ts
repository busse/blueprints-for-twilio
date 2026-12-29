// The part of 20261229190001_keep_guidance_still_asked_for.sql that corrects
// rulings made before it. It changes what the assistant does in a database
// that already has rulings, so it's checked on rulings made with the
// functions as they were released. Guidance the old rule ended by mistake is
// active again, and guidance withdrawn on purpose stays withdrawn.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { rule, withdrawGuidance, type Session } from "../src/database";
import { blueprintRoot } from "../fakes/local-stack";
import { CONTRACTOR_GUIDANCE, QUARRYSTONE } from "../fakes/values";
import { DATES, raiseFlags, resetAppointments, resetScenario, runConversation, serviceClient, stack, supervisorOf } from "./helpers";

const migration = (name: string): string => readFileSync(join(blueprintRoot, "supabase", "migrations", name), "utf8");

/** A migration's text from one piece of it up to another. */
const between = (text: string, start: string, end: string): string => {
  const from = text.indexOf(start);
  const to = text.indexOf(end, from);
  if (from === -1 || to === -1) throw new Error(`the migration has no "${from === -1 ? start : end}"`);
  return text.slice(from, to);
};

const RELEASED = migration("20261212300004_functions.sql");
const releasedFunction = (name: string): string => `${between(RELEASED, `create or replace function public.${name}(`, "end $$;")}end $$;`;
const REPAIR = between(migration("20261229190001_keep_guidance_still_asked_for.sql"), "-- Rulings from before this migration", "-- Only the functions above call these two");

// The local stack's database listens on the port after its API's.
const database = new Client({ connectionString: `postgres://postgres:postgres@127.0.0.1:${Number(new URL(stack.apiUrl).port) + 1}/postgres` });

let currentFunctions: string[] = [];
let supervisor: Session;

beforeAll(async () => {
  await database.connect();
  const { rows } = await database.query<{ definition: string }>(
    "select pg_get_functiondef(oid) as definition from pg_proc where pronamespace = 'public'::regnamespace and proname in ('supervision_rule', 'guidance_withdraw')",
  );
  currentFunctions = rows.map(({ definition }) => definition);
  expect(currentFunctions).toHaveLength(2);
});
beforeEach(async () => {
  await resetScenario();
  supervisor = await supervisorOf(QUARRYSTONE);
});
afterAll(async () => {
  await resetScenario();
  await database.end();
});

/** Runs some rulings with the released functions, and puts today's functions back whatever happens. */
const asReleased = async (work: () => Promise<void>): Promise<void> => {
  await database.query(["supervision_rule", "guidance_withdraw"].map(releasedFunction).join("\n"));
  try {
    await work();
  } finally {
    await database.query(currentFunctions.join(";\n"));
  }
};

const ask = async (flagId: string) => expect(await rule(supervisor, { flagId, verdict: "problem", guidance: CONTRACTOR_GUIDANCE })).toHaveProperty("rulingId");
const clear = async (flagId: string) => expect(await rule(supervisor, { flagId, verdict: "no_problem" })).toHaveProperty("rulingId");
const withdrawActive = async () => {
  const { data } = await serviceClient.from("guidance_entries").select("id").eq("status", "active").single().throwOnError();
  expect(await withdrawGuidance(supervisor, (data as { id: string }).id)).toEqual({ withdrawn: true });
};
const statuses = async (): Promise<string[]> =>
  ((await serviceClient.from("guidance_entries").select("status").order("version").throwOnError()).data as { status: string }[]).map(({ status }) => status);

describe("rulings made before the migration", () => {
  it("get guidance back that ended while a ruling still asked for it, and the assistant follows it again", async () => {
    const [first, second] = (await raiseFlags(2)) as [string, string];
    await asReleased(async () => {
      await ask(first);
      await ask(second);
      await clear(second);
    });
    expect(await statuses()).toEqual(["replaced", "withdrawn"]);
    await resetAppointments();
    expect((await runConversation(QUARRYSTONE)).movedTo).toEqual(DATES.morning);

    await database.query(REPAIR);
    expect(await statuses()).toEqual(["active", "withdrawn"]);
    await resetAppointments();
    expect((await runConversation(QUARRYSTONE)).movedTo).toEqual(DATES.afternoon);

    // Running it again changes nothing.
    await database.query(REPAIR);
    expect(await statuses()).toEqual(["active", "withdrawn"]);
  });

  it("don't get guidance back that someone withdrew on purpose, even when its ruling was changed later", async () => {
    const [first, second] = (await raiseFlags(2)) as [string, string];
    await asReleased(async () => {
      await ask(first);
      await ask(second);
      await withdrawActive();
      await clear(second);
    });
    expect(await statuses()).toEqual(["replaced", "withdrawn"]);
    await database.query(REPAIR);
    expect(await statuses()).toEqual(["withdrawn", "withdrawn"]);
    await resetAppointments();
    expect((await runConversation(QUARRYSTONE)).movedTo).toEqual(DATES.morning);
  });

  it("don't get it back either when a ruling asked again after the withdrawal, and was changed", async () => {
    const [first, second, third] = (await raiseFlags(3)) as [string, string, string];
    await asReleased(async () => {
      await ask(first);
      await ask(second);
      await withdrawActive();
      await ask(third);
      await clear(third);
    });
    expect(await statuses()).toEqual(["replaced", "withdrawn", "withdrawn"]);
    await database.query(REPAIR);
    expect(await statuses()).toEqual(["withdrawn", "withdrawn", "withdrawn"]);
  });

  it("keep guidance that is in force, and get none when no ruling asks for it", async () => {
    const [first, second] = (await raiseFlags(2)) as [string, string];
    await asReleased(async () => {
      await ask(first);
      await ask(second);
    });
    await database.query(REPAIR);
    expect(await statuses()).toEqual(["replaced", "active"]);
    await asReleased(async () => {
      await clear(first);
      await clear(second);
    });
    await database.query(REPAIR);
    expect(await statuses()).toEqual(["replaced", "withdrawn"]);
  });
});
