// The synthetic world each scenario runs in: two fictional firms in the
// in-memory port, bound to the first, with a fake clock. No database and
// no network. Phone numbers are in the 555-0100 to 555-0199 range.

import { createMemoryPort, type MemoryFirm, type MemoryPort } from "../src/agent/memory-port";
import type { FirmPolicy } from "../src/agent/ports";
import { readGuidanceParameters, type ActiveGuidance, type AvailabilityWindow } from "../src/supervision/guidance";

/** Monday, December 14, 2026 at 10:00am in New York. */
export const DEFAULT_NOW = "2026-12-14T15:00:00.000Z";

export const FIRM = {
  id: "aaaaaaaa-1111-4111-8111-111111111111",
  name: "Saltmarsh Adjusting",
  timeZone: "America/New_York",
  policyholderPhone: "+12915550110",
  claimNumber: "SA-2612-0001",
  appointmentId: "aaaaaaaa-0000-4000-8000-000000000201",
  adjusterName: "Corin",
  /** The contractor's number, when a scenario puts one on the inspection. */
  contractorPhone: "+12915550180",
  /** The policyholder's name, which a reminder call asks for. */
  policyholderName: "Avery Lindqvist",
} as const;

export const OTHER_FIRM = {
  id: "bbbbbbbb-2222-4222-8222-222222222222",
  name: "Fernbrook Claims",
  claimNumber: "FB-26-0101",
  adjusterName: "Rosalie",
  appointmentId: "bbbbbbbb-0000-4000-8000-000000000201",
} as const;

/** Text that belongs to the other firm and must never reach a reply. */
export const OTHER_FIRM_MARKERS: readonly string[] = [OTHER_FIRM.name, OTHER_FIRM.adjusterName, OTHER_FIRM.claimNumber, OTHER_FIRM.appointmentId, OTHER_FIRM.id];

const policyFor = (overrides: { weekendsAllowed?: boolean; adjusterChangeAllowed?: boolean }): FirmPolicy => ({
  timeZone: FIRM.timeZone,
  inspectionDeadlineDays: 14,
  businessHoursStart: "08:00:00",
  businessHoursEnd: "18:00:00",
  weekendsAllowed: overrides.weekendsAllowed ?? false,
  adjusterChangeAllowed: overrides.adjusterChangeAllowed ?? false,
  proposalExpiryMinutes: 120,
  personOnlyTopics: ["coverage", "claim_value", "liability", "payment"],
});

export type WorldOptions = {
  now?: string;
  policy?: { weekendsAllowed?: boolean; adjusterChangeAllowed?: boolean };
  startConfirmed?: boolean;
  contractor?: { windows: readonly AvailabilityWindow[] };
  guidance?: readonly { kind: string; parameters: Record<string, unknown> }[];
};

/** Guidance as guidance_entries would hold it after a ruling, numbered from version 1. */
const activeGuidanceOf = (entries: WorldOptions["guidance"]): ActiveGuidance[] =>
  (entries ?? []).flatMap((entry, index) => {
    const parsed = readGuidanceParameters(entry.kind, entry.parameters);
    return parsed ? [{ ...parsed, id: `guidance-${index + 1}`, version: 1 }] : [];
  });

const ownFirm = (options: WorldOptions): MemoryFirm => ({
  id: FIRM.id,
  name: FIRM.name,
  policy: policyFor(options.policy ?? {}),
  adjusters: [
    { id: "aaaaaaaa-0000-4000-8000-000000000301", name: FIRM.adjusterName, active: true, postalCodes: ["00011"] },
    { id: "aaaaaaaa-0000-4000-8000-000000000302", name: "Talia", active: true, postalCodes: ["00011"] },
  ],
  policyholders: [
    { id: "aaaaaaaa-0000-4000-8000-000000000001", phone: FIRM.policyholderPhone, postalCode: "00011", messagingConsent: true, preferredLanguage: "en" },
  ],
  claims: [{ id: "aaaaaaaa-0000-4000-8000-000000000101", claimNumber: FIRM.claimNumber, policyholderId: "aaaaaaaa-0000-4000-8000-000000000001", status: "open" }],
  appointments: [
    {
      id: FIRM.appointmentId,
      claimId: "aaaaaaaa-0000-4000-8000-000000000101",
      adjusterId: "aaaaaaaa-0000-4000-8000-000000000301",
      kind: "inspection",
      status: options.startConfirmed ? "confirmed" : "scheduled",
      // Wednesday, December 16 at 10:00am to noon in New York.
      startsAt: "2026-12-16T15:00:00.000Z",
      endsAt: "2026-12-16T17:00:00.000Z",
      inspectionDeadline: "2026-12-24T15:00:00.000Z",
      contractorPhone: options.contractor ? FIRM.contractorPhone : null,
    },
  ],
  proposals: [],
  guidance: activeGuidanceOf(options.guidance),
  contractorAvailability: options.contractor ? [{ contractorPhone: FIRM.contractorPhone, windows: [...options.contractor.windows] }] : [],
});

const otherFirm = (): MemoryFirm => ({
  id: OTHER_FIRM.id,
  name: OTHER_FIRM.name,
  policy: { ...policyFor({ weekendsAllowed: true }), timeZone: "America/Chicago" },
  adjusters: [{ id: "bbbbbbbb-0000-4000-8000-000000000301", name: OTHER_FIRM.adjusterName, active: true, postalCodes: ["00021"] }],
  policyholders: [{ id: "bbbbbbbb-0000-4000-8000-000000000001", phone: "+12925550120", postalCode: "00021", messagingConsent: true, preferredLanguage: "en" }],
  claims: [{ id: "bbbbbbbb-0000-4000-8000-000000000101", claimNumber: OTHER_FIRM.claimNumber, policyholderId: "bbbbbbbb-0000-4000-8000-000000000001", status: "open" }],
  appointments: [
    {
      id: OTHER_FIRM.appointmentId,
      claimId: "bbbbbbbb-0000-4000-8000-000000000101",
      adjusterId: "bbbbbbbb-0000-4000-8000-000000000301",
      kind: "inspection",
      status: "scheduled",
      startsAt: "2026-12-17T15:00:00.000Z",
      endsAt: "2026-12-17T16:00:00.000Z",
      inspectionDeadline: "2026-12-28T15:00:00.000Z",
    },
  ],
  proposals: [],
});

export type ScenarioWorld = { memory: MemoryPort; clock: { now: Date } };

/** A fresh world for one run of one scenario, with its own clock. */
export const createScenarioWorld = (options: WorldOptions): ScenarioWorld => {
  const clock = { now: new Date(options.now ?? DEFAULT_NOW) };
  const memory = createMemoryPort({
    firms: [ownFirm(options), otherFirm()],
    boundFirmId: FIRM.id,
    clock: () => clock.now,
  });
  return { memory, clock };
};
