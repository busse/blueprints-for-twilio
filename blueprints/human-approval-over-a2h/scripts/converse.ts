// Plays one text message from the customer to the assistant, on this
// blueprint's local stack. It signs in as Quillfeather's agent account the
// way a platform blueprint's turn handler would, runs the assistant, and
// prints the reply. Nothing leaves the machine.
//
//   make converse MESSAGE="Could you come Saturday at 10am instead?"

import { createClient } from "@supabase/supabase-js";
import { parseArgs } from "node:util";

import { answerCustomer } from "../src/assistant";
import { LOCAL, stackOrExit } from "./local";

const { values } = parseArgs({ options: { from: { type: "string", default: LOCAL.customerPhone } } });
// From the environment, so quotes, dollar signs, and backticks arrive as typed.
const message = (process.env["MESSAGE_TEXT"] ?? "").trim();
if (!message) {
  console.error('Error: pass a message, for example make converse MESSAGE="Could you come Saturday at 10am instead?"');
  process.exit(1);
}

const stack = stackOrExit();
const agent = createClient(stack.apiUrl, stack.anonKey, { auth: { persistSession: false, autoRefreshToken: false } });
const { error } = await agent.auth.signInWithPassword({ email: LOCAL.agentEmail, password: LOCAL.agentPassword });
if (error) {
  console.error(`Error: the assistant's account could not sign in (${error.message}). Run make db-reset.`);
  process.exit(1);
}

const reply = await answerCustomer(agent, { from: values.from ?? LOCAL.customerPhone, message, timeZone: LOCAL.timeZone, now: new Date() });
console.log(`Customer:  ${message}`);
console.log(`Assistant: ${reply}`);
