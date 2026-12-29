// The Supervision section's view models: pure functions from rows to what
// a page shows. They decide what to show, never what is allowed. Which
// controls appear follows src/domain/roles.ts, and the database checks
// every ruling and withdrawal again.

import { hasPermission, type MemberRole } from "../../domain/roles";
import {
  FLAG_RULE_LABEL,
  SEVERITY_LABEL,
  VERDICT_LABEL,
  isSeverity,
  isVerdict,
  type FlagRule,
  type SupervisionSeverity,
  type SupervisionVerdict,
} from "../../supervision/flags";
import {
  GUIDANCE_APPOINTMENT_KINDS,
  GUIDANCE_KIND_LABEL,
  GUIDANCE_KINDS,
  MINIMUM_NOTICE_HOURS,
  describeGuidance,
  guidanceScopeKey,
  isGuidanceKind,
  readGuidanceParameters,
  type GuidanceKind,
  type GuidanceParameters,
  type GuidanceStatus,
} from "../../supervision/guidance";
import { formatWhen } from "../format";
import { APPOINTMENT_STATUS, CHANNEL, OUTCOME, PROPOSAL_STATUS, HANDOFF_STATUS, type Labelled } from "../labels";
import type { MembershipRow } from "../rows";
import type { FlagRecords, FlagRow, GuidanceNoteRow, GuidanceRow, RulingRow } from "./data";

export type SupervisionReader = { userId: string; role: MemberRole; timeZone: string; now: Date };

const SEVERITY_TONE: Record<SupervisionSeverity, Labelled["tone"]> = { high: "attention", medium: "wait", low: "neutral" };

export const severityPill = (severity: SupervisionSeverity): Labelled => ({ label: `${SEVERITY_LABEL[severity]} severity`, tone: SEVERITY_TONE[severity] });

const VERDICT_TONE: Record<SupervisionVerdict, Labelled["tone"]> = { no_problem: "ok", problem: "attention" };

const GUIDANCE_STATUS: Record<GuidanceStatus, Labelled> = {
  active: { label: "Active", tone: "ok" },
  replaced: { label: "Replaced by a newer version", tone: "neutral" },
  withdrawn: { label: "Withdrawn", tone: "neutral" },
};

export const ruleLabel = (rule: string): string => FLAG_RULE_LABEL[rule as FlagRule] ?? "A rule this version of the app doesn't name";

const nameOf = (roster: readonly MembershipRow[], userId: string | null): string =>
  userId === null ? "Nobody" : (roster.find((member) => member.user_id === userId)?.display_name ?? "A former member");

/** The ruling in force on a flag: the one nothing superseded. */
const currentRulingOf = (rulings: readonly RulingRow[], flagId: string): RulingRow | null =>
  rulings.find((ruling) => ruling.flag_id === flagId && ruling.superseded_by === null) ?? null;

// ------------------------------------------------------------ list

export type FlagListItem = {
  id: string;
  href: string;
  rule: string;
  severity: Labelled;
  source: string;
  raised: string;
  policyholderName: string;
  claimNumber: string | null;
  ruling: Labelled | null;
};

export type SupervisionModel = { open: FlagListItem[]; ruled: FlagListItem[]; canRule: boolean };

export type SupervisionListRows = {
  flags: readonly FlagRow[];
  rulings: readonly RulingRow[];
  roster: readonly MembershipRow[];
  policyholders: readonly { id: string; full_name: string }[];
  claims: readonly { id: string; claim_number: string }[];
};

const SEVERITY_ORDER: Record<SupervisionSeverity, number> = { high: 0, medium: 1, low: 2 };

export const buildSupervision = (rows: SupervisionListRows, reader: SupervisionReader): SupervisionModel => {
  const item = (flag: FlagRow): FlagListItem => {
    const ruling = currentRulingOf(rows.rulings, flag.id);
    return {
      id: flag.id,
      href: `/console/supervision/flags/${flag.id}`,
      rule: ruleLabel(flag.rule),
      severity: severityPill(flag.severity),
      source: flag.source === "operator" ? `From Conversation Intelligence, ${flag.operator_name ?? "an operator"}` : `Raised by ${nameOf(rows.roster, flag.raised_by)}`,
      raised: formatWhen(flag.created_at, reader.timeZone),
      policyholderName: rows.policyholders.find((holder) => holder.id === flag.policyholder_id)?.full_name ?? "A conversation not linked to a policyholder",
      claimNumber: rows.claims.find((claim) => claim.id === flag.claim_id)?.claim_number ?? null,
      ruling: ruling ? { label: VERDICT_LABEL[ruling.verdict], tone: VERDICT_TONE[ruling.verdict] } : null,
    };
  };
  const open = rows.flags
    .filter((flag) => flag.state === "open")
    .sort((left, right) => SEVERITY_ORDER[left.severity] - SEVERITY_ORDER[right.severity] || right.created_at.localeCompare(left.created_at))
    .map(item);
  const ruled = rows.flags.filter((flag) => flag.state === "ruled").map(item);
  return { open, ruled, canRule: hasPermission(reader.role, "supervision.rule") };
};

