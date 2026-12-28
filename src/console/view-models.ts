// View models: pure functions from the rows a page read to what the page
// shows. No I/O and no clock. The current time and the reader come in as
// arguments, so the tests build every page model from fixture rows.
//
// These functions decide what to show, never what is allowed. Which
// controls a page offers follows src/domain/roles.ts, and the database
// checks every write again.

import {
  actionsFrom,
  type AppointmentAction,
  type AppointmentStatus,
} from "../domain/appointments";
import {
  HANDOFF_ACTIONS,
  HANDOFF_STATUSES,
  isHandoffActionAllowed,
  type HandoffAction,
  type HandoffStatus,
} from "../domain/handoffs";
import { groupConversations, type ReceiptOutcome } from "../domain/outcomes";
import { LOCKED_PERSON_ONLY_TOPICS, type PolicyRule, type RequestTopic } from "../domain/policy";
import { canDecideProposal, isDecidable, type ProposalStatus } from "../domain/proposals";
import { canReadIntelligence, hasPermission, type MemberRole } from "../domain/roles";
import {
  addBusinessDays,
  addCalendarDays,
  localDateTime,
  sameLocalDate,
  zonedInstant,
  type LocalDate,
} from "../domain/time";
import {
  countOf,
  formatClock,
  formatDue,
  formatLocalWeekdayDate,
  formatMinutes,
  formatPhone,
  formatSeconds,
  formatSlot,
  formatTimeOfDay,
  formatTimeRange,
  formatWhen,
  isoDay,
} from "./format";
import {
  APPOINTMENT_KIND,
  APPOINTMENT_STATUS,
  CHANNEL,
  HANDOFF_REASON,
  HANDOFF_STATUS,
  LINE_OF_BUSINESS,
  OUTCOME,
  PROPOSAL_STATUS,
  RULE,
  TOPIC,
  type Labelled,
} from "./labels";
import type {
  AppointmentRow,
  Channel,
  ChannelConversationRow,
  ClaimRow,
  FirmPolicyRow,
  HandoffRow,
  IntelligenceRow,
  MembershipRow,
  PolicyholderRow,
  ProposalRow,
  ReceiptRow,
} from "./rows";
import type { ChangeRow } from "./changes";

/** Who is reading, when, and in which time zone. */
export type Reader = { userId: string; role: MemberRole; timeZone: string; now: Date };

const DAY_MS = 86_400_000;

/** How far back "recently" reaches on the Today page. */
export const RECENT_DAYS = 7;

/** How far back the Conversations page reads receipts. */
export const CONVERSATION_DAYS = 30;

export const sinceDays = (now: Date, days: number): string => new Date(now.getTime() - days * DAY_MS).toISOString();

// ------------------------------------------------------------ lookups

type Lookups = {
  nameByUserId: Map<string, string>;
  nameByMembershipId: Map<string, string>;
  claimById: Map<string, ClaimRow>;
  holderById: Map<string, PolicyholderRow>;
  appointmentById: Map<string, AppointmentRow>;
};

const lookups = (rows: {
  roster: readonly MembershipRow[];
  claims?: readonly ClaimRow[];
  policyholders?: readonly PolicyholderRow[];
  appointments?: readonly AppointmentRow[];
}): Lookups => ({
  nameByUserId: new Map(rows.roster.map((member) => [member.user_id, member.display_name])),
  nameByMembershipId: new Map(rows.roster.map((member) => [member.id, member.display_name])),
  claimById: new Map((rows.claims ?? []).map((claim) => [claim.id, claim])),
  holderById: new Map((rows.policyholders ?? []).map((holder) => [holder.id, holder])),
  appointmentById: new Map((rows.appointments ?? []).map((appointment) => [appointment.id, appointment])),
});

const personName = (names: Map<string, string>, userId: string | null): string =>
  userId === null ? "an automated job" : (names.get(userId) ?? "a former member of the firm");

const claimOfAppointment = (look: Lookups, appointmentId: string | null): ClaimRow | null => {
  if (appointmentId === null) return null;
  const appointment = look.appointmentById.get(appointmentId);
  return appointment ? (look.claimById.get(appointment.claim_id) ?? null) : null;
};

const holderName = (look: Lookups, claim: ClaimRow | null): string =>
  claim ? (look.holderById.get(claim.policyholder_id)?.full_name ?? "") : "";

/** The ids a page needs to read claims and policyholders for. */
export const claimIdsOf = (
  appointments: readonly AppointmentRow[],
  extra: readonly (string | null)[] = [],
): string[] => [
  ...new Set([...appointments.map((appointment) => appointment.claim_id), ...extra.filter((id): id is string => id !== null)]),
];

// ------------------------------------------------------------ shared pieces

const lowerFirst = (text: string): string => text.charAt(0).toLowerCase() + text.slice(1);

/** Weekend visit, or Different adjuster and outside the adjuster's territory. */
export const describeRules = (rules: readonly PolicyRule[]): string => {
  const labels = rules.map((rule, index) => (index === 0 ? RULE[rule] : lowerFirst(RULE[rule])));
  if (labels.length <= 1) return labels[0] ?? "";
  return `${labels.slice(0, -1).join(", ")} and ${labels[labels.length - 1]}`;
};

/** What a proposal asks for, in a few words. */
export const proposalTitle = (proposal: ProposalRow, look: Pick<Lookups, "nameByMembershipId" | "appointmentById">, timeZone: string): string => {
  if (proposal.change === "cancel") return "Cancel the inspection";
  if (!proposal.requested_starts_at) return "Move the inspection";
  const day = formatLocalWeekdayDate(localDateTime(new Date(proposal.requested_starts_at), timeZone));
  const appointment = look.appointmentById.get(proposal.appointment_id);
  const adjuster =
    proposal.requested_adjuster_id && appointment && proposal.requested_adjuster_id !== appointment.adjuster_id
      ? look.nameByMembershipId.get(proposal.requested_adjuster_id)
      : undefined;
  return adjuster ? `Move to ${day} with ${adjuster}` : `Move to ${day}`;
};

/** A pending proposal past its expiry time. The database no longer accepts a decision on it. */
const isOverdue = (proposal: ProposalRow, now: Date): boolean =>
  proposal.status === PENDING && !isDecidable(proposal.status, proposal.expires_at, now);

const PENDING: ProposalStatus = "pending";

const OVERDUE: Labelled = { label: "Past its deadline", tone: "attention" };

const proposalStatusOf = (proposal: ProposalRow, now: Date): Labelled =>
  isOverdue(proposal, now) ? OVERDUE : PROPOSAL_STATUS[proposal.status];

// ------------------------------------------------------------ today

