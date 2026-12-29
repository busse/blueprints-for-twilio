// Reads the ruling form. The only guidance it can produce is a kind from the
// fixed list with its typed parameters, read by readGuidanceParameters, the
// same function the assistant reads guidance with. The one text field is a
// note for supervisors, which goes on the ruling, where the assistant's
// account can't read it.

import { SUPERVISION_VERDICTS, type SupervisionVerdict } from "./flags";
import type { Ruling, StaffRuling } from "./database";
import { readGuidanceParameters } from "./guidance";

/** The guidance choice that publishes none. It's a choice of its own, so nobody makes it by leaving the form as it was. */
export const NO_GUIDANCE = "none";

/** What was posted, to fill the form in again after a refusal. An empty value wasn't chosen yet. */
export type RulingForm = { verdict: string; guidanceKind: string; appointmentKind: string; note: string };

export const EMPTY_RULING_FORM: RulingForm = { verdict: "", guidanceKind: "", appointmentKind: "inspection", note: "" };

/** The ruling in force, to change part of it. Guidance that was withdrawn isn't filled in, so saving a new note can't bring it back. */
export const formFromRuling = (ruling: StaffRuling): RulingForm => {
  const guidance = ruling.guidance?.status === "withdrawn" ? null : ruling.guidance?.guidance;
  return {
    verdict: ruling.verdict,
    guidanceKind: guidance?.kind ?? (ruling.verdict === "problem" && !ruling.guidance ? NO_GUIDANCE : ""),
    appointmentKind: guidance?.parameters.appointment_kind ?? EMPTY_RULING_FORM.appointmentKind,
    note: ruling.note ?? "",
  };
};

export type RulingReading = { ok: true; ruling: Omit<Ruling, "flagId">; seenRulingId: string | null } | { ok: false; values: RulingForm; message: string };

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const NOTE_LIMIT = 300;

const isVerdict = (value: string): value is SupervisionVerdict => (SUPERVISION_VERDICTS as readonly string[]).includes(value);

const textOf = (form: FormData, name: string): string => {
  const value = form.get(name);
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
};

export const readRulingForm = (form: FormData): RulingReading => {
  const values: RulingForm = {
    verdict: textOf(form, "verdict"),
    guidanceKind: textOf(form, "guidance_kind"),
    appointmentKind: textOf(form, "appointment_kind"),
    note: textOf(form, "note"),
  };
  const fail = (message: string): RulingReading => ({ ok: false, values, message: `${message} Nothing was saved.` });
  const seen = textOf(form, "seen_ruling");
  if (seen !== "none" && !UUID.test(seen)) return fail("The form was incomplete. Read the flag again, then rule on it.");
  if (!isVerdict(values.verdict)) return fail("Select No problem or A problem.");
  if (values.note.length > NOTE_LIMIT) return fail(`Keep the note to ${NOTE_LIMIT} characters or fewer.`);
  // A ruling of no problem has no guidance, and the page hides that part of the form.
  if (values.verdict === "problem" && values.guidanceKind === "") return fail("Select what the assistant should do from now on. If it carries on as before, this can happen again.");
  const publishes = values.verdict === "problem" && values.guidanceKind !== NO_GUIDANCE;
  const guidance = !publishes ? null : readGuidanceParameters(values.guidanceKind, { appointment_kind: values.appointmentKind });
  if (publishes && !guidance) return fail("Select the guidance and the appointments from the lists.");
  return {
    ok: true,
    ruling: { verdict: values.verdict, ...(values.note === "" ? {} : { note: values.note }), ...(guidance ? { guidance } : {}) },
    seenRulingId: seen === "none" ? null : seen,
  };
};
