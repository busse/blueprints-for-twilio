// A conversation on this machine, with a receipt at the end. You play the
// customer, Marguerite Ellery, texting Thistledown Piano Tuning about her
// Thursday tuning. The assistant is the local stand-in (local/assistant.ts),
// and the receipt is the real pattern: metered as the conversation happens,
// priced under today's price list version, and written once to the local
// D1 database.
//
//   make chat                                   type each message, and an empty line to stop
//   make conversation                           a scripted conversation that moves the tuning
//   npx tsx scripts/chat.ts --message "Is my tuning on?" --message "yes"

import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";

import { BUSINESS_NAME, CUSTOMER, startConversation } from "../local/assistant";
import { openDatabase } from "../local/database";
import { estimateCost, formatMicroUsd } from "../src/costs";
import { priceListVersion } from "../src/prices";
import { recordReceipt } from "../src/receipts";

const { values } = parseArgs({ options: { message: { type: "string", multiple: true } } });
const scripted = values.message ?? null;

const conversation = startConversation(new Date());
const conversationId = `conv_conversation_local${Date.now().toString(36)}`;
console.log(`You are ${CUSTOMER.name} (${CUSTOMER.phone}), texting ${BUSINESS_NAME}.${scripted ? "" : " Type a message, or an empty line to stop."}`);

const handle = (message: string): boolean => {
  if (scripted) console.log(`You: ${message}`);
  const reply = conversation.send(message);
  console.log(`${BUSINESS_NAME}: ${reply.text}`);
  return reply.outcome !== null;
};

if (scripted) {
  for (const message of scripted) if (handle(message)) break;
} else {
  // Reading lines, in place of asking questions, ends cleanly when input runs out.
  const input = createInterface({ input: process.stdin });
  process.stdout.write("You: ");
  for await (const line of input) {
    const message = line.trim();
    if (message === "" || handle(message)) break;
    process.stdout.write("You: ");
  }
  input.close();
}

const { outcome, metered } = conversation.finish(new Date());
const { database, close } = await openDatabase({ persist: true });
try {
  const receipt = await recordReceipt(database, { conversationId, appointmentId: CUSTOMER.appointmentId, outcome, metered });
  const lines = estimateCost(receipt.usage, priceListVersion(receipt.recorded.version)!).lines;
  console.log("");
  console.log(`Receipt for ${conversationId}`);
  console.log(`  Outcome: ${outcome}. Turns: ${metered.timing.turns}. Model time: ${metered.timing.modelMs} ms.`);
  for (const line of lines) {
    console.log(`  ${line.item.padEnd(36)}${String(line.quantity ?? "not measured").padStart(14)}${formatMicroUsd(line.costMicroUsd).padStart(12)}  ${line.status}`);
  }
  console.log(`  ${"Estimated total".padEnd(50)}${formatMicroUsd(receipt.recorded.totalMicroUsd).padStart(12)}  price list ${receipt.recorded.version}${receipt.recorded.partial ? ", partial" : ""}`);
  console.log("Every figure is an estimate at list prices on a synthetic conversation, from a stand-in model's made-up token counts.");
} finally {
  await close();
}