export type Figure = { label: string; value: string; detail: string };

export type VisitItem = {
  id: string;
  timeRange: string;
  claimNumber: string;
  policyholderName: string;
  kind: string;
  status: Labelled;
  contractorName: string | null;
  change: string | null;
  actions: AppointmentAction[];
};

export type AdjusterGroup = { name: string; visits: VisitItem[] };

export type DayGroup = { key: string; heading: string; adjusters: AdjusterGroup[]; visits: number };

export type AttentionItem = {
  kind: "approval" | "handoff";
  id: string;
  href: string;
  claimNumber: string | null;
  subject: string;
  why: string;
  due: string;
};

/**
 * under   fewer visits booked than the limit
 * full    exactly the limit, so the adjuster takes no more that day
 * over    more than the limit, which a person's direct booking can do
 */
export type LoadState = "under" | "full" | "over";

export type AdjusterLoad = { name: string; booked: number; limit: number; summary: string; state: Labelled & { key: LoadState } };

export type LoadDay = { key: string; heading: string; adjusters: AdjusterLoad[] };

/** Each adjuster's booked visits against the firm's visits per adjuster per day, for today and the next working day. */
export type LoadModel = { limit: number; days: LoadDay[] };

export type TodayModel = {
  dateHeading: string;
  figures: Figure[];
  days: DayGroup[];
  attention: AttentionItem[];
  /** Null when the firm's policy row could not be read. */
  load: LoadModel | null;
};

export type TodayRows = {
  roster: readonly MembershipRow[];
  appointments: readonly AppointmentRow[];
  claims: readonly ClaimRow[];
  policyholders: readonly PolicyholderRow[];
  proposals: readonly ProposalRow[];
  handoffs: readonly HandoffRow[];
  receipts: readonly ReceiptRow[];
  /** Who or what changed the listed visits, from appointment_changes, for every role that may see them. */
  changes: readonly ChangeRow[];
  /** The firm's policy, for the visits per adjuster per day. Every member reads it. */
  policy: FirmPolicyRow | null;
};

/** The first and last instant the Today page reads: today and the next working day, in the firm's zone. */
export const todayWindow = (now: Date, timeZone: string): { today: LocalDate; next: LocalDate; from: string; until: string } => {
  const today = localDateTime(now, timeZone);
  const todayDate = { year: today.year, month: today.month, day: today.day };
  const next = addBusinessDays(todayDate, 1);
  return {
    today: todayDate,
    next,
    from: zonedInstant(todayDate, "00:00", timeZone).toISOString(),
    until: zonedInstant(addCalendarDays(next, 1), "00:00", timeZone).toISOString(),
  };
};

const CANCELLED: AppointmentStatus = "cancelled";
const COUNTS_AS_CONFIRMED: readonly AppointmentStatus[] = ["confirmed", "completed"];
const CHANGE_PHRASE: Record<string, (actor: string) => string> = {
  "appointment.booked": (actor) => `Booked by ${actor}`,
  "appointment.rescheduled": (actor) => `Rebooked by ${actor}`,
  "appointment.confirmed": (actor) => `Confirmed by ${actor}`,
  "appointment.completed": (actor) => `Marked completed by ${actor}`,
  "appointment.cancelled": (actor) => `Cancelled by ${actor}`,
  "proposal.created": (actor) => `Proposal filed by ${actor}`,
  "proposal.approved": (actor) => `Proposal approved by ${actor}`,
  "proposal.declined": (actor) => `Proposal declined by ${actor}`,
  "proposal.expired": () => "Proposal expired with nobody deciding it",
};

/** One change in words: who or what made it, from appointment_changes. Never the audit row's detail. */
const changeText = (change: ChangeRow): string | null => {
  const phrase = CHANGE_PHRASE[change.action];
  if (!phrase) return null;
  const actor = change.actor_kind === "job" ? "a scheduled job" : (change.actor_name ?? "a former member of the firm");
  return phrase(actor);
};

type Change = { at: string; text: string };

const latest = (changes: readonly Change[]): Change | null =>
  changes.reduce<Change | null>((best, change) => (best === null || change.at > best.at ? change : best), null);

/**
 * The most recent change to an appointment in the last 7 days, from
 * appointment_changes, which gives every role that may see the visit the
 * action, who made it, and when.
 */
const recentChangeOf = (appointment: AppointmentRow, rows: TodayRows, reader: Reader): string | null => {
  const since = sinceDays(reader.now, RECENT_DAYS);
  const changes = rows.changes
    .filter((change) => change.appointment_id === appointment.id && change.changed_at >= since)
    .flatMap((change) => {
      const text = changeText(change);
      return text ? [{ at: change.changed_at, text }] : [];
    });
  const found = latest(changes);
  return found ? `${found.text}, ${formatDue(found.at, reader.timeZone, reader.now)}` : null;
};

/** The appointment actions a role may take from the Today page. A visit is cancelled by approving a proposal to cancel it. */
export const todayActionsFor = (role: MemberRole): AppointmentAction[] =>
  (["confirm", "complete"] as const).filter((action) =>
    hasPermission(role, action === "confirm" ? "appointments.confirm" : "appointments.complete"),
  );

const LOAD_STATE: Record<LoadState, Labelled & { key: LoadState }> = {
  under: { key: "under", label: "Has room", tone: "ok" },
  full: { key: "full", label: "At the limit", tone: "wait" },
  over: { key: "over", label: "Over the limit", tone: "attention" },
};

/**
 * Booked visits per adjuster on one day, against the limit. A visit counts
 * unless it was cancelled, the same count the database keeps when it
 * checks a different time against the limit. Every active adjuster is
 * listed, plus anyone else with a visit that day.
 */
export const adjusterLoadFor = (
  appointments: readonly AppointmentRow[],
  roster: readonly MembershipRow[],
  limit: number,
): AdjusterLoad[] => {
  const booked = new Map<string, number>();
  for (const appointment of appointments) {
    if (appointment.status === CANCELLED) continue;
    booked.set(appointment.adjuster_id, (booked.get(appointment.adjuster_id) ?? 0) + 1);
  }
  const ids = new Set([
    ...roster.filter((member) => member.role === "adjuster" && member.active).map((member) => member.id),
    ...booked.keys(),
  ]);
  const names = new Map(roster.map((member) => [member.id, member.display_name]));
  return [...ids]
    .map((id) => {
      const count = booked.get(id) ?? 0;
      const state: LoadState = count > limit ? "over" : count === limit ? "full" : "under";
      return {
        name: names.get(id) ?? "An adjuster no longer listed",
        booked: count,
        limit,
        summary: `${countOf(count, "visit")} of ${limit}`,
        state: LOAD_STATE[state],
      };
    })
    .sort((left, right) => left.name.localeCompare(right.name));
};