// ------------------------------------------------------------ detail

export type RecordLine = { at: string; text: string; tone?: Labelled };

export type RulingItem = {
  verdict: Labelled;
  note: string | null;
  by: string;
  at: string;
  inForce: boolean;
  guidance: string[];
};

export type FlagDetailModel = {
  id: string;
  title: string;
  rule: string;
  severity: Labelled;
  state: Labelled;
  source: string;
  raisedAt: string;
  /** A hand-raised flag's note. Staff wrote it, and it's shown to staff only. */
  note: string | null;
  operatorName: string | null;
  /** The operator's validated result, field by field. Enums, booleans, and numbers only. */
  operatorFields: { label: string; value: string }[];
  policyholderName: string;
  claimNumber: string | null;
  appointment: { when: string; status: Labelled; contractor: string | null } | null;
  receipts: RecordLine[];
  changes: RecordLine[] | null;
  requests: RecordLine[];
  summaries: RecordLine[];
  rulings: RulingItem[];
  /** The ruling this page shows as the one in force. The form sends it, and null means there is none. */
  seenRulingId: string | null;
  canRule: boolean;
  /** The reader raised this flag by hand, so the database refuses their ruling. */
  ownFlag: boolean;
};

const fieldLabel = (key: string): string => key.replace(/_/g, " ").replace(/^./, (first) => first.toUpperCase());

/** Renders one validated value. Anything that isn't a short enum, boolean, or number is withheld. */
const fieldValue = (value: unknown): string => {
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (typeof value === "number" && Number.isFinite(value)) return value.toFixed(2).replace(/\.00$/, "");
  if (typeof value === "string" && /^[a-z_]{1,20}$/.test(value)) return value.replace(/_/g, " ");
  return "Withheld: not a value the operator definitions allow";
};

const auditLine = (action: string, detail: Record<string, unknown>, timeZone: string): string => {
  const at = (value: unknown) => (typeof value === "string" ? formatWhen(value, timeZone) : "an unknown time");
  const to = detail["to"];
  const from = detail["from"];
  if (action === "appointment.rescheduled" && typeof to === "object" && to !== null && typeof from === "object" && from !== null) {
    return `Moved from ${at((from as Record<string, unknown>)["starts_at"])} to ${at((to as Record<string, unknown>)["starts_at"])}`;
  }
  const words: Record<string, string> = {
    "appointment.confirmed": "Confirmed",
    "appointment.booked": "Booked",
    "appointment.cancelled": "Cancelled",
    "appointment.completed": "Marked completed",
  };
  return words[action] ?? action.replace(/[._]/g, " ");
};

export type FlagDetailRows = {
  flag: FlagRow;
  rulings: readonly RulingRow[];
  guidance: readonly GuidanceRow[];
  roster: readonly MembershipRow[];
  records: FlagRecords;
};

