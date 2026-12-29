// Plays Twilio Conversation Intelligence for the last conversation: builds
// the two operators' results from what really happened, signs the body the
// way Twilio signs a webhook, and posts it to the Worker that make dev runs.
//
//   make operator-results
//   make operator-results PORT=8794

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

import type { Slot } from "../src/guidance";
import { blueprintRoot } from "../fakes/local-stack";
import { fakeOperatorResults, signedIntelligenceRequest } from "../fakes/operator-results";
import { CONTRACTOR_WINDOWS, firmBySlug, LOCAL_WORKER_PORT } from "../fakes/values";

const { values } = parseArgs({ options: { port: { type: "string", default: String(LOCAL_WORKER_PORT) } } });

const main = async (): Promise<number> => {
  let last: { firm: string; conversationId: string; movedTo: Slot | null };
  try {
    last = JSON.parse(readFileSync(join(blueprintRoot, ".local", "last-conversation.json"), "utf8")) as typeof last;
  } catch {
    console.error("Error: there's no conversation yet. Run make conversation first.");
    return 1;
  }
  const firm = firmBySlug(last.firm);
  const body = JSON.stringify(fakeOperatorResults(last.conversationId, last.movedTo, CONTRACTOR_WINDOWS, firm.timeZone));
  const operators = (JSON.parse(body) as { operatorResults: { operator: { displayName: string }; result: unknown }[] }).operatorResults;
  for (const result of operators) console.log(`${result.operator.displayName}: ${JSON.stringify(result.result)}`);

  let response: Response;
  try {
    response = await fetch(signedIntelligenceRequest(`http://127.0.0.1:${values.port}`, body));
  } catch {
    console.error(`Error: nothing answered on port ${values.port}. Start make dev in another terminal and wait for "Ready on".`);
    return 1;
  }
  console.log(`The Worker answered ${response.status}. Its terminal shows whether a flag was recorded. Next: rule on it at http://localhost:${values.port}, or run make flags.`);
  return response.ok ? 0 : 1;
};

main().then((code) => (process.exitCode = code));