export const buildToday = (rows: TodayRows, reader: Reader): TodayModel => {
  const look = lookups(rows);
  const window = todayWindow(reader.now, reader.timeZone);
  const allowed = todayActionsFor(reader.role);
  const onDay = (day: LocalDate) =>
    rows.appointments.filter((appointment) => sameLocalDate(localDateTime(new Date(appointment.starts_at), reader.timeZone), day));

  const toVisit = (appointment: AppointmentRow): VisitItem => {
    const claim = look.claimById.get(appointment.claim_id) ?? null;
    return {
      id: appointment.id,
      timeRange: formatTimeRange(appointment.starts_at, appointment.ends_at, reader.timeZone),
      claimNumber: claim?.claim_number ?? "",
      policyholderName: holderName(look, claim),
      kind: APPOINTMENT_KIND[appointment.kind],
      status: APPOINTMENT_STATUS[appointment.status],
      contractorName: appointment.contractor_name,
      change: recentChangeOf(appointment, rows, reader),
      actions: actionsFrom(appointment.status).filter((action) => allowed.includes(action)),
    };
  };

  const dayGroup = (day: LocalDate, prefix: string): DayGroup => {
    const appointments = onDay(day);
    const byAdjuster = new Map<string, AppointmentRow[]>();
    for (const appointment of appointments) {
      byAdjuster.set(appointment.adjuster_id, [...(byAdjuster.get(appointment.adjuster_id) ?? []), appointment]);
    }
    const adjusters = [...byAdjuster.entries()]
      .map(([adjusterId, list]) => ({
        name: look.nameByMembershipId.get(adjusterId) ?? "An adjuster no longer listed",
        visits: [...list].sort((left, right) => left.starts_at.localeCompare(right.starts_at)).map(toVisit),
      }))
      .sort((left, right) => left.name.localeCompare(right.name));
    const weekdayDate = formatLocalWeekdayDate({ ...day, isoWeekday: localDateTime(zonedInstant(day, "12:00", reader.timeZone), reader.timeZone).isoWeekday });
    return { key: isoDay(day), heading: `${prefix}${weekdayDate}`, adjusters, visits: appointments.length };
  };

  const todayInspections = onDay(window.today).filter(
    (appointment) => appointment.kind === "inspection" && appointment.status !== CANCELLED,
  );
  const nextInspections = onDay(window.next).filter(
    (appointment) => appointment.kind === "inspection" && appointment.status !== CANCELLED,
  );
  const confirmed = todayInspections.filter((appointment) => COUNTS_AS_CONFIRMED.includes(appointment.status)).length;
  const since = sinceDays(reader.now, RECENT_DAYS);
  const rebooked = new Set(
    rows.receipts
      .filter((receipt) => receipt.outcome === "rescheduled" && receipt.created_at >= since && receipt.appointment_id)
      .map((receipt) => receipt.appointment_id),
  ).size;
  const decidable = rows.proposals
    .filter((proposal) => isDecidable(proposal.status, proposal.expires_at, reader.now))
    .sort((left, right) => left.expires_at.localeCompare(right.expires_at));
  const openHandoffs = rows.handoffs
    .filter((handoff) => handoff.status === OPEN)
    .sort((left, right) => left.created_at.localeCompare(right.created_at));

  const nextHeading = formatLocalWeekdayDate({
    ...window.next,
    isoWeekday: localDateTime(zonedInstant(window.next, "12:00", reader.timeZone), reader.timeZone).isoWeekday,
  });

  const days = [dayGroup(window.today, "Today, "), dayGroup(window.next, "")];
  const limit = rows.policy?.adjuster_daily_visits ?? null;

  const attention: AttentionItem[] = [
    ...decidable.map((proposal) => {
      const claim = claimOfAppointment(look, proposal.appointment_id);
      return {
        kind: "approval" as const,
        id: proposal.id,
        href: `/console/approvals/${proposal.id}`,
        claimNumber: claim?.claim_number ?? null,
        subject: holderName(look, claim),
        why: `${proposalTitle(proposal, look, reader.timeZone)}. ${describeRules(proposal.rules)}.`,
        due: `Due ${formatDue(proposal.expires_at, reader.timeZone, reader.now)}`,
      };
    }),
    ...openHandoffs.map((handoff) => {
      const claim = handoff.claim_id ? (look.claimById.get(handoff.claim_id) ?? null) : null;
      return {
        kind: "handoff" as const,
        id: handoff.id,
        href: `/console/handoffs#handoff-${handoff.id}`,
        claimNumber: claim?.claim_number ?? null,
        subject: handoffSubject(handoff, look),
        why: handoff.topic ? `${HANDOFF_REASON[handoff.reason]}: ${TOPIC[handoff.topic].toLowerCase()}.` : `${HANDOFF_REASON[handoff.reason]}.`,
        due: `Waiting since ${formatDue(handoff.created_at, reader.timeZone, reader.now)}`,
      };
    }),
  ];

  return {
    dateHeading: formatLocalWeekdayDate(localDateTime(reader.now, reader.timeZone)),
    figures: [
      {
        label: "Inspections today",
        value: String(todayInspections.length),
        detail: `${countOf(nextInspections.length, "inspection")} on ${nextHeading.split(",")[0]}`,
      },
      {
        label: "Confirmed",
        value: String(confirmed),
        detail: todayInspections.length === 0 ? "No inspections today" : `Of ${todayInspections.length} today`,
      },
      {
        label: "Rebooked by the assistant",
        value: String(rebooked),
        detail: `Within policy, last ${RECENT_DAYS} days`,
      },
      {
        label: "Waiting on a person",
        value: String(decidable.length + openHandoffs.length),
        detail: `${countOf(decidable.length, "approval")}, ${countOf(openHandoffs.length, "handoff")}`,
      },
    ],
    days,
    attention,
    load:
      limit === null
        ? null
        : {
            limit,
            days: [window.today, window.next].map((day, index) => ({
              key: days[index]!.key,
              heading: days[index]!.heading,
              adjusters: adjusterLoadFor(onDay(day), rows.roster, limit),
            })),
          },
  };
};


// ------------------------------------------------------------ approvals

export type ApprovalSummary = {
  id: string;
  href: string;
  title: string;
  claimNumber: string;
  policyholderName: string;
  rules: string;
  due: string;
  status: Labelled;
  filedBy: string;
  outcome: string | null;
};

export type ApprovalsModel = {
  pending: ApprovalSummary[];
  history: ApprovalSummary[];
  /** Only people who may decide a proposal can add a passkey. */
  usesPasskeys: boolean;
};