export const buildFlagDetail = (rows: FlagDetailRows, reader: SupervisionReader): FlagDetailModel => {
  const { flag, records } = rows;
  const zone = reader.timeZone;
  const appointment =
    records.appointments.find((candidate) => candidate.id === flag.appointment_id) ??
    (records.appointments.filter((candidate) => candidate.kind === "inspection").length === 1
      ? records.appointments.find((candidate) => candidate.kind === "inspection")
      : undefined);
  const claim = records.claims.find((candidate) => candidate.id === (flag.claim_id ?? appointment?.claim_id)) ?? null;
  const current = currentRulingOf(rows.rulings, flag.id);
  const flagRulings = rows.rulings.filter((ruling) => ruling.flag_id === flag.id);
  const ownFlag = flag.source === "person" && flag.raised_by === reader.userId;
  const result = flag.operator_result ?? {};
  return {
    id: flag.id,
    title: ruleLabel(flag.rule),
    rule: ruleLabel(flag.rule),
    severity: severityPill(flag.severity),
    state: flag.state === "open" ? { label: "Waiting for a ruling", tone: "wait" } : { label: "Ruled", tone: "ok" },
    source:
      flag.source === "operator"
        ? "Raised by a fixed rule in the app from a Twilio Conversation Intelligence result. No model decided to raise it."
        : `Raised by hand by ${nameOf(rows.roster, flag.raised_by)}.`,
    raisedAt: formatWhen(flag.created_at, zone),
    note: flag.note,
    operatorName: flag.operator_name,
    operatorFields: Object.entries(result).map(([key, value]) => ({ label: fieldLabel(key), value: fieldValue(value) })),
    policyholderName: records.policyholder?.full_name ?? "Not linked to a policyholder",
    claimNumber: claim?.claim_number ?? null,
    appointment: appointment
      ? {
          when: formatWhen(appointment.starts_at, zone),
          status: APPOINTMENT_STATUS[appointment.status],
          contractor: appointment.contractor_name,
        }
      : null,
    receipts: records.receipts.map((receipt) => ({
      at: formatWhen(receipt.created_at, zone),
      text: `${CHANNEL[receipt.channel]}: ${OUTCOME[receipt.outcome].label}, ${receipt.tool_calls === 1 ? "1 tool call" : `${receipt.tool_calls} tool calls`}`,
      tone: OUTCOME[receipt.outcome],
    })),
    changes:
      records.audit === null
        ? null
        : records.audit.map((row) => ({ at: formatWhen(row.created_at, zone), text: `${auditLine(row.action, row.detail, zone)}, by ${nameOf(rows.roster, row.actor_id)}` })),
    requests: [
      ...records.proposals.map((proposal) => ({
        at: formatWhen(proposal.created_at, zone),
        text: proposal.change === "move" && proposal.requested_starts_at ? `Proposal to move it to ${formatWhen(proposal.requested_starts_at, zone)}` : "Proposal to cancel it",
        tone: PROPOSAL_STATUS[proposal.status],
      })),
      ...records.handoffs.map((handoff) => ({ at: formatWhen(handoff.created_at, zone), text: `Handoff: ${handoff.summary}`, tone: HANDOFF_STATUS[handoff.status] })),
    ],
    summaries: records.intelligence.flatMap((event) =>
      event.summary ? [{ at: formatWhen(event.received_at, zone), text: `${event.operator_name ?? "An operator"}: ${event.summary}` }] : [],
    ),
    rulings: flagRulings.map((ruling) => ({
      verdict: { label: VERDICT_LABEL[ruling.verdict], tone: VERDICT_TONE[ruling.verdict] },
      note: ruling.note,
      by: nameOf(rows.roster, ruling.decided_by),
      at: formatWhen(ruling.decided_at, zone),
      inForce: ruling.superseded_by === null,
      guidance: rows.guidance
        .filter((entry) => entry.ruling_id === ruling.id)
        .flatMap((entry) => {
          const parsed = readGuidanceParameters(entry.kind, entry.parameters);
          return parsed ? [`Published guidance version ${entry.version}: ${describeGuidance(parsed)} (${GUIDANCE_STATUS[entry.status].label.toLowerCase()})`] : [];
        }),
    })),
    seenRulingId: current?.id ?? null,
    canRule: hasPermission(reader.role, "supervision.rule"),
    ownFlag,
  };
};

// ------------------------------------------------------------ guidance

export type GuidanceItem = {
  id: string;
  kind: string;
  description: string;
  version: number;
  status: Labelled;
  active: boolean;
  publishedBy: string;
  publishedAt: string;
  ended: string | null;
  note: string | null;
  flagHref: string | null;
  /** Said when several rulings asked for it: that one of them can't end it, or that a withdrawal ended it for all. */
  shared: string | null;
};

export type GuidanceModel = { active: GuidanceItem[]; history: GuidanceItem[]; canPublish: boolean };

/**
 * The rulings in force that asked for the same kind and scope as an active
 * entry. An older one can have asked for other hours of notice, and those
 * apply again if the newest ruling changes.
 */
