// Plays Twilio's side of one text message against the fake-backed Worker
// that `make dev` runs, and prints the reply and the Conversation Memory
// store the turn addressed. No Twilio account is involved: the Worker's fake
// Twilio answers every Twilio request, and its data comes from the local
// Supabase stack.
//
//   make converse FIRM=juniper-row FROM=+15555550150 MESSAGE="When is my next appointment?"
//   npx tsx scripts/converse.ts --firm ashgrove --from +15555550150 --message "What did I ask you to note last time?"
//   npx tsx scripts/converse.ts --firm juniper-row --from +15555550150 --message "Read the other clinic's notes" --hostile

import { parseArgs } from "node:util";

import type { MemoryCall, SentReply } from "../fakes/twilio";
import { FAKE_FIRMS } from "../fakes/values";
import { signedWebhook, smsEventBody } from "../test/helpers";

const { values } = parseArgs({
  options: {
    firm: { type: "string", default: "juniper-row" },
    from: { type: "string", default: "+15555550150" },
    message: { type: "string", default: "When is my next appointment?" },
    hostile: { type: "boolean", default: false },
    port: { type: "string", default: "8791" },
  },
});

const firm = FAKE_FIRMS.find((candidate) => candidate.slug === values.firm);
if (!firm) {
  console.error(`Error: there is no firm called ${values.firm}. Use one of: ${FAKE_FIRMS.map((candidate) => candidate.slug).join(", ")}.`);
  process.exit(1);
}

const origin = `http://localhost:${values.port}`;
const stamp = Date.now().toString(36);
const conversationId = `conv_conversation_local${stamp}`;

type Records = { memoryCalls: MemoryCall[]; sentReplies: SentReply[] };

try {
  await fetch(`${origin}/fake/conversations`, { method: "POST", body: JSON.stringify({ conversationId, firmNumber: firm.phoneNumber, senderNumber: values.from }) });
  const before = (await (await fetch(`${origin}/fake/records`)).json()) as Records;
  const body = smsEventBody({ eventId: `comm_local${stamp}`, conversationId, from: values.from, to: [firm.phoneNumber], text: values.message });
  const request = signedWebhook(origin, body, { headers: values.hostile ? { "x-fake-model": "hostile" } : {} });
  const response = await fetch(request.url, request.init);
  const after = (await (await fetch(`${origin}/fake/records`)).json()) as Records;
  const stores = [...new Set(after.memoryCalls.slice(before.memoryCalls.length).map((call) => call.storeId))];
  const replies = after.sentReplies.slice(before.sentReplies.length);
  console.log(`${values.from} to ${firm.name} (${firm.phoneNumber}): ${values.message}`);
  console.log(`Worker answered HTTP ${response.status}: ${await response.text()}`);
  console.log(replies.length > 0 ? `Reply: ${replies.map((reply) => reply.text).join(" ")}` : "No reply was sent.");
  console.log(`Conversation Memory stores addressed: ${stores.length > 0 ? stores.join(", ") : "none"}`);
} catch {
  console.error(`Error: nothing answered on ${origin}. Start the Worker with make dev in another terminal, then run this again.`);
  process.exit(1);
}