export type ApprovalRows = {
  roster: readonly MembershipRow[];
  proposals: readonly ProposalRow[];
  appointments: readonly AppointmentRow[];
  claims: readonly ClaimRow[];
  policyholders: readonly PolicyholderRow[];
};

const outcomeLine = (proposal: ProposalRow, look: Lookups, reader: Reader): string | null => {
  if (isOverdue(proposal, reader.now)) {
    return `Nobody decided it by ${formatWhen(proposal.expires_at, reader.timeZone)}, so it can no longer be decided. Its default, decline, is recorded the next time the expiry job runs, within a minute.`;
  }
  if (proposal.decided_at === null) return null;
  if (proposal.decided_by === null) {
    return `Expired ${formatWhen(proposal.decided_at, reader.timeZone)} with nobody deciding it, so it was declined.`;
  }
  const verb =
    proposal.status === "approved" ? (proposal.approved_starts_at ? "Approved with a different time" : "Approved") : "Declined";
  return `${verb} by ${personName(look.nameByUserId, proposal.decided_by)}, ${formatWhen(proposal.decided_at, reader.timeZone)}.`;
};

const summaryOf = (proposal: ProposalRow, look: Lookups, reader: Reader): ApprovalSummary => {
  const claim = claimOfAppointment(look, proposal.appointment_id);
  return {
    id: proposal.id,
    href: `/console/approvals/${proposal.id}`,
    title: proposalTitle(proposal, look, reader.timeZone),
    claimNumber: claim?.claim_number ?? "",
    policyholderName: holderName(look, claim),
    rules: describeRules(proposal.rules),
    due: `Due ${formatDue(proposal.expires_at, reader.timeZone, reader.now)}`,
    status: proposalStatusOf(proposal, reader.now),
    filedBy: personName(look.nameByUserId, proposal.created_by),
    outcome: outcomeLine(proposal, look, reader),
  };
};

export const buildApprovals = (rows: ApprovalRows, reader: Reader): ApprovalsModel => {
  const look = lookups(rows);
  const pending = rows.proposals
    .filter((proposal) => isDecidable(proposal.status, proposal.expires_at, reader.now))
    .sort((left, right) => left.expires_at.localeCompare(right.expires_at));
  const settledAt = (proposal: ProposalRow) => proposal.decided_at ?? proposal.expires_at;
  const history = rows.proposals
    .filter((proposal) => !isDecidable(proposal.status, proposal.expires_at, reader.now))
    .sort((left, right) => settledAt(right).localeCompare(settledAt(left)));
  return {
    pending: pending.map((proposal) => summaryOf(proposal, look, reader)),
    history: history.map((proposal) => summaryOf(proposal, look, reader)),
    usesPasskeys: hasPermission(reader.role, "proposals.decide"),
  };
};

export type EvidenceLine = { label: string; value: string };

export type ApprovalDetailModel = ApprovalSummary & {
  lineOfBusiness: string;
  /** "Current time" while it waits, "Time when filed" once settled. */
  timeLabel: string;
  current: string;
  currentAdjuster: string;
  /** Once settled: where the inspection is now, and what the decision did. Null while it waits. */
  inspectionNow: string | null;
  result: string | null;
  /** How the decision was signed: the passkey's name and when it was added, or the path used. */
  signedWith: string | null;
  requested: string;
  requestedAdjuster: string | null;
  /** The time a supervisor approved in place of the requested one, with its adjuster, or null. */
  approvedInstead: string | null;
  /** The page for choosing a different time, while the reader may decide a request to move, or null. */
  alternativeHref: string | null;
  ruleExplanations: { label: string; explanation: string }[];
  evidence: EvidenceLine[];
  evidenceSkipped: number;
  recommendation: string;
  filedAt: string;
  expires: string;
  ifNobodyAnswers: string;
  /** Pending and before its deadline, so the database still accepts a decision. */
  waiting: boolean;
  /** The link to the settled proposal's A2H messages, for the roles that may read them, or null. */
  a2hHref: string | null;
  decision: { canDecide: true } | { canDecide: false; reason: string };
};

const EVIDENCE_LABEL: Record<string, string> = {
  request: "What the policyholder asked for",
  policyholder_message: "The policyholder's message",
  request_summary: "The assistant's summary",
  requested_day: "Day, as the policyholder said it",
  requested_time: "Time, as the policyholder said it",
  channel: "Channel",
  source: "Source",
};

const EVIDENCE_ORDER = Object.keys(EVIDENCE_LABEL);

const humanizeKey = (key: string): string => {
  const words = key.replace(/[_-]+/g, " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
};

/** The evidence recorded with a proposal, text and numbers only, known fields first. */
export const evidenceLines = (evidence: Record<string, unknown>): { lines: EvidenceLine[]; skipped: number } => {
  const entries = Object.entries(evidence).sort(([left], [right]) => {
    const leftIndex = EVIDENCE_ORDER.indexOf(left);
    const rightIndex = EVIDENCE_ORDER.indexOf(right);
    return (leftIndex === -1 ? 99 : leftIndex) - (rightIndex === -1 ? 99 : rightIndex) || left.localeCompare(right);
  });
  const lines: EvidenceLine[] = [];
  let skipped = 0;
  for (const [key, value] of entries) {
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      const text =
        key === "channel" && (value === "sms" || value === "voice") ? CHANNEL[value] : String(value);
      lines.push({ label: EVIDENCE_LABEL[key] ?? humanizeKey(key), value: text });
    } else {
      skipped += 1;
    }
  }
  return { lines, skipped };
};

const ruleExplanation = (
  rule: PolicyRule,
  appointment: AppointmentRow | undefined,
  policy: FirmPolicyRow | null,
  timeZone: string,
): string => {
  switch (rule) {
    case "past_deadline":
      return appointment?.inspection_deadline
        ? `The requested time ends after the inspection deadline, ${formatWhen(appointment.inspection_deadline, timeZone)}.`
        : "The requested time ends after the inspection deadline.";
    case "weekend":
      return "The requested time falls on a weekend, and weekend visits needed a supervisor's approval when this was filed.";
    case "outside_business_hours":
      return policy
        ? `The requested time falls outside business hours. The firm's hours are ${formatTimeOfDay(policy.business_hours_start)}–${formatTimeOfDay(policy.business_hours_end)}.`
        : "The requested time falls outside the firm's business hours.";
    case "different_adjuster":
      return "The request moves the visit to another adjuster, which needed a supervisor's approval when this was filed.";
    case "out_of_territory":
      return "The requested adjuster does not cover the policyholder's postal code.";
    case "cancellation":
      return "Cancelling an inspection always needs a supervisor's approval.";
  }
};