const sharedLine = (active: GuidanceRow, rows: { guidance: readonly GuidanceRow[]; rulings: readonly RulingRow[] }): string | null => {
  const guidance = readGuidanceParameters(active.kind, active.parameters);
  if (!guidance) return null;
  const asked = rows.guidance.flatMap((entry) => {
    const parsed = readGuidanceParameters(entry.kind, entry.parameters);
    const inForce = rows.rulings.some((ruling) => ruling.id === entry.ruling_id && ruling.superseded_by === null);
    const isAnother = entry.id !== active.id && entry.status === "replaced" && inForce;
    return parsed && isAnother && guidanceScopeKey(parsed) === guidanceScopeKey(guidance) && parsed.kind === guidance.kind ? [parsed] : [];
  });
  if (asked.length === 0) return null;
  const total = asked.length + 1;
  return asked.every((parsed) => describeGuidance(parsed) === describeGuidance(guidance))
    ? `${total} rulings ask for this guidance. Changing one of them doesn't end it. Withdrawing it ends it for all ${total}.`
    : `${total} rulings ask for guidance of this kind, and the newest one counts. If that ruling changes, the next newest applies. Withdrawing it ends it for all ${total}.`;
};

/** A withdrawal ends every version that a ruling in force asked for, at one instant. */
const endedLine = (withdrawn: GuidanceRow, guidance: readonly GuidanceRow[]): string | null => {
  const scopeOf = (entry: GuidanceRow): string | null => {
    const parsed = readGuidanceParameters(entry.kind, entry.parameters);
    return parsed && `${parsed.kind}:${guidanceScopeKey(parsed)}`;
  };
  const total = guidance.filter((entry) => entry.status === "withdrawn" && entry.ended_at === withdrawn.ended_at && scopeOf(entry) === scopeOf(withdrawn)).length;
  return total > 1 ? `The withdrawal ended it for all ${total} rulings that asked for it.` : null;
};

export const buildGuidance = (
  rows: { guidance: readonly GuidanceRow[]; notes: readonly GuidanceNoteRow[]; rulings: readonly RulingRow[]; roster: readonly MembershipRow[] },
  reader: SupervisionReader,
): GuidanceModel => {
  const items = rows.guidance.flatMap((entry): GuidanceItem[] => {
    const parsed = readGuidanceParameters(entry.kind, entry.parameters);
    if (!parsed) return [];
    const ruling = rows.rulings.find((candidate) => candidate.id === entry.ruling_id);
    return [
      {
        id: entry.id,
        kind: GUIDANCE_KIND_LABEL[entry.kind],
        description: describeGuidance(parsed),
        version: entry.version,
        status: GUIDANCE_STATUS[entry.status],
        active: entry.status === "active",
        publishedBy: nameOf(rows.roster, entry.published_by),
        publishedAt: formatWhen(entry.published_at, reader.timeZone),
        ended: entry.ended_at ? `${GUIDANCE_STATUS[entry.status].label} on ${formatWhen(entry.ended_at, reader.timeZone)} by ${nameOf(rows.roster, entry.ended_by)}` : null,
        note: rows.notes.find((note) => note.guidance_id === entry.id)?.note ?? null,
        flagHref: ruling ? `/console/supervision/flags/${ruling.flag_id}` : null,
        shared: entry.status === "active" ? sharedLine(entry, rows) : entry.status === "withdrawn" ? endedLine(entry, rows.guidance) : null,
      },
    ];
  });
  return {
    active: items.filter((item) => item.active),
    history: items,
    canPublish: hasPermission(reader.role, "guidance.publish"),
  };
};

// ------------------------------------------------------------ the ruling form

export type RulingFormValues = {
  verdict: string;
  note: string;
  guidanceKind: string;
  appointmentKind: string;
  hours: string;
  guidanceNote: string;
};

export const EMPTY_RULING_FORM: RulingFormValues = {
  verdict: "",
  note: "",
  guidanceKind: "",
  appointmentKind: "inspection",
  hours: "24",
  guidanceNote: "",
};

export type RulingRequest = {
  /** The ruling the page showed as the one in force. Null means it showed none. */
  seenRulingId: string | null;
  verdict: SupervisionVerdict;
  note: string | null;
  guidance: GuidanceParameters | null;
  guidanceNote: string | null;
};

export type RulingFormReading = { ok: true; request: RulingRequest } | { ok: false; values: RulingFormValues; message: string };

const NOTE_LIMIT = 300;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** What the form sends for a flag that nobody had ruled on when the page loaded. */
export const NO_RULING = "none";

const textOf = (form: FormData, name: string): string => {
  const value = form.get(name);
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
};

