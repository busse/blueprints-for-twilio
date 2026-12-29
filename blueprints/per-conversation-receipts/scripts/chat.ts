// A conversation on this machine, with a receipt at the end. You play the
// customer, Kimberly Tucker, texting Thistledown Piano Tuning about her
// Thursday tuning. The assistant is the local stand-in (local/assistant.ts),
// and the receipt is the real pattern: each text's usage is saved to the
// local D1 database as it happens, as it would be between two webhooks, and
// the last text prices the whole conversation under today's price list
// version and writes its receipt once.
//
//   make chat                                   type each message, and an empty line to stop
//   make conversation                           a scripted conversation that moves the tuning
//   npx tsx scripts/chat.ts --message "Is my tuning on?" --message "yes"

import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";

import { BUSINESS_NAME, CUSTOMER, MODEL_NAME, startAssistant } from "../local/assistant";
import { openDatabase } from "../local/database";
import { estimateCost, formatMicroUsd } from "../src/costs";
import { meterText } from "../src/open-conversations";
import type { Outcome } from "../src/outcomes";
import { priceListVersion } from "../src/prices";
import type { StoredReceipt } from "../src/receipts";

const { values } = parseArgs({ options: { message: { type: "string", multiple: true } } });
const scripted = values.message ?? null;

const assistant = startAssistant();
const conversation = { conversationId: `conv_conversation_local${Date.now().toString(36)}`, modelName: MODEL_NAME, startedAt: new Date() };
const { database, close } = await openDatabase({ persist: true });
const endingWith = (outcome: Outcome) => ({ appointmentId: CUSTOMER.appointmentId, outcome, endedAt: new Date() });
let texts = 0;
let receipt: StoredReceipt | null = null;

/** Answers one text and saves its usage. Returns whether the conversation has ended. */
const handle = async (message: string): Promise<boolean> => {
  if (scripted) console.log(`You: ${message}`);
  const { reply, count } = assistant.answer(message);
  receipt = await meterText(database, conversation, count, reply.outcome === null ? null : endingWith(reply.outcome));
  texts += 1;
  console.log(`${BUSINESS_NAME}: ${reply.text}`);
  return receipt !== null;
};

const printReceipt = ({ conversationId, outcome, usage, timing, recorded }: StoredReceipt): void => {
  console.log("");
  console.log(`Receipt for ${conversationId}`);
  console.log(`  Outcome: ${outcome}. Turns: ${timing.turns}. Model time: ${timing.modelMs} ms.`);
  for (const line of estimateCost(usage, priceListVersion(recorded.version)!).lines) {
    console.log(`  ${line.item.padEnd(36)}${String(line.quantity ?? "not measured").padStart(14)}${formatMicroUsd(line.costMicroUsd).padStart(12)}  ${line.status}`);
  }
  console.log(`  ${"Estimated total".padEnd(50)}${formatMicroUsd(recorded.totalMicroUsd).padStart(12)}  price list ${recorded.version}${recorded.partial ? ", partial" : ""}`);
  console.log("Every figure is an estimate at list prices on a synthetic conversation, from a stand-in model's made-up token counts.");
};

console.log(`You are ${CUSTOMER.name} (${CUSTOMER.phone}), texting ${BUSINESS_NAME}.${scripted ? "" : " Type a message, or an empty line to stop."}`);
try {
  if (scripted) {
    for (const message of scripted) if (await handle(message)) break;
  } else {
    // Reading lines, in place of asking questions, ends cleanly when input runs out.
    const input = createInterface({ input: process.stdin });
    process.stdout.write("You: ");
    for await (const line of input) {
      const message = line.trim();
      if (message === "" || (await handle(message))) break;
      process.stdout.write("You: ");
    }
    input.close();
  }
  // You stopped before the assistant ended the conversation, so it ends here with nothing more to count.
  if (texts > 0) receipt ??= await meterText(database, conversation, () => {}, endingWith("no_action"));
  if (receipt) printReceipt(receipt);
  else console.log("\nNo text was sent, so there's no receipt.");
} finally {
  await close();
}