export type ApprovalDetailRows = ApprovalRows & { policy: FirmPolicyRow | null };

export const buildApprovalDetail = (
  proposal: ProposalRow,
  rows: ApprovalDetailRows,
  reader: Reader,
): ApprovalDetailModel => {
  const look = lookups(rows);
  const summary = summaryOf(proposal, look, reader);
  const appointment = look.appointmentById.get(proposal.appointment_id);
  const claim = claimOfAppointment(look, proposal.appointment_id);
  const adjusterName = (id: string) => look.nameByMembershipId.get(id) ?? "An adjuster no longer listed";
  const nowSlot = appointment ? formatSlot(appointment.starts_at, appointment.ends_at, reader.timeZone) : "Unknown";
  const nowAdjuster = appointment ? adjusterName(appointment.adjuster_id) : "Unknown";
  const settled = !isDecidable(proposal.status, proposal.expires_at, reader.now);
  // Once settled, the inspection may have moved, so show its time when the
  // proposal was filed. Rows from before that was kept fall back to now.
  const filedSlot =
    proposal.original_starts_at && proposal.original_ends_at
      ? formatSlot(proposal.original_starts_at, proposal.original_ends_at, reader.timeZone)
      : nowSlot;
  const filedAdjuster = proposal.original_adjuster_id ? adjusterName(proposal.original_adjuster_id) : nowAdjuster;
  const currentSlot = settled ? filedSlot : nowSlot;
  const currentAdjuster = settled ? filedAdjuster : nowAdjuster;
  const inspectionNow = !settled
    ? null
    : appointment?.status === "cancelled"
      ? "Cancelled"
      : `${nowSlot}, with ${nowAdjuster}`;
  const result = !settled
    ? null
    : proposal.status === "approved"
      ? proposal.change === "cancel"
        ? "Approved, so the inspection was cancelled."
        : proposal.approved_starts_at
          ? "Approved with a different time, so the inspection moved to the approved time and not the requested one."
          : "Approved, so the inspection moved to the requested time."
      : proposal.status === "declined"
        ? "Declined, so the inspection kept its time when filed."
        : "Nobody decided it by the deadline, so it was declined by default and the inspection kept its time when filed.";
  const signedWith =
    proposal.decided_with === "passkey"
      ? proposal.decided_credential_label
        ? `Signed with the passkey "${proposal.decided_credential_label}"${
            proposal.decided_credential_created_at
              ? `, added ${formatWhen(proposal.decided_credential_created_at, reader.timeZone)}`
              : ""
          }.`
        : "Signed with a passkey."
      : proposal.decided_with === "session"
        ? "Decided on the signed-in session, with no passkey, while session sign-off was on."
        : proposal.decided_with === "recorded"
          ? "Recorded as history when the synthetic data was built, with no passkey."
          : null;
  const requested =
    proposal.change === "cancel"
      ? "Cancel the inspection"
      : proposal.requested_starts_at && proposal.requested_ends_at
        ? formatSlot(proposal.requested_starts_at, proposal.requested_ends_at, reader.timeZone)
        : "A new time";
  const requestedAdjuster =
    proposal.change === "move" && proposal.requested_adjuster_id
      ? (look.nameByMembershipId.get(proposal.requested_adjuster_id) ?? "An adjuster no longer listed")
      : null;
  const approvedInstead =
    proposal.approved_starts_at && proposal.approved_ends_at
      ? `${formatSlot(proposal.approved_starts_at, proposal.approved_ends_at, reader.timeZone)}${
          proposal.approved_adjuster_id ? `, with ${adjusterName(proposal.approved_adjuster_id)}` : ""
        }`
      : null;
  const { lines, skipped } = evidenceLines(proposal.evidence);
  const filer = personName(look.nameByUserId, proposal.created_by);
  const recommendation =
    proposal.recommendation === "approve"
      ? `${filer} recommends approving this request.`
      : `${filer} recommends declining this request.`;
  const due = formatWhen(proposal.expires_at, reader.timeZone);
  const keeps = proposal.change === "cancel" ? "the inspection stays booked" : `the inspection stays on ${currentSlot}`;
  const ifNobodyAnswers =
    proposal.default_outcome === "decline"
      ? `If nobody decides by ${due}, the proposal is declined and ${keeps}.`
      : `If nobody decides by ${due}, the default outcome applies.`;

  let decision: ApprovalDetailModel["decision"];
  if (proposal.status !== PENDING) {
    decision = { canDecide: false, reason: "This proposal is already settled, so there is nothing to decide." };
  } else if (!isDecidable(proposal.status, proposal.expires_at, reader.now)) {
    decision = { canDecide: false, reason: `This proposal passed its deadline, ${due}, so it can no longer be decided.` };
  } else if (!hasPermission(reader.role, "proposals.decide")) {
    decision = { canDecide: false, reason: "Your role can read proposals. A supervisor or an admin of your firm decides them." };
  } else if (!canDecideProposal({ status: proposal.status, expiresAt: proposal.expires_at, createdBy: proposal.created_by }, reader.userId, reader.now)) {
    decision = {
      canDecide: false,
      reason: "You filed this proposal, so you cannot decide it. Another supervisor or an admin of your firm must decide it.",
    };
  } else {
    decision = { canDecide: true };
  }

  return {
    ...summary,
    lineOfBusiness: claim ? LINE_OF_BUSINESS[claim.line_of_business] : "",
    timeLabel: settled ? "Time when filed" : "Current time",
    current: currentSlot,
    currentAdjuster,
    inspectionNow,
    result,
    signedWith,
    requested,
    requestedAdjuster,
    approvedInstead,
    alternativeHref: decision.canDecide && proposal.change === "move" ? `/console/approvals/${proposal.id}/alternative` : null,
    ruleExplanations: proposal.rules.map((rule) => ({
      label: RULE[rule],
      explanation: ruleExplanation(rule, appointment, rows.policy, reader.timeZone),
    })),
    evidence: lines,
    evidenceSkipped: skipped,
    recommendation,
    filedAt: formatWhen(proposal.created_at, reader.timeZone),
    expires: due,
    ifNobodyAnswers,
    waiting: isDecidable(proposal.status, proposal.expires_at, reader.now),
    decision,
    a2hHref: proposal.status !== PENDING && A2H_RECORD_ROLES.includes(reader.role) ? `/console/approvals/${proposal.id}/a2h` : null,
  };
};

/**
 * The roles that read a settled proposal's A2H messages. proposal_a2h_record
 * holds the same list in the database and refuses anyone else with 42501.
 */
