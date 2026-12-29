// The meter between two texts. Each text usually arrives as its own webhook,
// so its usage is added to figures saved in D1, and the last text turns them
// into the receipt.
//
// Two texts from one customer can overlap. Both then read the same figures,
// and the slower save would erase what the faster one added. So a save names
// the version it read and changes nothing if that version is gone. The text
// is then counted again on the latest figures. The model is never called
// again, since `count` only adds usage that's already known.
//
// The receipt is written and the saved figures are removed in one D1 batch,
// which is one transaction: both happen or neither does.

import { checkUsage } from "./costs";
import { firstFigures, restoreMeter, type Meter, type MeterOptions, type RunningFigures } from "./meter";
import type { Outcome } from "./outcomes";
import { prepareReceipt, type StoredReceipt } from "./receipts";

export type OpenConversation = MeterOptions & {
  conversationId: string;
  modelName: string;
  startedAt: Date;
  /** "unknown" when the conversation was already open before you began to meter it. Its receipt is then partial. */
  earlierUsage?: "none" | "unknown";
};

export type Ending = { appointmentId: string | null; outcome: Outcome; endedAt: Date };

/** Each lost try means another text was saved, so only a burst of overlapping texts comes near this. */
const MAX_TRIES = 20;

/** Refuses a bad figure before it's saved, since every later text would then fail on it. */
const checkedFigures = (figures: RunningFigures): RunningFigures => {
  checkUsage(figures);
  if (!Number.isSafeInteger(figures.modelMs) || figures.modelMs < 0) throw new Error("modelMs must be a whole number of 0 or more");
  return figures;
};

/**
 * Adds one text's usage to its conversation and saves it. Given an ending, it
 * also writes the receipt and returns it. `count` can run more than once, so
 * it should only call the meter it's given, and it must not be async. The
 * start time and `earlierUsage` count on the first text only. Pass
 * `usesConversationOrchestrator` the same way on every text. To end a
 * conversation that went quiet, pass a `count` that adds nothing.
 */
export const meterText = async (database: D1Database, conversation: OpenConversation, count: (meter: Meter) => void, ending: Ending | null = null): Promise<StoredReceipt | null> => {
  const { conversationId } = conversation;
  for (let tries = 0; tries < MAX_TRIES; tries += 1) {
    const saved = await database.prepare("SELECT version, figures FROM open_conversations WHERE conversation_id = ?").bind(conversationId).first<{ version: number; figures: string }>();
    if (!saved && (await database.prepare("SELECT 1 FROM receipts WHERE conversation_id = ?").bind(conversationId).first())) {
      throw new Error("this conversation already has its receipt, so start a new conversation with a new id");
    }
    const earlier = saved ? checkedFigures(JSON.parse(saved.figures) as RunningFigures) : firstFigures(conversation);
    if (earlier.modelName !== conversation.modelName) throw new Error(`this conversation is metered as ${earlier.modelName}, and a receipt prices one model`);
    const meter = restoreMeter(earlier, conversation);
    count(meter);
    const figures = checkedFigures(meter.figures());

    if (ending) {
      const metered = meter.finish(ending.endedAt);
      if (metered.timing.turns === 0) throw new Error("no text has been counted in this conversation, so it can't have a receipt");
      const unchanged = saved
        ? { sql: "EXISTS (SELECT 1 FROM open_conversations WHERE conversation_id = ? AND version = ?)", values: [conversationId, saved.version] }
        : { sql: "NOT EXISTS (SELECT 1 FROM open_conversations WHERE conversation_id = ?) AND NOT EXISTS (SELECT 1 FROM receipts WHERE conversation_id = ?)", values: [conversationId, conversationId] };
      const { receipt, statement } = prepareReceipt(database, { conversationId, appointmentId: ending.appointmentId, outcome: ending.outcome, metered }, unchanged);
      const [written] = await database.batch([statement, database.prepare("DELETE FROM open_conversations WHERE conversation_id = ? AND version = ?").bind(conversationId, saved?.version ?? 0)]);
      if (written && written.meta.changes > 0) return receipt;
      continue;
    }

    const save = saved
      ? database.prepare("UPDATE open_conversations SET figures = ?, version = version + 1 WHERE conversation_id = ? AND version = ?").bind(JSON.stringify(figures), conversationId, saved.version)
      : database
          .prepare("INSERT INTO open_conversations (conversation_id, version, figures) SELECT ?, 1, ? WHERE NOT EXISTS (SELECT 1 FROM receipts WHERE conversation_id = ?) ON CONFLICT DO NOTHING")
          .bind(conversationId, JSON.stringify(figures), conversationId);
    if ((await save.run()).meta.changes > 0) return null;
  }
  throw new Error(`the conversation changed ${MAX_TRIES} times while this text was being counted`);
};
