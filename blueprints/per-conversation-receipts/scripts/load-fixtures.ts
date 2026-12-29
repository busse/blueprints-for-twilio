// Writes the five recorded conversations in fixtures/recorded-conversations.json
// to the local D1 database as receipts, so `make report` and
// `make usage-report FROM=2026-12-11 TO=2026-12-11` have the claim test's
// data to show. A conversation that already has a receipt is skipped, since
// a receipt is written once.

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { blueprintRoot, openDatabase } from "../local/database";
import type { ConversationUsage } from "../src/costs";
import type { ConversationTiming } from "../src/meter";
import type { Outcome } from "../src/outcomes";
import { recordReceipt } from "../src/receipts";

type Recorded = { conversationId: string; appointmentId: string | null; outcome: Outcome; timing: ConversationTiming; usage: ConversationUsage };

const fixture = JSON.parse(readFileSync(join(blueprintRoot, "fixtures/recorded-conversations.json"), "utf8")) as { conversations: Recorded[] };
const { database, close } = await openDatabase({ persist: true });
try {
  let written = 0;
  for (const conversation of fixture.conversations) {
    const existing = await database.prepare("SELECT 1 FROM receipts WHERE conversation_id = ?").bind(conversation.conversationId).first();
    if (existing) continue;
    await recordReceipt(database, { conversationId: conversation.conversationId, appointmentId: conversation.appointmentId, outcome: conversation.outcome, metered: { usage: conversation.usage, timing: conversation.timing } });
    written += 1;
  }
  console.log(`Wrote ${written} receipts from the recorded conversations. ${fixture.conversations.length - written} already had one.`);
} finally {
  await close();
}
