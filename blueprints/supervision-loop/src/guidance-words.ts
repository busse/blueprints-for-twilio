// What guidance says to a supervisor, in fixed words. The pages and
// `make rule` share them. Pure logic, with no I/O.

import type { StaffGuidance } from "./database";
import type { GuidanceKind } from "./guidance";
import { APPOINTMENTS } from "./visit";

export const GUIDANCE_LABEL: Record<GuidanceKind, string> = { contractor_availability: "Offer only times in the contractor's hours" };

/** What the guidance makes the assistant do, in one or two plain sentences. */
export const effectOf = (entry: StaffGuidance): string =>
  `The assistant offers and books only times that fit the contractor's hours, for every ${APPOINTMENTS[entry.guidance.parameters.appointment_kind].one} that has a contractor. The database refuses any other time, for your staff too.`;

/** Two entries with one scope are versions of the same guidance. */
export const sameGuidance = (left: StaffGuidance, right: StaffGuidance): boolean =>
  left.guidance.kind === right.guidance.kind && left.guidance.parameters.appointment_kind === right.guidance.parameters.appointment_kind;

/** Said after a withdrawal, only when it ended the guidance for several rulings. */
export const endedForAll = (rulings: number): string[] => (rulings > 1 ? [`That ended it for all ${rulings} rulings that asked for it.`] : []);

/** Said only when several rulings ask for the guidance, because then one ruling can't end it. */
export const sharedBy = (rulings: number): string[] =>
  rulings > 1 ? [`${rulings} rulings ask for this guidance. Changing one of them doesn't end it. Withdrawing it ends it for all ${rulings}.`] : [];
