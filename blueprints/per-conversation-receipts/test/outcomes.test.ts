// The outcomes are listed twice: in src/outcomes.ts, and in the receipts
// table's rule. This fails when the two lists differ. It names no outcome and
// no date of its own, so you can copy it whole.
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { openDatabase } from "../local/database";
import { firstFigures, restoreMeter } from "../src/meter";
import { OUTCOMES, type Outcome } from "../src/outcomes";
import { PRICE_LIST_VERSIONS } from "../src/prices";
import { recordReceipt } from "../src/receipts";

const at = new Date(`${PRICE_LIST_VERSIONS.at(-1)!.effectiveFrom}T12:00:00Z`);

let database: D1Database;
let close: () => Promise<void>;
beforeAll(async () => {
  ({ database, close } = await openDatabase({ persist: false }));
});
afterAll(async () => {
  await close?.();
});

const record = (outcome: Outcome) => {
  const meter = restoreMeter(firstFigures({ modelName: "any-model", startedAt: at }));
  meter.inboundText("Hello?");
  return recordReceipt(database, { conversationId: `conv_${outcome}`, appointmentId: "one", outcome, metered: meter.finish(at) });
};

describe("the outcomes", () => {
  it("are the same in the code and in the receipts table", async () => {
    for (const outcome of OUTCOMES) expect((await record(outcome)).outcome).toBe(outcome);
    const table = await database.prepare("SELECT sql FROM sqlite_schema WHERE name = 'receipts'").first<{ sql: string }>();
    const allowed = /outcome IN \(([^)]*)\)/.exec(table!.sql)![1]!.split(",").map((name) => name.trim().replaceAll("'", ""));
    expect(allowed.sort()).toEqual([...OUTCOMES].sort());
  });
});
