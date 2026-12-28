// Guidance: what a supervisor's ruling can tell the assistant, as a kind from
// a fixed list with typed parameters. Never free text. Pure, with no I/O and
// no clock. The database twins are guidance_parameters_valid and
// guidance_allows_slot in supabase/migrations/.
//
// Each kind is first a constraint in code: the open-slot search offers only
// slots that fit (the guard's fits), and the executor refuses a reschedule
// to a slot that doesn't (its check). appointment_reschedule checks it once
// more in the database. Only after that does the assistant get one sentence
// in the trusted part of its prompt, built here from the typed parameters.
// A staff note never reaches this module.

import { localDateTime, minutesOfDay } from "./slots";

export const GUIDANCE_KINDS = ["contractor_availability"] as const;
export type GuidanceKind = (typeof GUIDANCE_KINDS)[number];

export const GUIDANCE_APPOINTMENT_KINDS = ["inspection", "policy_review"] as const;
export type GuidanceAppointmentKind = (typeof GUIDANCE_APPOINTMENT_KINDS)[number];

export type GuidanceParameters = { kind: "contractor_availability"; parameters: { appointment_kind: GuidanceAppointmentKind } };

/** Active guidance as the agent reads it: the kind, its parameters, and the version. No note. */
export type ActiveGuidance = GuidanceParameters & { id: string; version: number };

/** A weekly window when a contractor can attend, in the firm's time zone. Weekday 1 is Monday. */
export type AvailabilityWindow = { weekday: number; startsAt: string; endsAt: string };

/** Everything the port reads for guidance in one turn. */
export type GuidanceSnapshot = { guidance: readonly ActiveGuidance[]; contractorWindows: readonly AvailabilityWindow[] };

export type Slot = { startsAt: string; endsAt: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A kind's parameters, or null when they're not exactly its shape. Extra keys are refused, as the database refuses them. */
export const readGuidanceParameters = (kind: unknown, raw: unknown): GuidanceParameters | null => {
  if (kind !== "contractor_availability" || !isRecord(raw)) return null;
  const appointmentKind = raw["appointment_kind"];
  if (Object.keys(raw).length !== 1 || typeof appointmentKind !== "string") return null;
  if (!(GUIDANCE_APPOINTMENT_KINDS as readonly string[]).includes(appointmentKind)) return null;
  return { kind, parameters: { appointment_kind: appointmentKind as GuidanceAppointmentKind } };
};

/**
 * Whether a slot sits inside one of the windows: the same firm-local day,
 * starting at or after the window opens and ending at or before it closes.
 * A slot that crosses midnight never fits.
 */
export const fitsWindows = (slot: Slot, windows: readonly AvailabilityWindow[], timeZone: string): boolean => {
  const start = localDateTime(new Date(slot.startsAt), timeZone);
  const end = localDateTime(new Date(slot.endsAt), timeZone);
  if (start.year !== end.year || start.month !== end.month || start.day !== end.day) return false;
  const startMinutes = start.hour * 60 + start.minute;
  const endMinutes = end.hour * 60 + end.minute + (end.second > 0 ? 1 : 0);
  return windows.some(
    (window) => window.weekday === start.isoWeekday && minutesOfDay(window.startsAt) <= startMinutes && endMinutes <= minutesOfDay(window.endsAt),
  );
};

export type SlotGuard = {
  /** Guidance that applies to this appointment. Empty means the assistant behaves as it did with no guidance. */
  applies: readonly ActiveGuidance[];
  fits: (slot: Slot) => boolean;
};

/**
 * The constraint every applicable guidance entry puts on a slot. Contractor
 * guidance applies to an appointment of its kind that names a contractor.
 * A contractor with no windows on file fits no slot, so the guard fails closed.
 */
export const slotGuardFor = (input: {
  snapshot: GuidanceSnapshot;
  appointment: { kind: GuidanceAppointmentKind; hasContractor: boolean };
  timeZone: string;
}): SlotGuard => {
  const applies = input.snapshot.guidance.filter(
    (entry) => input.appointment.hasContractor && entry.parameters.appointment_kind === input.appointment.kind,
  );
  return {
    applies,
    fits: (slot) => applies.length === 0 || fitsWindows(slot, input.snapshot.contractorWindows, input.timeZone),
  };
};

/**
 * One sentence per applicable entry, for the trusted part of the system
 * prompt. Built only from the kind and its typed parameters, so no text a
 * person or a policyholder typed reaches the model this way.
 */
export const guidancePromptLines = (applies: readonly ActiveGuidance[]): string[] =>
  applies.map(
    (entry) =>
      `Version ${entry.version}: this ${entry.parameters.appointment_kind === "inspection" ? "inspection" : "policy review"} has a contractor. The system checks the contractor's availability, and list_open_slots returns only times that fit it. Offer only those times. A time that doesn't fit is refused.`,
  );

/** The reason the executor gives the model when guidance refuses a slot. Fixed text. */
export const GUIDANCE_REFUSAL = "That time does not fit the contractor's availability. Call list_open_slots for times that fit.";
