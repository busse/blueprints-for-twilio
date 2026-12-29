// Updating a database that already holds receipts: one made by version 0.1.0,
// whose first migration refused an unknown figure in three columns.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { blueprintRoot, statementsOf } from "../local/database";
import { firstFigures, restoreMeter } from "../src/meter";
import { readReceipts, recordReceipt } from "../src/receipts";

const migration = (name: string): string => readFileSync(join(blueprintRoot, "migrations", name), "utf8");
/** 0001_receipts.sql as 0.1.0 had it. */
const FIRST_IN_0_1_0 = migration("0001_receipts.sql").replace(/^(  (?:input_tokens|output_tokens|outbound_segments) +INTEGER) CHECK/gm, "$1 NOT NULL CHECK");
const PERIOD = { fromInclusive: "2026-12-11T00:00:00.000Z", toExclusive: "2026-12-12T00:00:00.000Z" };
const conversation = (conversationId: string, earlierUsage: "none" | "unknown") => ({
  conversationId,
  appointmentId: null,
  outcome: "no_action" as const,
  metered: (() => {
    const meter = restoreMeter(firstFigures({ modelName: "claude-haiku-4-5", startedAt: new Date("2026-12-11T14:00:00Z"), earlierUsage }));
    meter.inboundText("Hello?");
    meter.outboundText("Hello.");
    return meter.finish(new Date("2026-12-11T14:02:00Z"));
  })(),
});

describe("updating a database from 0.1.0", () => {
  const miniflare = new Miniflare(
    convertV4MiniflareOptions({ modules: true, compatibilityDate: "2026-07-01", script: "export default { fetch: () => new Response(null, { status: 404 }) };", d1Databases: { RECEIPTS: "receipts-update" } }),
  );
  let database: D1Database;
  const apply = (sql: string) => database.batch(statementsOf(sql).map((statement) => database.prepare(statement)));
  beforeAll(async () => {
    database = (await miniflare.getD1Database("RECEIPTS")) as unknown as D1Database;
    await apply(FIRST_IN_0_1_0);
  });
  afterAll(() => miniflare.dispose());

  it("keeps every receipt, then accepts an unknown figure and still refuses changes", async () => {
    await recordReceipt(database, conversation("before", "none"));
    await expect(recordReceipt(database, conversation("open-at-the-switch", "unknown"))).rejects.toThrow("NOT NULL");
    const kept = await readReceipts(database, PERIOD);
    expect(kept).toHaveLength(1);

    await apply(migration("0002_open_conversations.sql"));
    await apply(migration("0003_unknown_figures.sql"));
    expect(await readReceipts(database, PERIOD)).toEqual(kept);

    await recordReceipt(database, conversation("open-at-the-switch", "unknown"));
    expect((await readReceipts(database, PERIOD)).find(({ conversationId }) => conversationId === "open-at-the-switch")?.usage.inputTokens).toBeNull();
    await expect(database.prepare("UPDATE receipts SET turns = 9").run()).rejects.toThrow("never changed");
    await expect(database.prepare("DELETE FROM receipts").run()).rejects.toThrow("never deleted");
    await expect(recordReceipt(database, conversation("before", "none"))).rejects.toThrow("already written");
  });

  it("leaves the same table that a new database gets", async () => {
    const tableIn = (sql: string): string | undefined => /CREATE TABLE \w+ (\([\s\S]*?\) WITHOUT ROWID)/.exec(sql)?.[1];
    expect(tableIn(migration("0003_unknown_figures.sql"))).toBe(tableIn(migration("0001_receipts.sql")));
  });
});
