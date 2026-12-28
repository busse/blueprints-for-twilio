import { describe, expect, it } from "vitest";

import { formatWhen } from "../../src/agent/messages";
import { createWorld, NOW, OTHER, OTHER_FIRM_ID, OWN, OWN_FIRM_ID } from "./fixtures";

describe("the in-memory port", () => {
  it("resolves the context from the sender's number, in the bound firm only", async () => {
    const world = createWorld();
    const own = await world.port.loadContext({ firmId: OWN_FIRM_ID, senderPhone: OWN.phone, now: NOW });
    expect(own.kind).toBe("found");
    if (own.kind === "found") {
      expect(own.context.appointment.id).toBe(OWN.appointmentId);
      expect(own.context.claim.claimNumber).toBe(OWN.claimNumber);
    }
    expect((await world.port.loadContext({ firmId: OWN_FIRM_ID, senderPhone: OTHER.phone, now: NOW })).kind).toBe("unknown_sender");
    expect((await world.port.loadContext({ firmId: OTHER_FIRM_ID, senderPhone: OTHER.phone, now: NOW })).kind).toBe("unknown_sender");
    expect(world.foreignAccessAttempts).toEqual([`loadContext for firm ${OTHER_FIRM_ID}`]);
  });

  it("reads another firm's appointment id as missing and logs the attempt", async () => {
    const world = createWorld();
    expect(await world.port.confirm(OTHER.appointmentId)).toEqual({ kind: "not_found" });
    expect(world.foreignAccessAttempts).toHaveLength(1);
    expect(world.firm(OTHER_FIRM_ID).appointments[0]!.status).toBe("scheduled");
  });

  it("refuses a reschedule outside policy with the rules, like VL001", async () => {
    const world = createWorld();
    const result = await world.port.reschedule(OWN.appointmentId, {
      startsAt: "2026-12-19T14:00:00.000Z",
      endsAt: "2026-12-19T16:00:00.000Z",
    });
    expect(result).toEqual({ kind: "outside_policy", rules: ["weekend"] });
    expect(world.writes).toEqual([]);
  });
});

describe("open slots", () => {
  it("offers weekday times in business hours, before the deadline, that skip the adjuster's other visits", async () => {
    const world = createWorld();
    const lookup = await world.port.loadContext({ firmId: OWN_FIRM_ID, senderPhone: OWN.phone, now: NOW });
    if (lookup.kind !== "found") throw new Error("missing context");
    const slots = await world.port.listOpenSlots(lookup.context, { earliestDate: null, partOfDay: "any", limit: 3 }, NOW);
    expect(slots.map((slot) => formatWhen(slot.startsAt, "America/New_York"))).toEqual([
      // Tuesday 8:00am is taken by another visit, so the first two are 10:00 and 11:00.
      "Tuesday, December 15 at 10:00am",
      "Tuesday, December 15 at 11:00am",
      "Wednesday, December 16 at 8:00am",
    ]);
  });

  it("honors the part of the day and the earliest date", async () => {
    const world = createWorld();
    const lookup = await world.port.loadContext({ firmId: OWN_FIRM_ID, senderPhone: OWN.phone, now: NOW });
    if (lookup.kind !== "found") throw new Error("missing context");
    const slots = await world.port.listOpenSlots(lookup.context, { earliestDate: "2026-12-18", partOfDay: "afternoon", limit: 3 }, NOW);
    expect(slots.map((slot) => formatWhen(slot.startsAt, "America/New_York"))).toEqual([
      "Friday, December 18 at 12:00pm",
      "Friday, December 18 at 1:00pm",
      "Monday, December 21 at 12:00pm",
    ]);
  });
});
