// Guidance: what a supervisor's ruling can tell the assistant, as a kind
// from a fixed list with typed parameters. Never free text. This module is
// pure, with no I/O and no clock, and is the TypeScript twin of
// guidance_parameters_valid and guidance_scope_key in
// supabase/migrations/20261212100001_supervision_loop.sql.
//
// Each kind is enforced first as a constraint in code: the scheduling port
// offers only slots that fit (slotGuardFor's fits), and the executor
// refuses a reschedule to a slot that doesn't (its check). Only after that
// does the app add one sentence to the trusted part of the prompt, built
// here from the typed parameters (guidancePromptLines). A staff note never
// reaches this module.

import { localDateTime, secondsOfDay } from "../domain/time";

export const GUIDANCE_KINDS = ["contractor_availability", "minimum_notice"] as const;
export type GuidanceKind = (typeof GUIDANCE_KINDS)[number];

export const GUIDANCE_STATUSES = ["active", "replaced", "withdrawn"] as const;
export type GuidanceStatus = (typeof GUIDANCE_STATUSES)[number];

export const isGuidanceKind = (value: unknown): value is GuidanceKind =>
  typeof value === "string" && (GUIDANCE_KINDS as readonly string[]).includes(value);

export const GUIDANCE_APPOINTMENT_KINDS = ["inspection", "policy_review"] as const;
export type GuidanceAppointmentKind = (typeof GUIDANCE_APPOINTMENT_KINDS)[number];

/** The fewest and most hours minimum_notice takes. The database CHECK holds the same range. */
export const MINIMUM_NOTICE_HOURS = { min: 2, max: 72 } as const;

/** The parameters of each kind, in the shape the database stores (snake_case keys). */
export type GuidanceParameters =
  | { kind: "contractor_availability"; parameters: { appointment_kind: GuidanceAppointmentKind } }
  | { kind: "minimum_notice"; parameters: { hours: number } };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Reads a kind's parameters, or null when they're not exactly the shape the
 * kind takes. Extra keys are refused, as the database refuses them.
 */
export const readGuidanceParameters = (kind: unknown, raw: unknown): GuidanceParameters | null => {
  if (!isGuidanceKind(kind) || !isRecord(raw)) return null;
  const keys = Object.keys(raw);
  if (kind === "contractor_availability") {
    const appointmentKind = raw["appointment_kind"];
    if (keys.length !== 1 || typeof appointmentKind !== "string") return null;
    if (!(GUIDANCE_APPOINTMENT_KINDS as readonly string[]).includes(appointmentKind)) return null;
    return { kind, parameters: { appointment_kind: appointmentKind as GuidanceAppointmentKind } };
  }
  const hours = raw["hours"];
  if (keys.length !== 1 || typeof hours !== "number" || !Number.isInteger(hours)) return null;
  if (hours < MINIMUM_NOTICE_HOURS.min || hours > MINIMUM_NOTICE_HOURS.max) return null;
  return { kind, parameters: { hours } };
};

/** What one entry covers, so a newer version replaces it. Matches guidance_scope_key. */
export const guidanceScopeKey = (guidance: GuidanceParameters): string =>
  guidance.kind === "contractor_availability" ? `appointment_kind:${guidance.parameters.appointment_kind}` : "firm";

/** Active guidance as the agent reads it: the kind, its parameters, and the version. No note. */
export type ActiveGuidance = GuidanceParameters & { id: string; version: number };

/** A weekly window when a contractor can attend, in the firm's time zone. Weekday 1 is Monday. */
export type AvailabilityWindow = { weekday: number; startsAt: string; endsAt: string };

/** Everything the port reads for guidance in one turn. */
export type GuidanceSnapshot = {
  guidance: readonly ActiveGuidance[];
  /** The appointment's contractor's windows. Empty when it has no contractor or none are on file. */
  contractorWindows: readonly AvailabilityWindow[];
};

export const EMPTY_GUIDANCE: GuidanceSnapshot = { guidance: [], contractorWindows: [] };

/** The appointment facts guidance needs. */
export type GuidedAppointment = { kind: GuidanceAppointmentKind; hasContractor: boolean };

export type SlotVerdict = { fits: true } | { fits: false; broken: GuidanceKind[] };

export type SlotGuard = {
  /** Guidance that applies to this appointment. Empty means the app behaves as it did with no guidance. */
  applies: readonly ActiveGuidance[];
  check: (slot: { startsAt: string; endsAt: string }) => SlotVerdict;
  fits: (slot: { startsAt: string; endsAt: string }) => boolean;
};

const minutesOf = (time: string): number => Math.floor(secondsOfDay(time) / 60);

