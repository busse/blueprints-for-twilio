// The meter between two texts, against a real D1 database: figures saved
// after each text, overlapping texts, and the receipt at the end.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { CUSTOMER, MODEL_NAME, startAssistant } from "../local/assistant";
import { openDatabase } from "../local/database";
import { estimateCost } from "../src/costs";
import { createMeter, restoreMeter, type Meter } from "../src/meter";
import { meterText, type Ending } from "../src/open-conversations";
import type { Outcome } from "../src/outcomes";
import { priceListVersion } from "../src/prices";
import { readReceipts } from "../src/receipts";

const STARTED_AT = new Date("2026-12-11T14:00:00Z");
const ENDED_AT = new Date("2026-12-11T14:02:00Z");
const PERIOD = { fromInclusive: "2026-12-11T00:00:00.000Z", toExclusive: "2026-12-12T00:00:00.000Z" };
const named = (conversationId: string) => ({ conversationId, modelName: MODEL_NAME, startedAt: STARTED_AT });
const endingWith = (outcome: Outcome): Ending => ({ appointmentId: CUSTOMER.appointmentId, outcome, endedAt: ENDED_AT });

/** One short text and its reply: 1 segment each way, 100 input tokens, and 10 output tokens. */
const oneText = (meter: Meter): void => {
  meter.inboundText("Hello?");
  meter.modelCall({ input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, 300);
  meter.outboundText("Hello.");
};

let database: D1Database;
let close: () => Promise<void>;
beforeAll(async () => {
  ({ database, close } = await openDatabase({ persist: false }));
});
afterAll(async () => {
  await close?.();
});

const savedRow = (conversationId: string) => database.prepare("SELECT version, figures FROM open_conversations WHERE conversation_id = ?").bind(conversationId).first<{ version: number; figures: string }>();
const receiptOf = async (conversationId: string) => (await readReceipts(database, PERIOD)).find((receipt) => receipt.conversationId === conversationId);

/** The same database, except that `overlap` runs to its end right after the first query that starts with `afterQuery`. */
const withOverlap = (overlap: () => Promise<unknown>, afterQuery = "SELECT version, figures"): D1Database => {
  let hasRun = false;
  return {
    prepare: (sql: string) => {
      const statement = database.prepare(sql);
      if (hasRun || !sql.startsWith(afterQuery)) return statement;
      return {
        bind: (...values: unknown[]) => ({
          first: async () => {
            const row = await statement.bind(...values).first();
            hasRun = true;
            await overlap();
            return row;
          },
        }),
      };
    },
    batch: (statements: D1PreparedStatement[]) => database.batch(statements),
  } as unknown as D1Database;
};

describe("the meter between texts", () => {
  it("gives the same receipt across separate requests as in one run", async () => {
    const directory = mkdtempSync(join(tmpdir(), "receipts-"));
    try {
      const assistant = startAssistant();
      let receipt = null;
      // The database is closed and opened again for each text, so nothing is carried in memory but the assistant's own replies.
      for (const message of ["Hi, is my tuning still on?", "Could we move it to Friday?", "yes"]) {
        const opened = await openDatabase({ persist: true, directory });
        const { reply, count } = assistant.answer(message);
        receipt = await meterText(opened.database, named("conv_separate"), count, reply.outcome ? endingWith(reply.outcome) : null);
        await opened.close();
      }
      // The figure test/demonstration.test.ts works out by hand for this conversation in one run.
      expect(receipt).toMatchObject({ outcome: "rescheduled", timing: { turns: 3, modelMs: 1_050 }, recorded: { version: "2026-12-11", totalMicroUsd: 57_148, partial: false } });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }, 30_000);

  it("keeps an unknown figure unknown after it's saved, whatever is added to it", () => {
    const meter = createMeter({ modelName: MODEL_NAME, startedAt: STARTED_AT });
    meter.inboundText(null);
    meter.modelCall({ input_tokens: 100, output_tokens: 10 }, 300);
    const restored = restoreMeter(JSON.parse(JSON.stringify(meter.figures())));
    oneText(restored);
    expect(restored.figures()).toMatchObject({ inboundSegments: null, orchestratorCharacters: null, cacheReadTokens: null, cacheWriteTokens: null, inputTokens: 200, outputTokens: 20, turns: 2 });
  });

  it("loses no usage when one text is saved while another is being counted", async () => {
    await meterText(database, named("conv_overlap"), oneText);
    await meterText(withOverlap(() => meterText(database, named("conv_overlap"), oneText)), named("conv_overlap"), oneText);
    const row = await savedRow("conv_overlap");
    expect(JSON.parse(row!.figures)).toMatchObject({ turns: 3, inputTokens: 300, outputTokens: 30, inboundSegments: 3, outboundSegments: 3, modelMs: 900 });
  });

  it("loses no usage when two first texts overlap", async () => {
    await meterText(withOverlap(() => meterText(database, named("conv_first"), oneText)), named("conv_first"), oneText);
    expect(JSON.parse((await savedRow("conv_first"))!.figures)).toMatchObject({ turns: 2, inputTokens: 200 });
  });

  it("loses no usage in a burst of texts", async () => {
    await Promise.all(Array.from({ length: 8 }, () => meterText(database, named("conv_burst"), oneText)));
    expect(JSON.parse((await savedRow("conv_burst"))!.figures)).toMatchObject({ turns: 8, inputTokens: 800 });
  });

  it("puts a text that overlaps the last one on the receipt when it's saved first", async () => {
    await meterText(database, named("conv_last"), oneText);
    const receipt = await meterText(withOverlap(() => meterText(database, named("conv_last"), oneText)), named("conv_last"), oneText, endingWith("confirmed"));
    expect(receipt).toMatchObject({ timing: { turns: 3 }, usage: { inputTokens: 300 } });
    expect(await receiptOf("conv_last")).toEqual(receipt);
    expect(await savedRow("conv_last")).toBeNull();
  });

  it("refuses a text that's counted after the receipt is written", async () => {
    const late = named("conv_late");
    await meterText(database, late, oneText);
    await expect(meterText(withOverlap(() => meterText(database, late, oneText, endingWith("confirmed"))), late, oneText)).rejects.toThrow("already has its receipt");
    await expect(meterText(database, late, oneText)).rejects.toThrow("already has its receipt");
    expect((await receiptOf("conv_late"))!.timing.turns).toBe(2);
    expect(await savedRow("conv_late")).toBeNull();
  });

  it("changes nothing when the receipt can't be saved", async () => {
    await meterText(database, named("conv_refused"), oneText);
    const before = await savedRow("conv_refused");
    // The table's CHECK refuses the outcome, so the whole batch is undone.
    await expect(meterText(database, named("conv_refused"), oneText, endingWith("unheard_of" as Outcome))).rejects.toThrow();
    expect(await savedRow("conv_refused")).toEqual(before);
    expect(await receiptOf("conv_refused")).toBeUndefined();
  });

  it("writes no receipt when the saved figures can't be removed", async () => {
    await meterText(database, named("conv_kept"), oneText);
    const before = await savedRow("conv_kept");
    await database.prepare("CREATE TRIGGER refuse_removal BEFORE DELETE ON open_conversations BEGIN SELECT RAISE(ABORT, 'removal refused'); END").run();
    try {
      await expect(meterText(database, named("conv_kept"), oneText, endingWith("confirmed"))).rejects.toThrow("removal refused");
    } finally {
      await database.prepare("DROP TRIGGER refuse_removal").run();
    }
    expect(await receiptOf("conv_kept")).toBeUndefined();
    expect(await savedRow("conv_kept")).toEqual(before);
  });

  it("refuses a first text, last or not, when an overlapping one has ended the conversation", async () => {
    for (const [conversationId, ending] of [["conv_ended_by_other", null], ["conv_ended_twice", endingWith("confirmed")]] as const) {
      const whole = () => meterText(database, named(conversationId), oneText, endingWith("confirmed"));
      // The overlap runs after the read of saved figures, and the receipt check that follows finds the receipt.
      await expect(meterText(withOverlap(whole), named(conversationId), oneText, ending)).rejects.toThrow("already has its receipt");
      // And here it runs after both reads, so only the write itself can refuse.
      const later = `${conversationId}_later`;
      const wholeLater = () => meterText(database, named(later), oneText, endingWith("confirmed"));
      await expect(meterText(withOverlap(wholeLater, "SELECT 1 FROM receipts"), named(later), oneText, ending)).rejects.toThrow("already has its receipt");
      expect((await receiptOf(later))!.timing.turns).toBe(1);
      expect(await savedRow(later)).toBeNull();
    }
  });

  it("keeps the start time of the first text", async () => {
    await meterText(database, named("conv_start"), oneText);
    const later = { ...named("conv_start"), startedAt: new Date("2026-12-11T14:01:00Z") };
    expect((await meterText(database, later, oneText, endingWith("confirmed")))!.timing.startedAt).toBe(STARTED_AT.toISOString());
  });

  it("refuses a second model, and a figure that isn't a whole number, and saves neither", async () => {
    await meterText(database, named("conv_checked"), oneText);
    const before = await savedRow("conv_checked");
    await expect(meterText(database, { ...named("conv_checked"), modelName: "claude-opus-5-6" }, oneText)).rejects.toThrow("a receipt prices one model");
    await expect(meterText(database, named("conv_checked"), (meter) => meter.modelCall({ input_tokens: 1.5, output_tokens: 1 }, 300))).rejects.toThrow("inputTokens must be a whole number");
    await expect(meterText(database, named("conv_checked"), (meter) => meter.modelCall({ input_tokens: 1, output_tokens: 1 }, Number.NaN))).rejects.toThrow("modelMs must be a whole number");
    expect(await savedRow("conv_checked")).toEqual(before);
  });

  it("gives a conversation that was already open a partial receipt, with nothing priced as 0", async () => {
    const receipt = (await meterText(database, { ...named("conv_already_open"), earlierUsage: "unknown" }, oneText, endingWith("confirmed")))!;
    expect(receipt.recorded).toEqual({ version: "2026-12-11", totalMicroUsd: 0, partial: true });
    expect(estimateCost(receipt.usage, priceListVersion("2026-12-11")!).lines.map((line) => line.status)).toEqual(Array(8).fill("not_measured"));
    expect(await receiptOf("conv_already_open")).toEqual(receipt);
  });

  it("charges nothing for Conversation Orchestrator, and stays complete, in a project that doesn't use it", async () => {
    const without = { ...named("conv_without_orchestrator"), usesConversationOrchestrator: false };
    await meterText(database, without, oneText);
    const receipt = (await meterText(database, without, oneText, endingWith("confirmed")))!;
    expect(receipt.usage.orchestratorCharacters).toBe(0);
    // 200 input tokens = 20, 20 output tokens = 10, and 2 segments each way = 33,200.
    expect(receipt.recorded).toEqual({ version: "2026-12-11", totalMicroUsd: 33_230, partial: false });
  });

  it("ends a quiet conversation with nothing more to count, and refuses one with no texts", async () => {
    await meterText(database, named("conv_quiet"), oneText);
    expect(await meterText(database, named("conv_quiet"), () => {}, endingWith("no_action"))).toMatchObject({ outcome: "no_action", timing: { turns: 1 } });
    await expect(meterText(database, named("conv_empty"), () => {}, endingWith("no_action"))).rejects.toThrow("no text has been counted");
  });

  it("keeps message text and phone numbers out of the saved figures", async () => {
    await meterText(database, named("conv_private"), (meter) => meter.inboundText(`Call ${CUSTOMER.phone}`));
    const { figures } = (await savedRow("conv_private"))!;
    expect(figures).not.toContain("Call");
    expect(figures).not.toContain(CUSTOMER.phone);
  });
});