export const A2H_RECORD_ROLES: readonly MemberRole[] = ["admin", "supervisor"];

// ------------------------------------------------------------ handoffs

const OPEN: HandoffStatus = "open";
const CLOSED: HandoffStatus = "closed";

export type HandoffItem = {
  id: string;
  subject: string;
  claimNumber: string | null;
  fromUnknownNumber: boolean;
  reason: string;
  topic: string | null;
  channel: string;
  summary: string;
  status: Labelled;
  received: string;
  claimedLine: string | null;
  closedLine: string | null;
  actions: HandoffAction[];
};

export type HandoffsModel = {
  tab: HandoffStatus;
  counts: Record<HandoffStatus, number>;
  items: HandoffItem[];
  canManage: boolean;
};

export type HandoffRows = {
  roster: readonly MembershipRow[];
  handoffs: readonly HandoffRow[];
  claims: readonly ClaimRow[];
  policyholders: readonly PolicyholderRow[];
};

const handoffSubject = (handoff: HandoffRow, look: Lookups): string => {
  if (handoff.policyholder_id === null) {
    return handoff.contact_phone ? `${formatPhone(handoff.contact_phone)}, a number not on file` : "A number not on file";
  }
  return look.holderById.get(handoff.policyholder_id)?.full_name ?? "A policyholder";
};

export const isHandoffStatus = (value: string | undefined): value is HandoffStatus =>
  value !== undefined && (HANDOFF_STATUSES as readonly string[]).includes(value);

export const buildHandoffs = (rows: HandoffRows, tab: HandoffStatus, reader: Reader): HandoffsModel => {
  const look = lookups(rows);
  const canManage = hasPermission(reader.role, "handoffs.manage");
  const counts = Object.fromEntries(
    HANDOFF_STATUSES.map((status) => [status, rows.handoffs.filter((handoff) => handoff.status === status).length]),
  ) as Record<HandoffStatus, number>;
  const inTab = rows.handoffs
    .filter((handoff) => handoff.status === tab)
    .sort((left, right) =>
      tab === CLOSED
        ? (right.closed_at ?? "").localeCompare(left.closed_at ?? "")
        : left.created_at.localeCompare(right.created_at),
    );
  return {
    tab,
    counts,
    canManage,
    items: inTab.map((handoff) => ({
      id: handoff.id,
      subject: handoffSubject(handoff, look),
      claimNumber: handoff.claim_id ? (look.claimById.get(handoff.claim_id)?.claim_number ?? null) : null,
      fromUnknownNumber: handoff.policyholder_id === null,
      reason: HANDOFF_REASON[handoff.reason],
      topic: handoff.topic ? TOPIC[handoff.topic] : null,
      channel: CHANNEL[handoff.channel],
      summary: handoff.summary,
      status: HANDOFF_STATUS[handoff.status],
      received: formatDue(handoff.created_at, reader.timeZone, reader.now),
      claimedLine:
        handoff.claimed_at !== null
          ? `Claimed by ${personName(look.nameByUserId, handoff.claimed_by)}, ${formatDue(handoff.claimed_at, reader.timeZone, reader.now)}`
          : null,
      closedLine:
        handoff.closed_at !== null
          ? `Closed by ${personName(look.nameByUserId, handoff.closed_by)}, ${formatDue(handoff.closed_at, reader.timeZone, reader.now)}`
          : null,
      actions: canManage ? HANDOFF_ACTIONS.filter((action) => isHandoffActionAllowed(handoff.status, action)) : [],
    })),
  };
};

// ------------------------------------------------------------ conversations

export type TurnLine = {
  at: string;
  outcome: Labelled;
  tokens: string;
  toolCalls: number;
  /** What the turn's time went on, where the receipt recorded it. */
  timing: string;
  cost: number;
  partial: boolean;
};

export type ConversationItem = {
  key: string;
  policyholderName: string;
  claimNumber: string;
  channel: string;
  started: string;
  lastTurn: string;
  turns: number;
  toolCalls: number;
  callLength: string | null;
  outcome: Labelled;
  costMicroUsd: number;
  partial: boolean;
  personNeeded: string;
  /**
   * Handoffs for this policyholder that nobody has closed. Receipts and
   * handoffs carry no conversation id, so this is about the policyholder,
   * never a claim that this conversation raised them.
   */
  outstandingHandoffs: number;
  turnLines: TurnLine[];
  /** For the hand-raised flag: the policyholder, and the inspection the latest receipt names, when one does. */
  policyholderId: string;
  appointmentId: string | null;
};

export type RecordItem = {
  conversationId: string;
  channel: string;
  policyholderName: string;
  firstSeen: string;
  lastSeen: string;
  intelligenceResults: number;
};

export type IntelligenceItem = {
  id: string;
  operator: string;
  sentiment: string | null;
  summary: string | null;
  received: string;
};

export type ConversationsModel = {
  conversations: ConversationItem[];
  /** Null when the reader's role cannot read Twilio conversation records. */
  records: RecordItem[] | null;
  /** Null when the reader's role cannot read Conversation Intelligence results. */
  intelligence: IntelligenceItem[] | null;
  /** Whether the reader's role may raise a supervision flag. The database checks again. */
  canRaiseFlag: boolean;
};

export type ConversationRows = {
  receipts: readonly ReceiptRow[];
  appointments: readonly AppointmentRow[];
  claims: readonly ClaimRow[];
  policyholders: readonly PolicyholderRow[];
  handoffs: readonly HandoffRow[];
  records: readonly ChannelConversationRow[];
  intelligence: readonly IntelligenceRow[];
};

/**
 * The roles the channel_conversations_read policy lets read Twilio
 * conversation records, apart from the agent, which has no web session.
 * Used only to explain an empty section. The policy decides the rows.
 */
export const RECORD_READ_ROLES: readonly MemberRole[] = ["admin"];

export const conversationReadAccess = (role: MemberRole) => ({
  records: RECORD_READ_ROLES.includes(role),
  intelligence: canReadIntelligence(role),
});

const SENTIMENT: Record<NonNullable<IntelligenceRow["sentiment_label"]>, string> = {
  positive: "Positive",
  negative: "Negative",
  neutral: "Neutral",
  mixed: "Mixed",
};

const seconds = (milliseconds: number): string => `${(milliseconds / 1000).toFixed(1)} s`;

/**
 * The timing a receipt recorded: the model's time with its call count, the
 * tools' time, the topic classifier's time, and the time to the first
 * token. A receipt from before the channels measured these shows its total
 * model latency only.
 */