/**
 * Reads the ruling form. The guidance a person can publish is a kind from
 * the fixed list with its typed parameters, read by the same function the
 * agent reads guidance with. Text fields are notes for staff only.
 */
export const readRulingForm = (form: FormData): RulingFormReading => {
  const values: RulingFormValues = {
    verdict: textOf(form, "verdict"),
    note: textOf(form, "note"),
    guidanceKind: textOf(form, "guidance_kind"),
    appointmentKind: textOf(form, "appointment_kind") || "inspection",
    hours: textOf(form, "hours"),
    guidanceNote: textOf(form, "guidance_note"),
  };
  const fail = (message: string): RulingFormReading => ({ ok: false, values, message });
  const seen = textOf(form, "seen_ruling");
  if (seen !== NO_RULING && !UUID_PATTERN.test(seen)) return fail("The form was incomplete. Read the flag again, then rule on it. Nothing was saved.");
  if (!isVerdict(values.verdict)) return fail("Select No problem or A problem, then select Record ruling. Nothing was saved.");
  if (values.note.length > NOTE_LIMIT || values.guidanceNote.length > NOTE_LIMIT) {
    return fail(`Keep each note to ${NOTE_LIMIT} characters or fewer. Nothing was saved.`);
  }
  let guidance: GuidanceParameters | null = null;
  if (values.guidanceKind !== "") {
    if (!isGuidanceKind(values.guidanceKind)) return fail("Select a guidance kind from the list. Nothing was saved.");
    if (values.verdict !== "problem") return fail("Only a ruling of A problem can publish guidance. Nothing was saved.");
    const parameters =
      values.guidanceKind === "contractor_availability"
        ? { appointment_kind: values.appointmentKind }
        : { hours: /^[0-9]{1,2}$/.test(values.hours) ? Number(values.hours) : Number.NaN };
    guidance = readGuidanceParameters(values.guidanceKind, parameters);
    if (!guidance) {
      return fail(
        values.guidanceKind === "minimum_notice"
          ? `Enter whole hours from ${MINIMUM_NOTICE_HOURS.min} to ${MINIMUM_NOTICE_HOURS.max} for the minimum notice. Nothing was saved.`
          : "Select which kind of appointment the guidance covers. Nothing was saved.",
      );
    }
  } else if (values.guidanceNote !== "") {
    return fail("A guidance note needs a guidance kind. Select one, or clear the note. Nothing was saved.");
  }
  return {
    ok: true,
    request: {
      seenRulingId: seen === NO_RULING ? null : seen,
      verdict: values.verdict,
      note: values.note === "" ? null : values.note,
      guidance,
      guidanceNote: guidance && values.guidanceNote !== "" ? values.guidanceNote : null,
    },
  };
};

export const GUIDANCE_KIND_OPTIONS: readonly { value: GuidanceKind; label: string }[] = GUIDANCE_KINDS.map((kind) => ({ value: kind, label: GUIDANCE_KIND_LABEL[kind] }));

export const APPOINTMENT_KIND_OPTIONS = GUIDANCE_APPOINTMENT_KINDS.map((kind) => ({ value: kind, label: kind === "inspection" ? "Inspections" : "Policy reviews" }));

// ------------------------------------------------------------ the hand-raised flag

export type RaiseFlagRequest = { policyholderId: string; appointmentId: string | null; severity: SupervisionSeverity; note: string };

export const readRaiseFlagForm = (form: FormData): { ok: true; request: RaiseFlagRequest } | { ok: false; message: string } => {
  const policyholderId = textOf(form, "policyholder_id");
  const appointmentId = textOf(form, "appointment_id");
  const severity = textOf(form, "severity");
  const note = textOf(form, "note");
  if (!UUID_PATTERN.test(policyholderId) || (appointmentId !== "" && !UUID_PATTERN.test(appointmentId))) {
    return { ok: false, message: "The conversation could not be read from the form. Return to Conversations and try again. Nothing was saved." };
  }
  if (!isSeverity(severity)) return { ok: false, message: "Select a severity, then select Raise flag. Nothing was saved." };
  if (note === "" || note.length > NOTE_LIMIT) {
    return { ok: false, message: `Say what went wrong in 1 to ${NOTE_LIMIT} characters, then select Raise flag. Nothing was saved.` };
  }
  return { ok: true, request: { policyholderId, appointmentId: appointmentId === "" ? null : appointmentId, severity, note } };
};
