// A local demonstration shortcut, so you don't wait 4 hours: moves every
// waiting proposal's deadline to one second ago with the local service
// role, then runs the Worker's scheduled handler the way the cron would.
// The handler applies each default. Never point this at a real database.
//
//   make deadline-passes      (with make dev running)

import { createClient } from "@supabase/supabase-js";

import { LOCAL, stackOrExit } from "./local";

const stack = stackOrExit();
const service = createClient(stack.apiUrl, stack.serviceRoleKey, { auth: { persistSession: false, autoRefreshToken: false } });
const { data, error } = await service
  .from("proposals")
  .update({ expires_at: new Date(Date.now() - 1_000).toISOString() })
  .eq("status", "pending")
  .select("id");
if (error) throw new Error(`the deadlines could not be moved: ${error.message}`);
console.log(`Moved the deadline of ${data.length} waiting proposal(s) to one second ago.`);

const response = await fetch(`${LOCAL.appOrigin}/__scheduled?cron=${encodeURIComponent("* * * * *")}`).catch(() => null);
if (!response?.ok) {
  console.error("Error: nothing answered on port 8793. Start make dev in another terminal, then run make deadline-passes again.");
  process.exit(1);
}
// The Worker answers before its handler finishes, so the rows say whether it worked.
const ids = data.map((row) => row.id as string);
const countWaiting = async (): Promise<number> => (await service.from("proposals").select("id").in("id", ids).eq("status", "pending")).data?.length ?? ids.length;
for (let tries = 0; tries < 25 && (await countWaiting()) > 0; tries += 1) await new Promise((resolve) => setTimeout(resolve, 200));
if ((await countWaiting()) > 0) {
  console.error("Error: the handler ran, but a proposal is still waiting. Stop make dev, start it again, and run make deadline-passes again.");
  process.exit(1);
}
console.log("Ran the Worker's scheduled handler. Each passed proposal took its default: declined, and the visit stays as booked.");