export const turnTiming = (receipt: ReceiptRow): string => {
  const parts: string[] = [];
  if (receipt.model_ms !== null) {
    parts.push(
      receipt.model_calls !== null
        ? `model ${seconds(receipt.model_ms)} over ${countOf(receipt.model_calls, "call")}`
        : `model ${seconds(receipt.model_ms)}`,
    );
  }
  if (receipt.tool_ms !== null) parts.push(`tools ${seconds(receipt.tool_ms)}`);
  if (receipt.classifier_ms !== null) parts.push(`topic check ${seconds(receipt.classifier_ms)}`);
  if (receipt.first_token_ms !== null) parts.push(`first token ${seconds(receipt.first_token_ms)}`);
  if (parts.length === 0) return `Latency ${seconds(receipt.latency_ms)}`;
  const text = parts.join(", ");
  return text.charAt(0).toUpperCase() + text.slice(1);
};

type GroupedReceipt = ReceiptRow & { firmId: string; policyholderId: string; createdAt: string; claim: ClaimRow };

export const buildConversations = (rows: ConversationRows, reader: Reader): ConversationsModel => {
  const look = lookups({ roster: [], ...rows });
  const access = conversationReadAccess(reader.role);
  const groupable: GroupedReceipt[] = rows.receipts.flatMap((receipt) => {
    const claim =
      (receipt.claim_id ? look.claimById.get(receipt.claim_id) : undefined) ??
      claimOfAppointment(look, receipt.appointment_id) ??
      undefined;
    return claim
      ? [{ ...receipt, firmId: receipt.firm_id, policyholderId: claim.policyholder_id, createdAt: receipt.created_at, claim }]
      : [];
  });

  const conversations = groupConversations(groupable)
    .map((receipts): ConversationItem & { sortKey: string } => {
      const first = receipts[0]!;
      const last = receipts[receipts.length - 1]!;
      // A call that ended early changed nothing, so it never hides what an earlier receipt did.
      const acted = receipts.filter((receipt) => receipt.outcome !== "no_action" && receipt.outcome !== "abandoned");
      const outcome = (acted[acted.length - 1] ?? last).outcome;
      const handedOver = receipts.some((receipt) => receipt.outcome === "handed_to_person");
      const outstanding = rows.handoffs.filter(
        (candidate) => candidate.policyholder_id === first.policyholderId && candidate.status !== CLOSED,
      ).length;
      const proposed = receipts.some((receipt) => receipt.outcome === "proposal_created");
      const voiceSeconds = receipts.reduce((total, receipt) => total + receipt.voice_seconds, 0);
      return {
        key: first.id,
        sortKey: last.created_at,
        policyholderName: look.holderById.get(first.policyholderId)?.full_name ?? "",
        claimNumber: first.claim.claim_number,
        channel: CHANNEL[first.channel as Channel],
        started: formatWhen(first.created_at, reader.timeZone),
        lastTurn: formatWhen(last.created_at, reader.timeZone),
        turns: receipts.length,
        toolCalls: receipts.reduce((total, receipt) => total + receipt.tool_calls, 0),
        callLength: first.channel === "voice" && voiceSeconds > 0 ? formatSeconds(voiceSeconds) : null,
        outcome: OUTCOME[outcome],
        costMicroUsd: receipts.reduce((total, receipt) => total + receipt.estimated_cost_micro_usd, 0),
        partial: receipts.some((receipt) => receipt.cost_partial),
        personNeeded: handedOver ? "Yes, handed to a person" : proposed ? "Yes, a supervisor decides a proposal" : "No",
        outstandingHandoffs: outstanding,
        policyholderId: first.policyholderId,
        appointmentId: receipts.filter((receipt) => receipt.appointment_id !== null).at(-1)?.appointment_id ?? null,
        turnLines: receipts.map((receipt) => ({
          at: formatClock(receipt.created_at, reader.timeZone),
          outcome: OUTCOME[receipt.outcome],
          tokens: `${receipt.input_tokens.toLocaleString("en-US")} in, ${receipt.output_tokens.toLocaleString("en-US")} out`,
          toolCalls: receipt.tool_calls,
          timing: turnTiming(receipt),
          cost: receipt.estimated_cost_micro_usd,
          partial: receipt.cost_partial,
        })),
      };
    })
    .sort((left, right) => right.sortKey.localeCompare(left.sortKey))
    .map(({ sortKey: _sortKey, ...item }) => item);

  const resultsByConversation = new Map<string, number>();
  for (const event of rows.intelligence) {
    resultsByConversation.set(event.conversation_id, (resultsByConversation.get(event.conversation_id) ?? 0) + 1);
  }

  return {
    conversations,
    canRaiseFlag: hasPermission(reader.role, "supervision.flag"),
    records: access.records
      ? rows.records.map((record) => ({
          conversationId: record.conversation_id,
          channel: CHANNEL[record.channel],
          policyholderName: record.policyholder_id
            ? (look.holderById.get(record.policyholder_id)?.full_name ?? "A policyholder")
            : "A number not on file",
          firstSeen: formatWhen(record.first_seen_at, reader.timeZone),
          lastSeen: formatWhen(record.last_seen_at, reader.timeZone),
          intelligenceResults: resultsByConversation.get(record.conversation_id) ?? 0,
        }))
      : null,
    intelligence: access.intelligence
      ? rows.intelligence.map((event) => ({
          id: event.id,
          operator: event.operator_name ?? "Unnamed operator",
          sentiment:
            event.sentiment_label !== null
              ? event.sentiment_score !== null
                ? `${SENTIMENT[event.sentiment_label]} (${event.sentiment_score.toFixed(2)})`
                : SENTIMENT[event.sentiment_label]
              : event.sentiment_score !== null
                ? event.sentiment_score.toFixed(2)
                : null,
          summary: event.summary,
          received: formatWhen(event.received_at, reader.timeZone),
        }))
      : null,
  };
};

// ------------------------------------------------------------ policies

export type PolicyLine = {
  request: string;
  setting: string;
  handling: Labelled;
  fixed: boolean;
  meaning: string;
};

export type SettingLine = { label: string; value: string; fixed: boolean; meaning: string };

/**
 * The fixed range for the visits per adjuster per day. firm_daily_visits_update
 * and the column's CHECK hold the same range, and the database refuses
 * anything outside it whatever the form sends.
 */
export const DAILY_VISITS_RANGE = { lowest: 1, highest: 12 } as const;

export type PoliciesModel = {
  lines: PolicyLine[];
  settings: SettingLine[];
  reminders: SettingLine[];
  updated: string;
  canEdit: boolean;
  /** Admins set the visits per adjuster per day (firm.administer). */
  canEditDailyVisits: boolean;
};