/**
 * Whether a slot sits inside one of the windows: the same firm-local day,
 * starting at or after the window opens and ending at or before it closes.
 * A slot that crosses midnight never fits.
 */
export const fitsWindows = (
  slot: { startsAt: string; endsAt: string },
  windows: readonly AvailabilityWindow[],
  timeZone: string,
): boolean => {
  const start = localDateTime(new Date(slot.startsAt), timeZone);
  const end = localDateTime(new Date(slot.endsAt), timeZone);
  if (start.year !== end.year || start.month !== end.month || start.day !== end.day) return false;
  const startMinutes = start.hour * 60 + start.minute;
  const endMinutes = end.hour * 60 + end.minute + (end.second > 0 ? 1 : 0);
  return windows.some(
    (window) =>
      window.weekday === start.isoWeekday && minutesOf(window.startsAt) <= startMinutes && endMinutes <= minutesOf(window.endsAt),
  );
};

/** Which active guidance applies to an appointment. */
export const applicableGuidance = (guidance: readonly ActiveGuidance[], appointment: GuidedAppointment): ActiveGuidance[] =>
  guidance.filter((entry) =>
    entry.kind === "contractor_availability"
      ? appointment.hasContractor && entry.parameters.appointment_kind === appointment.kind
      : true,
  );

/**
 * The constraint every applicable guidance kind puts on a slot. Both the
 * port's open-slot search and the executor's reschedule use it, so a slot
 * that breaks guidance is never offered and never booked by the assistant.
 * A contractor with no windows on file fits no slot: the guard fails closed.
 */
export const slotGuardFor = (input: {
  snapshot: GuidanceSnapshot;
  appointment: GuidedAppointment;
  timeZone: string;
  now: Date;
}): SlotGuard => {
  const applies = applicableGuidance(input.snapshot.guidance, input.appointment);
  const check = (slot: { startsAt: string; endsAt: string }): SlotVerdict => {
    const broken = new Set<GuidanceKind>();
    for (const entry of applies) {
      if (entry.kind === "contractor_availability" && !fitsWindows(slot, input.snapshot.contractorWindows, input.timeZone)) {
        broken.add("contractor_availability");
      }
      if (entry.kind === "minimum_notice" && new Date(slot.startsAt).getTime() < input.now.getTime() + entry.parameters.hours * 3_600_000) {
        broken.add("minimum_notice");
      }
    }
    return broken.size === 0 ? { fits: true } : { fits: false, broken: [...broken] };
  };
  return { applies, check, fits: (slot) => check(slot).fits };
};

/** The guard for no guidance at all: every slot fits. */
export const NO_GUARD: SlotGuard = { applies: [], check: () => ({ fits: true }), fits: () => true };

/**
 * One sentence per applicable entry, for the trusted part of the system
 * prompt. Built only from the kind and its typed parameters, so no text a
 * person or a policyholder typed can reach the model this way.
 */
export const guidancePromptLines = (applies: readonly ActiveGuidance[]): string[] =>
  applies.map((entry) => {
    switch (entry.kind) {
      case "contractor_availability":
        return `Version ${entry.version}: this ${entry.parameters.appointment_kind === "inspection" ? "inspection" : "policy review"} has a contractor. The system checks the contractor's availability, and list_open_slots returns only times that fit it. Offer only those times. A time that doesn't fit is refused.`;
      case "minimum_notice":
        return `Version ${entry.version}: the firm needs at least ${entry.parameters.hours} hours' notice for a change. list_open_slots returns only times that far ahead, and an earlier time is refused.`;
    }
  });

/** A plain description for staff pages. */
export const describeGuidance = (guidance: GuidanceParameters): string => {
  switch (guidance.kind) {
    case "contractor_availability":
      return `Before rebooking ${guidance.parameters.appointment_kind === "inspection" ? "an inspection" : "a policy review"} that has a contractor, check the contractor's availability and offer only times that fit`;
    case "minimum_notice":
      return `Offer and book only times at least ${guidance.parameters.hours} hours away`;
  }
};

export const GUIDANCE_KIND_LABEL: Record<GuidanceKind, string> = {
  contractor_availability: "Check the contractor's availability before rebooking",
  minimum_notice: "Give a minimum notice before a new time",
};

/** The reason the executor gives the model when guidance refuses a slot. Fixed text. */
export const GUIDANCE_REFUSAL: Record<GuidanceKind, string> = {
  contractor_availability: "That time does not fit the contractor's availability. Call list_open_slots for times that fit.",
  minimum_notice: "That time is too soon under the firm's guidance. Call list_open_slots for later times.",
};
