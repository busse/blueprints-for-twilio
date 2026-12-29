// Plays the firm's supervisor, signed in with the supervisor's own account.
//
//   make flags                  list the firm's open flags, with whose visit it is and when it's booked
//   make rule                   rule the newest open flag a problem, and publish contractor guidance
//   make rule NOTE="..."        the same, with your own note for staff
//   make withdraw               withdraw the firm's active guidance
//
// Set FIRM=cobalt-fen for the other firm. A ruling picks a guidance kind
// from the fixed list and fills its typed parameters. The staff note is
// stored where only staff can read it, and the assistant never sees it.

import { parseArgs } from "node:util";

import { contractorHours, openFlags, rule, signIn, staffFlagById, staffFlags, withdrawGuidance, type Session, type StaffFlag } from "../src/database";
import { problemOf, visitAfterRuling, visitNow, type VisitSetting } from "../src/visit";
import { localStack } from "../fakes/local-stack";
import { CONTRACTOR_GUIDANCE, firmBySlug } from "../fakes/values";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { firm: { type: "string", default: "quarrystone" }, note: { type: "string", default: "The roofer only works afternoons. Check before rebooking." } },
});

const settingOf = async (session: Session, flag: StaffFlag, timeZone: string): Promise<VisitSetting> => {
  const phone = flag.appointment?.contractorPhone;
  return { hours: phone ? await contractorHours(session, phone) : [], timeZone, now: new Date() };
};

const main = async (): Promise<number> => {
  const firm = firmBySlug(values.firm ?? "quarrystone");
  const stack = localStack();
  const session = await signIn(stack.apiUrl, stack.anonKey, firm.supervisor, { slug: firm.slug, role: "supervisor" });
  const command = positionals[0] ?? "flags";

  if (command === "flags") {
    const flags = await staffFlags(session, "open", 100);
    if (flags.length === 0) console.log(`${firm.name} has no open flags.`);
    for (const flag of flags) {
      console.log(`Flag ${flag.id}, ${flag.severity} severity`);
      for (const sentence of [...visitNow(flag, await settingOf(session, flag, firm.timeZone)), problemOf(flag)]) console.log(`  ${sentence}`);
      console.log(`  Rule: ${flag.rule}. Answers: ${JSON.stringify(flag.operatorResult)}. Conversation: ${flag.conversationId}`);
    }
    return 0;
  }
  if (command === "rule") {
    const [newest] = await openFlags(session);
    if (!newest) {
      console.error(`Error: ${firm.name} has no open flag to rule on. Run make operator-results first.`);
      return 1;
    }
    const answer = await rule(session, {
      flagId: newest.id,
      verdict: "problem",
      note: "Moved the inspection to a time the contractor can't attend.",
      guidance: { ...CONTRACTOR_GUIDANCE, staffNote: values.note ?? "" },
    });
    if ("refused" in answer) {
      console.error(`Error: the database refused the ruling (${answer.refused}).`);
      return 1;
    }
    console.log(`${firm.supervisor.name} ruled flag ${newest.id} a problem and published "Check the contractor's availability before rebooking" for inspections.`);
    const ruled = await staffFlagById(session, newest.id);
    if (ruled) console.log(visitAfterRuling(ruled, "problem", await settingOf(session, ruled, firm.timeZone)).join(" "));
    console.log("Next: make conversation. The same two messages now get times the contractor can attend.");
    return 0;
  }
  if (command === "withdraw") {
    const { data } = await session.client.from("guidance_entries").select("id").eq("firm_id", session.firmId).eq("status", "active");
    for (const entry of (data ?? []) as { id: string }[]) {
      const answer = await withdrawGuidance(session, entry.id);
      console.log("refused" in answer ? `Error: the database refused (${answer.refused}).` : `Withdrew guidance ${entry.id}.`);
    }
    if ((data ?? []).length === 0) console.log(`${firm.name} has no active guidance.`);
    return 0;
  }
  console.error(`Error: unknown command "${command}". Use flags, rule, or withdraw.`);
  return 1;
};

main().then(
  (code) => (process.exitCode = code),
  (error: unknown) => {
    console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  },
);
