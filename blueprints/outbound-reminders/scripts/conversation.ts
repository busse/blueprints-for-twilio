// Plays Twilio's side of one reminder call against the fake-backed Worker
// that `make dev` runs, and prints the conversation. No Twilio account is
// involved: the Worker's fake Twilio answers every Twilio request, and its
// data comes from the local Supabase stack.
//
// 1. Starts the data again from the seed, with the business moved to a time
//    zone where it's daytime now, since the contact hours are real.
// 2. Fires the Worker's cron, which places the reminder calls with the fake.
// 3. Answers Becky Turner's call the way Twilio would: the signed request
//    with AnsweredBy, then the Twilio Conversation Relay socket.
// 4. Says each of the scenario's lines and prints each reply, then the
//    database's record of the call.
//
//   make conversation                     Becky moves her visit (the default)
//   make conversation SCENARIO=confirm    She keeps it
//   make conversation SCENARIO=someone-else, SCENARIO=stop, or SCENARIO=voicemail

import { parseArgs } from "node:util";

import type { PlacedCall } from "../fakes/twilio";
import { BUSINESS_NUMBER, CUSTOMERS, FAKE_ACCOUNT_SID } from "../fakes/values";
import { localStack, outboundCallFields, resetToDaytime, signedForm, table } from "../test/helpers";

const SCENARIOS: Record<string, readonly string[]> = {
  reschedule: ["Yes, this is Becky.", "No, could we move it to another day?", "The second one."],
  confirm: ["Speaking.", "Yes, that works."],
  "someone-else": ["This is her husband. What's it about?"],
  stop: ["Please stop calling me."],
  voicemail: [],
};

const { values } = parseArgs({ options: { scenario: { type: "string", default: "reschedule" }, port: { type: "string", default: "8792" } } });
const lines = SCENARIOS[values.scenario];
if (!lines) {
  console.error(`Error: there is no scenario called ${values.scenario}. Use one of: ${Object.keys(SCENARIOS).join(", ")}.`);
  process.exit(1);
}
const origin = `http://localhost:${values.port}`;

const fail = (message: string): never => {
  console.error(`Error: ${message}`);
  process.exit(1);
};

const stack = (() => {
  try {
    return localStack();
  } catch (error) {
    return fail(error instanceof Error ? error.message : "the local stack isn't running");
  }
})();
const zone = await resetToDaytime(stack);
console.log(`Seeded the local data and moved Ottersby Boiler Service to ${zone}, where it's daytime now.`);

type Records = { placedCalls: PlacedCall[] };
const records = async (): Promise<Records> => (await (await fetch(`${origin}/fake/records`)).json()) as Records;

let before: number;
try {
  before = (await records()).placedCalls.length;
} catch {
  fail(`nothing answered on ${origin}. Start the Worker with make dev in another terminal, then run this again.`);
}
await fetch(`${origin}/__scheduled?cron=${encodeURIComponent("* * * * *")}`);
const placed = (await records()).placedCalls.slice(before!);
console.log(`The reminders job asked Twilio to place ${placed.length} call(s), to ${placed.map((call) => call.form["To"]).join(" and ") || "nobody"}.`);
const call = placed.find((candidate) => candidate.form["To"] === CUSTOMERS.becky.phone) ?? fail("no call was placed to Becky Turner.");
const reminderId = new URL(call.form["Url"] ?? "").searchParams.get("reminder") ?? "";

const answeredBy = values.scenario === "voicemail" ? "machine_end_beep" : "human";
const request = signedForm(origin, `/twiml/outbound?reminder=${reminderId}`, outboundCallFields(call.callSid, CUSTOMERS.becky.phone, { AnsweredBy: answeredBy }));
const twiml = await (await fetch(request.url, request.init)).text();

const decode = (text: string) => text.replace(/&amp;/g, "&").replace(/&apos;/g, "'").replace(/&quot;/g, '"');
const greeting = /welcomeGreeting="([^"]+)"/.exec(twiml)?.[1];
const spoken = /<Say>([^<]+)<\/Say>/.exec(twiml)?.[1];

if (greeting) {
  console.log(`\nAssistant: ${decode(greeting)}`);
  const socketUrl = new URL(decode(/<ConversationRelay[^>]* url="([^"]+)"/.exec(twiml)?.[1] ?? ""));
  const customParameters = Object.fromEntries([...twiml.matchAll(/<Parameter name="([^"]+)" value="([^"]+)"\/>/g)].map((match) => [match[1] ?? "", match[2] ?? ""]));
  const socket = new WebSocket(`ws://localhost:${values.port}/ws${socketUrl.search}`);
  const received: { type?: string; token?: string; last?: boolean }[] = [];
  socket.addEventListener("message", (event) => received.push(JSON.parse(String(event.data))));
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve);
    socket.addEventListener("error", reject);
  });
  socket.send(JSON.stringify({ type: "setup", sessionId: `VX${"0".repeat(32)}`, accountSid: FAKE_ACCOUNT_SID, callSid: call.callSid, from: BUSINESS_NUMBER, to: CUSTOMERS.becky.phone, direction: "outbound-api", callType: "PSTN", callStatus: "IN-PROGRESS", customParameters }));
  let lastReply = "";
  for (const line of lines) {
    const from = received.length;
    // She answers on the last word of each line, so the call knows she heard it.
    if (lastReply) socket.send(JSON.stringify({ type: "interrupt", utteranceUntilInterrupt: lastReply, durationUntilInterruptMs: 400 }));
    console.log(`Customer:  ${line}`);
    socket.send(JSON.stringify({ type: "prompt", voicePrompt: line, lang: "en-US", last: true }));
    for (let waited = 0; waited < 10_000 && !received.slice(from).some((message) => message.type === "text" && message.last); waited += 50) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await new Promise((resolve) => setTimeout(resolve, 600));
    const since = received.slice(from);
    lastReply = since.filter((message) => message.type === "text").map((message) => message.token ?? "").join("").trim();
    console.log(`Assistant: ${lastReply}`);
    if (since.some((message) => message.type === "end")) {
      console.log("(The assistant ended the call.)");
      break;
    }
  }
  socket.close(1000, "done");
} else {
  console.log(`\nTwilio would say, then hang up: ${spoken ? decode(spoken) : "(nothing)"}`);
}

const attempt = (await table(stack).select(`reminder_attempts?select=outcome&reminder_id=eq.${reminderId}&order=attempt.desc&limit=1`))[0];
const reminder = (await table(stack).select(`reminders?select=status,reason&id=eq.${reminderId}`))[0];
const consent = (await table(stack).select("contact_consents?select=status&channel=eq.voice&customer_id=eq.a0000000-0000-4000-8000-000000000174"))[0];
const visit = (await table(stack).select("appointments?select=starts_at,status&id=eq.b0000000-0000-4000-8000-000000000174"))[0];
console.log(`\nIn the database: call outcome ${attempt?.["outcome"] ?? "none"}, reminder ${reminder?.["status"]}${reminder?.["reason"] ? ` (${reminder["reason"]})` : ""}, consent to calls ${consent?.["status"]}, visit ${visit?.["status"]} at ${visit?.["starts_at"]}.`);