const AGENT_ACTS: Labelled = { label: "Assistant acts", tone: "ok" };
const NEEDS_APPROVAL: Labelled = { label: "Needs approval", tone: "wait" };
const PERSON_ONLY: Labelled = { label: "Person only", tone: "person" };

const LOCKED_MEANING: Record<RequestTopic, string> = {
  scheduling: "",
  coverage: "The assistant never answers what a policy covers. It hands the conversation to a person.",
  claim_value: "The assistant never says what a claim is worth. It hands the conversation to a person.",
  liability: "The assistant never discusses fault or liability. It hands the conversation to a person.",
  payment: "The assistant never discusses money. Any question about payment goes to a person.",
};

export const buildPolicies = (policy: FirmPolicyRow, reader: Reader): PoliciesModel => {
  const hours = `${formatTimeOfDay(policy.business_hours_start)}–${formatTimeOfDay(policy.business_hours_end)}`;
  const schedulingToPerson = policy.person_only_topics.includes("scheduling");
  return {
    canEdit: hasPermission(reader.role, "policies.update"),
    canEditDailyVisits: hasPermission(reader.role, "firm.administer"),
    updated: formatWhen(policy.updated_at, reader.timeZone),
    lines: [
      {
        request: "Every scheduling request",
        setting: schedulingToPerson ? "Sent to a person" : "Handled by the assistant, as the rows below say",
        handling: schedulingToPerson ? PERSON_ONLY : AGENT_ACTS,
        fixed: false,
        meaning: schedulingToPerson
          ? "The assistant hands every scheduling request to a person and changes nothing itself."
          : "The assistant handles scheduling requests within the limits below.",
      },
      {
        request: "Confirm an inspection",
        setting: "No setting",
        handling: AGENT_ACTS,
        fixed: false,
        meaning: "The assistant confirms the visit when the policyholder asks.",
      },
      {
        request: "Rebook to an open time within policy",
        setting: "Same adjuster, in territory, within business hours and the deadline",
        handling: AGENT_ACTS,
        fixed: false,
        meaning: "The assistant offers up to 3 open times and books the one the policyholder picks.",
      },
      {
        request: "Rebook past the inspection deadline",
        setting: `${countOf(policy.inspection_deadline_days, "day")} after the claim is filed`,
        handling: NEEDS_APPROVAL,
        fixed: false,
        meaning: "The assistant files a proposal for a supervisor. A changed deadline applies to inspections booked after the change.",
      },
      {
        request: "Weekend visit",
        setting: policy.weekends_allowed ? "The assistant may book weekends" : "Weekend visits need a supervisor's approval",
        handling: policy.weekends_allowed ? AGENT_ACTS : NEEDS_APPROVAL,
        fixed: false,
        meaning: policy.weekends_allowed
          ? "The assistant books a Saturday or Sunday time when the rest of the policy allows it."
          : "The assistant files a proposal for a supervisor when a policyholder asks for a Saturday or Sunday.",
      },
      {
        request: "Outside business hours",
        setting: `Business hours ${hours}`,
        handling: NEEDS_APPROVAL,
        fixed: false,
        meaning: "The assistant files a proposal for any time that starts before opening or ends after closing.",
      },
      {
        request: "Another adjuster",
        setting: policy.adjuster_change_allowed
          ? "The assistant may change the adjuster"
          : "Changing the adjuster needs a supervisor's approval",
        handling: policy.adjuster_change_allowed ? AGENT_ACTS : NEEDS_APPROVAL,
        fixed: false,
        meaning: policy.adjuster_change_allowed
          ? "The assistant may move a visit to another adjuster who covers the policyholder's area."
          : "The assistant files a proposal when a request would move the visit to another adjuster.",
      },
      {
        request: "Outside the adjuster's territory",
        setting: "No setting",
        handling: NEEDS_APPROVAL,
        fixed: false,
        meaning: "The assistant files a proposal when the adjuster does not cover the policyholder's postal code.",
      },
      {
        request: "Cancel an inspection",
        setting: "No setting",
        handling: NEEDS_APPROVAL,
        fixed: false,
        meaning: "The assistant files a proposal. Only a supervisor or an admin cancels a visit.",
      },
      ...LOCKED_PERSON_ONLY_TOPICS.map((topic) => ({
        request: `${TOPIC[topic]} questions`,
        setting: "Fixed for every firm",
        handling: PERSON_ONLY,
        fixed: true,
        meaning: LOCKED_MEANING[topic],
      })),
    ],
    settings: [
      {
        label: "Time to decide a proposal",
        value: formatMinutes(policy.proposal_expiry_minutes),
        fixed: false,
        meaning: "A supervisor has this long to approve or decline a proposal. After that, it can no longer be decided.",
      },
      {
        label: "If nobody decides in time",
        value: "Decline",
        fixed: true,
        meaning: "The proposal is declined and the inspection stays as booked. No firm can change this.",
      },
      {
        label: "Quiet hours",
        value: `${formatTimeOfDay(policy.quiet_hours_start)}–${formatTimeOfDay(policy.quiet_hours_end)}`,
        fixed: false,
        meaning:
          "Reminder calls and texts never go out inside these hours. They also never go out before 8:00am or after 8:50pm, which no firm can change.",
      },
    ],
    reminders: [
      {
        label: "Reminders",
        value: policy.reminders_enabled ? "On" : "Off",
        fixed: false,
        meaning: policy.reminders_enabled
          ? "The assistant reminds policyholders who agreed to it before each inspection."
          : "No reminder goes out.",
      },
      {
        label: "Channels",
        value: policy.reminder_channels.map((channel) => CHANNEL[channel]).join(" and "),
        fixed: false,
        meaning: "Reminders go out on these channels, each only to policyholders who agreed to that channel.",
      },
      {
        label: "When reminders start",
        value: `${countOf(policy.reminder_lead_hours, "hour")} before the visit`,
        fixed: false,
        meaning: `No reminder goes out within ${countOf(policy.reminder_min_lead_hours, "hour")} of the visit.`,
      },
      {
        label: "Attempts",
        value: `${countOf(policy.reminder_max_attempts, "attempt")}, ${formatMinutes(policy.reminder_retry_minutes)} apart`,
        fixed: false,
        meaning: "A call that isn't answered is tried again after this spacing until the attempts run out.",
      },
      {
        label: "Visits per adjuster per day",
        value: String(policy.adjuster_daily_visits),
        fixed: false,
        meaning: `When a supervisor approves a different time, no adjuster gets more than this many visits in a day. An admin sets it, from ${DAILY_VISITS_RANGE.lowest} to ${DAILY_VISITS_RANGE.highest}.`,
      },
    ],
  };
};
