// Guidance stays in force while any ruling in force asks for it, whatever
// order the rulings come in, and ends for all of them when someone withdraws
// it. Against this blueprint's own local stack.

import { beforeEach, describe, expect, it } from "vitest";

import { guidanceInForce, openFlags, rule, withdrawGuidance, type Session } from "../src/database";
import { CONTRACTOR_GUIDANCE, QUARRYSTONE } from "../fakes/values";
import { DATES, deliver, operatorResultsFor, resetAppointments, resetScenario, runConversation, serviceClient, supervisorOf } from "./helpers";

const POLICY_REVIEWS = { kind: "contractor_availability", parameters: { appointment_kind: "policy_review" } } as const;

let supervisor: Session;
beforeEach(async () => {
  await resetScenario();
  supervisor = await supervisorOf(QUARRYSTONE);
});

/** This many flags, raised before any ruling, the oldest first. */
const raiseFlags = async (count: number): Promise<string[]> => {
  for (let raised = 0; raised < count; raised += 1) {
    await resetAppointments();
    await deliver(operatorResultsFor(QUARRYSTONE, await runConversation(QUARRYSTONE)));
  }
  const flags = (await openFlags(supervisor)).map(({ id }) => id).reverse();
  expect(flags).toHaveLength(count);
  return flags;
};

const ask = async (flagId: string, guidance: typeof CONTRACTOR_GUIDANCE | typeof POLICY_REVIEWS = CONTRACTOR_GUIDANCE, session = supervisor) =>
  expect(await rule(session, { flagId, verdict: "problem", guidance })).toHaveProperty("rulingId");
const clear = async (flagId: string, session = supervisor) => expect(await rule(session, { flagId, verdict: "no_problem" })).toHaveProperty("rulingId");

/** What's in force: which flag's version, for which appointments, and how many rulings ask for it. */
const following = async () =>
  (await guidanceInForce(supervisor)).map(({ flagId, askedBy, guidance }) => ({ flagId, askedBy, kind: guidance.parameters.appointment_kind }));

describe("guidance that two rulings asked for", () => {
  it.each([["second", 1, 0], ["first", 0, 1]] as const)("stays when the %s ruling is changed, and the next conversation follows it", async (_which, changed, kept) => {
    const flags = await raiseFlags(2);
    for (const flagId of flags) await ask(flagId);
    expect(await following()).toEqual([{ flagId: flags[1], askedBy: 2, kind: "inspection" }]);
    await clear(flags[changed]!);
    expect(await following()).toEqual([{ flagId: flags[kept], askedBy: 1, kind: "inspection" }]);
    await resetAppointments();
    expect((await runConversation(QUARRYSTONE)).movedTo).toEqual(DATES.afternoon);
    await clear(flags[kept]!);
    expect(await following()).toEqual([]);
    await resetAppointments();
    expect((await runConversation(QUARRYSTONE)).movedTo).toEqual(DATES.morning);
  });

  it("passes to the newest of the rulings that are left", async () => {
    const [first, second, third] = (await raiseFlags(3)) as [string, string, string];
    for (const flagId of [first, second, third]) await ask(flagId);
    await clear(third);
    expect(await following()).toEqual([{ flagId: second, askedBy: 2, kind: "inspection" }]);
    await clear(second);
    expect(await following()).toEqual([{ flagId: first, askedBy: 1, kind: "inspection" }]);
  });

  it("stays for one appointment kind when the other ruling changes to another kind", async () => {
    const [first, second] = (await raiseFlags(2)) as [string, string];
    await ask(first);
    await ask(second);
    await ask(second, POLICY_REVIEWS);
    expect(await following()).toEqual(expect.arrayContaining([{ flagId: first, askedBy: 1, kind: "inspection" }, { flagId: second, askedBy: 1, kind: "policy_review" }]));
    await clear(second);
    expect(await following()).toEqual([{ flagId: first, askedBy: 1, kind: "inspection" }]);
  });

  it("stays when the ruling that asked last is ruled a problem again without it", async () => {
    const [first, second] = (await raiseFlags(2)) as [string, string];
    await ask(first);
    await ask(second);
    expect(await rule(supervisor, { flagId: second, verdict: "problem" })).toHaveProperty("rulingId");
    expect(await following()).toEqual([{ flagId: first, askedBy: 1, kind: "inspection" }]);
  });
});

describe("guidance withdrawn on purpose", () => {
  it("ends for every ruling that asked for it, and changing one later doesn't bring it back", async () => {
    const [first, second, third] = (await raiseFlags(3)) as [string, string, string];
    await ask(first);
    await ask(second);
    const [entry] = await guidanceInForce(supervisor);
    expect(await withdrawGuidance(supervisor, entry!.id)).toEqual({ withdrawn: true });
    expect(await following()).toEqual([]);
    const { data } = await serviceClient.from("guidance_entries").select("status").throwOnError();
    expect(data).toEqual([{ status: "withdrawn" }, { status: "withdrawn" }]);
    await clear(second);
    expect(await following()).toEqual([]);
    // A later ruling asks again, and only that one counts.
    await ask(third);
    expect(await following()).toEqual([{ flagId: third, askedBy: 1, kind: "inspection" }]);
    await clear(third);
    expect(await following()).toEqual([]);
  });
});

describe("two supervisors at the same moment", () => {
  const ROUNDS = 8;

  it("leave no guidance when both change the rulings that asked for it", async () => {
    const other = await supervisorOf(QUARRYSTONE);
    for (let round = 0; round < ROUNDS; round += 1) {
      await resetScenario();
      const [first, second] = (await raiseFlags(2)) as [string, string];
      await ask(first);
      await ask(second);
      await Promise.all([clear(first), clear(second, other)]);
      expect(await following()).toEqual([]);
      const { data } = await serviceClient.from("guidance_entries").select("id").eq("status", "active").throwOnError();
      expect(data).toEqual([]);
    }
  });

  it("keep the guidance when one changes a ruling and the other asks for it", async () => {
    const other = await supervisorOf(QUARRYSTONE);
    for (let round = 0; round < ROUNDS; round += 1) {
      await resetScenario();
      const [first, second] = (await raiseFlags(2)) as [string, string];
      await ask(first);
      await Promise.all([clear(first), ask(second, CONTRACTOR_GUIDANCE, other)]);
      expect(await following()).toEqual([{ flagId: second, askedBy: 1, kind: "inspection" }]);
    }
  });

  it("never fail or leave it half ended when one withdraws and the other changes a ruling", async () => {
    const other = await supervisorOf(QUARRYSTONE);
    for (let round = 0; round < ROUNDS; round += 1) {
      await resetScenario();
      const [first, second] = (await raiseFlags(2)) as [string, string];
      await ask(first);
      await ask(second);
      const [entry] = await guidanceInForce(supervisor);
      const [withdrawal] = await Promise.all([withdrawGuidance(supervisor, entry!.id), clear(second, other)]);
      // The change came first when the withdrawal is refused. Then the first ruling still asks for the guidance.
      expect(await following()).toEqual("withdrawn" in withdrawal ? [] : [{ flagId: first, askedBy: 1, kind: "inspection" }]);
      if ("refused" in withdrawal) expect(withdrawal.refused).toBe("22023");
    }
  });
});
