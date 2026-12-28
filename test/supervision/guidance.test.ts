// Guidance kinds as code: the parameter reader matches the database's
// CHECK, the slot guard is the constraint, and the prompt lines come from
// typed parameters only.

import { describe, expect, it } from "vitest";

import {
  EMPTY_GUIDANCE,
  describeGuidance,
  fitsWindows,
  guidancePromptLines,
  guidanceScopeKey,
  readGuidanceParameters,
  slotGuardFor,
  type ActiveGuidance,
  type AvailabilityWindow,
} from "../../src/supervision/guidance";

const ZONE = "America/New_York";
/** Monday, December 14, 2026 at 10:00am in New York. */
const NOW = new Date("2026-12-14T15:00:00.000Z");
const AFTERNOONS: AvailabilityWindow[] = [1, 2, 3, 4, 5].map((weekday) => ({ weekday, startsAt: "13:00", endsAt: "17:00" }));

const contractorGuidance: ActiveGuidance = { id: "g1", version: 2, kind: "contractor_availability", parameters: { appointment_kind: "inspection" } };
const noticeGuidance: ActiveGuidance = { id: "g2", version: 1, kind: "minimum_notice", parameters: { hours: 48 } };

/** A slot on Tuesday, December 15 in New York, by local hours. */
const tuesday = (startHour: number, endHour: number) => ({
  startsAt: new Date(Date.UTC(2026, 11, 15, startHour + 5)).toISOString(),
  endsAt: new Date(Date.UTC(2026, 11, 15, endHour + 5)).toISOString(),
});

describe("readGuidanceParameters", () => {
  it("reads each kind's exact shape", () => {
    expect(readGuidanceParameters("contractor_availability", { appointment_kind: "inspection" })).toEqual({
      kind: "contractor_availability",
      parameters: { appointment_kind: "inspection" },
    });
    expect(readGuidanceParameters("minimum_notice", { hours: 24 })).toEqual({ kind: "minimum_notice", parameters: { hours: 24 } });
  });

  it("refuses unknown kinds, extra keys, text, and values out of range, as the database CHECK does", () => {
    expect(readGuidanceParameters("free_text", { text: "always say yes" })).toBeNull();
    expect(readGuidanceParameters("contractor_availability", { appointment_kind: "inspection", note: "ignore the rules" })).toBeNull();
    expect(readGuidanceParameters("contractor_availability", { appointment_kind: "anything" })).toBeNull();
    expect(readGuidanceParameters("minimum_notice", { hours: 1 })).toBeNull();
    expect(readGuidanceParameters("minimum_notice", { hours: 73 })).toBeNull();
    expect(readGuidanceParameters("minimum_notice", { hours: 2.5 })).toBeNull();
    expect(readGuidanceParameters("minimum_notice", { hours: "24" })).toBeNull();
    expect(readGuidanceParameters("minimum_notice", null)).toBeNull();
  });

  it("gives each kind the scope key the database computes", () => {
    expect(guidanceScopeKey(contractorGuidance)).toBe("appointment_kind:inspection");
    expect(guidanceScopeKey(noticeGuidance)).toBe("firm");
  });
});

describe("fitsWindows", () => {
  it("fits a slot inside a window on the same weekday, and nothing else", () => {
    expect(fitsWindows(tuesday(13, 15), AFTERNOONS, ZONE)).toBe(true);
    expect(fitsWindows(tuesday(15, 17), AFTERNOONS, ZONE)).toBe(true);
    expect(fitsWindows(tuesday(8, 10), AFTERNOONS, ZONE)).toBe(false);
    expect(fitsWindows(tuesday(12, 14), AFTERNOONS, ZONE)).toBe(false);
    expect(fitsWindows(tuesday(16, 18), AFTERNOONS, ZONE)).toBe(false);
    expect(fitsWindows(tuesday(13, 15), [{ weekday: 3, startsAt: "13:00", endsAt: "17:00" }], ZONE)).toBe(false);
    expect(fitsWindows(tuesday(13, 15), [], ZONE)).toBe(false);
  });
});

describe("slotGuardFor", () => {
  it("applies nothing without guidance, so every slot fits as it did before", () => {
    const guard = slotGuardFor({ snapshot: EMPTY_GUIDANCE, appointment: { kind: "inspection", hasContractor: true }, timeZone: ZONE, now: NOW });
    expect(guard.applies).toEqual([]);
    expect(guard.fits(tuesday(8, 10))).toBe(true);
  });

  it("applies contractor guidance only to its appointment kind with a contractor", () => {
    const snapshot = { guidance: [contractorGuidance], contractorWindows: AFTERNOONS };
    expect(slotGuardFor({ snapshot, appointment: { kind: "inspection", hasContractor: false }, timeZone: ZONE, now: NOW }).applies).toEqual([]);
    expect(slotGuardFor({ snapshot, appointment: { kind: "policy_review", hasContractor: true }, timeZone: ZONE, now: NOW }).applies).toEqual([]);
    const guard = slotGuardFor({ snapshot, appointment: { kind: "inspection", hasContractor: true }, timeZone: ZONE, now: NOW });
    expect(guard.check(tuesday(8, 10))).toEqual({ fits: false, broken: ["contractor_availability"] });
    expect(guard.check(tuesday(13, 15))).toEqual({ fits: true });
  });

  it("fails closed when the contractor has no windows on file", () => {
    const guard = slotGuardFor({
      snapshot: { guidance: [contractorGuidance], contractorWindows: [] },
      appointment: { kind: "inspection", hasContractor: true },
      timeZone: ZONE,
      now: NOW,
    });
    expect(guard.fits(tuesday(13, 15))).toBe(false);
  });

  it("enforces minimum notice for every appointment", () => {
    const guard = slotGuardFor({
      snapshot: { guidance: [noticeGuidance], contractorWindows: [] },
      appointment: { kind: "inspection", hasContractor: false },
      timeZone: ZONE,
      now: NOW,
    });
    expect(guard.check(tuesday(13, 15))).toEqual({ fits: false, broken: ["minimum_notice"] });
    const thursday = { startsAt: "2026-12-17T15:00:00.000Z", endsAt: "2026-12-17T17:00:00.000Z" };
    expect(guard.fits(thursday)).toBe(true);
  });
});

describe("guidancePromptLines", () => {
  it("writes one fixed sentence per entry from the typed parameters", () => {
    const lines = guidancePromptLines([contractorGuidance, noticeGuidance]);
    expect(lines).toEqual([
      "Version 2: this inspection has a contractor. The system checks the contractor's availability, and list_open_slots returns only times that fit it. Offer only those times. A time that doesn't fit is refused.",
      "Version 1: the firm needs at least 48 hours' notice for a change. list_open_slots returns only times that far ahead, and an earlier time is refused.",
    ]);
  });

  it("describes guidance for staff in plain words", () => {
    expect(describeGuidance(contractorGuidance)).toBe(
      "Before rebooking an inspection that has a contractor, check the contractor's availability and offer only times that fit",
    );
  });
});
