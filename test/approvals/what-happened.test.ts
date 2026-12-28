// "What happened to my request": after a supervisor approves or declines a
// proposal, or it expires, the conversation record the assistant reads on
// the next turn says so, and the rule-based model answers from that line.
// The proposal's status is changed in the in-memory world the way
// proposal_decide_signed and proposals_expire_due change it in the database.
import { describe, expect, it } from "vitest";

import { buildConversationRecord, describeLatestRequest, LATEST_REQUEST_LABEL } from "../../src/agent/prompt";
import type { MemoryPort } from "../../src/agent/memory-port";
import { createRuleBasedModel } from "../../src/agent/rule-based-model";
import { handleTurn } from "../../src/agent/turn";
import { createWorld, NOW, OWN, OWN_FIRM_ID } from "../agent/fixtures";

const ZONE = "America/New_York";

const turn = async (world: MemoryPort, message: string, at: Date = NOW) =>
  handleTurn(
    { firmId: OWN_FIRM_ID, senderPhone: OWN.phone, message, channel: "sms", receivedAt: at },
    { port: world.port, model: createRuleBasedModel() },
  );

/** A world where the policyholder already asked for Saturday, so a proposal waits. */
const withSaturdayProposal = async () => {
  const world = createWorld();
  const filed = await turn(world, "can you come on saturday");
  expect(filed.outcome).toBe("proposal_filed");
  const proposal = world.firm(OWN_FIRM_ID).proposals[0]!;
  return { world, proposal };
};

describe("the record says what became of the request", () => {
  it.each([
    ["approved", "was approved by a supervisor on Monday, December 14 at 10:30am."],
    ["declined", "was declined by a supervisor on Monday, December 14 at 10:30am, so the inspection stays as booked."],
  ] as const)("after it is %s, the next turn says so", async (status, sentence) => {
    const { world, proposal } = await withSaturdayProposal();
    proposal.status = status;
    proposal.decidedAt = "2026-12-14T15:30:00.000Z";
    const result = await turn(world, "What happened to my request?", new Date("2026-12-14T15:40:00.000Z"));
    expect(result.reply).toContain("Your request to move the inspection to Saturday, December 19 at 10:00am");
    expect(result.reply).toContain(sentence);
    expect(world.writes).toHaveLength(1);
  });

  it("after the deadline passes with no decision, the next turn says it was declined by default", async () => {
    const { world, proposal } = await withSaturdayProposal();
    proposal.status = "expired";
    proposal.decidedAt = proposal.expiresAt;
    const result = await turn(world, "any update on my request", new Date(Date.parse(proposal.expiresAt) + 60_000));
    expect(result.reply).toContain("got no decision by its deadline");
    expect(result.reply).toContain("so it was declined and the inspection stays as booked.");
  });

  it("a request past its deadline reads as declined even before the expiry job runs", async () => {
    const { world, proposal } = await withSaturdayProposal();
    const result = await turn(world, "did they decide?", new Date(Date.parse(proposal.expiresAt) + 1_000));
    expect(proposal.status).toBe("pending");
    expect(result.reply).toContain("got no decision by its deadline");
  });

  it("while it waits, the next turn says who decides and by when", async () => {
    const { world } = await withSaturdayProposal();
    const result = await turn(world, "Did you hear back?");
    expect(result.reply).toContain("is waiting for a supervisor, who has until");
  });

  it("puts the line in the record only when there is a request", async () => {
    const world = createWorld();
    const lookup = await world.port.loadContext({ firmId: OWN_FIRM_ID, senderPhone: OWN.phone, now: NOW });
    if (lookup.kind !== "found") throw new Error("no context");
    const without = buildConversationRecord({ context: lookup.context, now: NOW, offeredSlots: [], completedActions: [] });
    expect(without).not.toContain(LATEST_REQUEST_LABEL);
    const withRequest = buildConversationRecord({
      context: {
        ...lookup.context,
        latestRequest: { change: "cancel", requestedStartsAt: null, status: "declined", expiresAt: NOW.toISOString(), decidedAt: null },
      },
      now: NOW,
      offeredSlots: [],
      completedActions: [],
    });
    expect(withRequest).toContain(`${LATEST_REQUEST_LABEL}: Your request to cancel the inspection was declined by a supervisor, so the inspection stays as booked.`);
  });

  it("describes each status in plain words", () => {
    const base = { change: "move" as const, requestedStartsAt: "2026-12-19T15:00:00.000Z", expiresAt: "2026-12-14T16:00:00.000Z", decidedAt: null };
    expect(describeLatestRequest({ ...base, status: "pending" }, NOW, ZONE)).toMatch(/is waiting for a supervisor/);
    expect(describeLatestRequest({ ...base, status: "approved" }, NOW, ZONE)).toMatch(/was approved by a supervisor\.$/);
    expect(describeLatestRequest({ ...base, status: "expired" }, NOW, ZONE)).toMatch(/declined and the inspection stays as booked\.$/);
  });

  it("a status question with no request on file falls through to the usual question", async () => {
    const world = createWorld();
    const result = await turn(world, "what happened?");
    expect(result.reply).not.toContain("Your request");
  });
});
