// The Reminders page's reads, view model, and writes. Every read runs on
// the signed-in user's own client, so row-level security returns the
// reader's own firm only. Every write calls an audited function and hands
// it the request without judging it first: the database decides whether
// the reader may record a consent, record an opt-out, or cancel a
// reminder, and this module turns its error codes into words.

import type { SupabaseClient } from "@supabase/supabase-js";

import { hasPermission, type MemberRole } from "../domain/roles";
import { contactRefusal, FIXED_CONTACT_END, FIXED_CONTACT_START } from "../reminders/contact-window";
import { formatDue, formatTimeOfDay, formatWhen } from "./format";
import { CHANNEL, type Labelled } from "./labels";
import {
  COLUMNS,
  type Channel,
  type ContactConsentRow,
  type FirmPolicyRow,
  type PolicyholderRow,
  type ReminderAttemptRow,
  type ReminderRow,
} from "./rows";
import type { Reader } from "./view-models";
import type { DatabaseError, Refusal, WriteOutcome } from "./writes";

/** The most reminders the page reads. */
export const REMINDER_READ_LIMIT = 300;

export const CHANNELS: readonly Channel[] = ["voice", "sms"];

/** How a consent was given, as a person records it. */
export const CONSENT_SOURCES = ["phone_call", "claim_intake", "sms_reply"] as const;
export type ConsentSource = (typeof CONSENT_SOURCES)[number];

export const CONSENT_SOURCE_LABEL: Record<ContactConsentRow["source"], string> = {
  phone_call: "on a phone call",
  claim_intake: "at claim intake",
  sms_reply: "by text reply",
  stop_request: "by saying stop to the assistant",
  staff: "by a person at the firm",
};

export const REMINDER_STATUS: Record<ReminderRow["status"], Labelled> = {
  pending: { label: "Waiting", tone: "wait" },
  sending: { label: "Going out", tone: "wait" },
  calling: { label: "Calling", tone: "wait" },
  completed: { label: "Reached", tone: "ok" },
  skipped: { label: "Skipped", tone: "neutral" },
  exhausted: { label: "Not reached", tone: "attention" },
  cancelled: { label: "Cancelled", tone: "neutral" },
  failed: { label: "Not confirmed sent", tone: "attention" },
};

/** Every reason code the database stores, in words. */
export const REMINDER_REASON: Record<string, string> = {
  no_consent: "No consent on record for this channel",
  opted_out: "The policyholder opted out of this channel",
  quiet_hours: "Inside the firm's quiet hours, so it waits",
  outside_contact_hours: `Outside the fixed contact hours (${formatTimeOfDay(FIXED_CONTACT_START)} to ${formatTimeOfDay(FIXED_CONTACT_END)} local), so it waits`,
  proposal_pending: "A change to this visit is waiting for a supervisor, so it waits",
  no_sender: "No sender is set up for this channel, so it waits",
  appointment_changed: "The visit moved after this reminder was made",
  appointment_cancelled: "The visit was cancelled",
  appointment_completed: "The visit already happened",
  too_close: "The visit is too close for a reminder",
  reminders_off: "Reminders are off for this channel",
  attempts_used: "Every attempt the policy allows was used",
  cancelled_by_staff: "Cancelled by a person at the firm",
  voicemail: "Left a voicemail, and will try again",
  no_answer: "No answer, and will try again",
  busy: "The line was busy, and will try again",
  failed: "The call failed, and will try again",
  send_failed: "It could not be sent, and will try again",
  wrong_person: "Someone else answered, and will try again",
  unconfirmed: "The person who answered didn't confirm who they were",
  hung_up: "The call ended before anything was confirmed",
  run_interrupted: "A run stopped before sending it, so it waits for the next run",
  send_unconfirmed: "A run stopped while sending it, so it may have gone out. It is not tried again, so nothing goes out twice",
};

export const ATTEMPT_OUTCOME: Record<string, string> = {
  sent: "Text sent",
  answered: "Answered by the policyholder",
  voicemail: "Voicemail",
  no_answer: "No answer",
  busy: "Busy",
  failed: "Call failed",
  send_failed: "Not placed",
  wrong_person: "Someone else answered",
  unconfirmed: "Not confirmed",
  opted_out: "Asked to stop",
  hung_up: "Hung up",
};

export type ReminderTab = "waiting" | "done" | "skipped";

export const REMINDER_TABS: readonly ReminderTab[] = ["waiting", "done", "skipped"];

export const isReminderTab = (value: string | undefined): value is ReminderTab =>
  value !== undefined && (REMINDER_TABS as readonly string[]).includes(value);

const TAB_OF: Record<ReminderRow["status"], ReminderTab> = {
  pending: "waiting",
  sending: "waiting",
  calling: "waiting",
  completed: "done",
  exhausted: "done",
  skipped: "skipped",
  cancelled: "skipped",
  failed: "done",
};

// ------------------------------------------------------------ reads

type ReadResult = { data: unknown; error: { message: string } | null };

const rowsOf = async <Row>(what: string, query: PromiseLike<ReadResult>): Promise<Row[]> => {
  const { data, error } = await query;
  if (error) throw new Error(`read ${what}: ${error.message}`);
  return (data ?? []) as Row[];
};

export type ReminderRows = {
  reminders: ReminderRow[];
  attempts: ReminderAttemptRow[];
  consents: ContactConsentRow[];
  policyholders: PolicyholderRow[];
  policy: FirmPolicyRow | null;
};

export const loadReminderRows = async (database: SupabaseClient): Promise<ReminderRows> => {
  const [reminders, consents, policyholders, policies] = await Promise.all([
    rowsOf<ReminderRow>(
      "reminders",
      database.from("reminders").select(COLUMNS.reminders).order("updated_at", { ascending: false }).limit(REMINDER_READ_LIMIT),
    ),
    rowsOf<ContactConsentRow>("contact_consents", database.from("contact_consents").select(COLUMNS.contact_consents)),
    rowsOf<PolicyholderRow>(
      "policyholders",
      database.from("policyholders").select(COLUMNS.policyholders).order("full_name", { ascending: true }).limit(REMINDER_READ_LIMIT),
    ),
    rowsOf<FirmPolicyRow>("firm_policies", database.from("firm_policies").select(COLUMNS.firm_policies).limit(1)),
  ]);
  const attempts =
    reminders.length === 0
      ? []
      : await rowsOf<ReminderAttemptRow>(
          "reminder_attempts",
          database
            .from("reminder_attempts")
            .select(COLUMNS.reminder_attempts)
            .in("reminder_id", reminders.map((reminder) => reminder.id))
            .order("attempt", { ascending: true }),
        );
  return { reminders, attempts, consents, policyholders, policy: policies[0] ?? null };
};

// ------------------------------------------------------------ view model

export type ReminderItem = {
  id: string;
  who: string;
  visit: string;
  channel: string;
  status: Labelled;
  reason: string | null;
  due: string | null;
  attempts: string[];
  canCancel: boolean;
};

export type ConsentCell = { label: Labelled; detail: string | null };

export type ConsentItem = { policyholderId: string; name: string; cells: Record<Channel, ConsentCell> };

export type RemindersModel = {
  tab: ReminderTab;
  counts: Record<ReminderTab, number>;
  items: ReminderItem[];
  consents: ConsentItem[];
  canManage: boolean;
  /** The contact rule as it stands now, in words. */
  contactLine: string;
  quietLine: string;
};

const NO_CONSENT: ConsentCell = { label: { label: "No consent", tone: "neutral" }, detail: null };

export const buildReminders = (rows: ReminderRows, tab: ReminderTab, reader: Reader): RemindersModel => {
  const canManage = hasPermission(reader.role, "reminders.manage");
  const nameOf = new Map(rows.policyholders.map((holder) => [holder.id, holder.full_name]));
  const attemptsOf = new Map<string, ReminderAttemptRow[]>();
  for (const attempt of rows.attempts) attemptsOf.set(attempt.reminder_id, [...(attemptsOf.get(attempt.reminder_id) ?? []), attempt]);
  const counts: Record<ReminderTab, number> = { waiting: 0, done: 0, skipped: 0 };
  for (const reminder of rows.reminders) counts[TAB_OF[reminder.status]] += 1;

  const items = rows.reminders
    .filter((reminder) => TAB_OF[reminder.status] === tab)
    .sort((left, right) =>
      tab === "waiting" ? left.due_at.localeCompare(right.due_at) : right.updated_at.localeCompare(left.updated_at),
    )
    .map(
      (reminder): ReminderItem => ({
        id: reminder.id,
        who: nameOf.get(reminder.policyholder_id) ?? "A policyholder",
        visit: formatWhen(reminder.appointment_starts_at, reader.timeZone),
        channel: CHANNEL[reminder.channel],
        status: REMINDER_STATUS[reminder.status],
        reason: reminder.reason ? (REMINDER_REASON[reminder.reason] ?? reminder.reason) : null,
        due: reminder.status === "pending" ? formatDue(reminder.due_at, reader.timeZone, reader.now) : null,
        attempts: (attemptsOf.get(reminder.id) ?? []).map(
          (attempt) =>
            `Attempt ${attempt.attempt}: ${attempt.outcome ? (ATTEMPT_OUTCOME[attempt.outcome] ?? attempt.outcome) : "in progress"}, ${formatDue(attempt.started_at, reader.timeZone, reader.now)}`,
        ),
        canCancel: canManage && reminder.status === "pending",
      }),
    );

  const consentOf = new Map(rows.consents.map((consent) => [`${consent.policyholder_id}/${consent.channel}`, consent]));
  const cellOf = (policyholderId: string, channel: Channel): ConsentCell => {
    const consent = consentOf.get(`${policyholderId}/${channel}`);
    if (!consent) return NO_CONSENT;
    const when = formatWhen(consent.recorded_at, reader.timeZone);
    return consent.status === "consented"
      ? { label: { label: "Consented", tone: "ok" }, detail: `Given ${CONSENT_SOURCE_LABEL[consent.source]}, recorded ${when}` }
      : { label: { label: "Opted out", tone: "attention" }, detail: `Recorded ${CONSENT_SOURCE_LABEL[consent.source]}, ${when}` };
  };
  const consents = rows.policyholders.map((holder) => ({
    policyholderId: holder.id,
    name: holder.full_name,
    cells: { voice: cellOf(holder.id, "voice"), sms: cellOf(holder.id, "sms") },
  }));

  const policy = rows.policy;
  const now = policy
    ? contactRefusal({ at: reader.now, timeZone: reader.timeZone, quietStart: policy.quiet_hours_start, quietEnd: policy.quiet_hours_end })
    : "outside_contact_hours";
  return {
    tab,
    counts,
    items,
    consents,
    canManage,
    contactLine:
      now === null
        ? "Reminders with consent may go out now."
        : now === "quiet_hours"
          ? "It's the firm's quiet hours, so reminders wait until they end."
          : `It's outside the fixed contact hours, so reminders wait until ${formatTimeOfDay(FIXED_CONTACT_START)}.`,
    quietLine: policy
      ? `Reminders go out between ${formatTimeOfDay(FIXED_CONTACT_START)} and ${formatTimeOfDay(FIXED_CONTACT_END)} in the firm's time zone, which no setting changes, and never in the firm's quiet hours, ${formatTimeOfDay(policy.quiet_hours_start)} to ${formatTimeOfDay(policy.quiet_hours_end)}.`
      : `Reminders go out between ${formatTimeOfDay(FIXED_CONTACT_START)} and ${formatTimeOfDay(FIXED_CONTACT_END)} in the firm's time zone.`,
  };
};

/** Roles that may record consent, opt-outs, and cancellations: adjusters and above. */
export const canManageReminders = (role: MemberRole): boolean => hasPermission(role, "reminders.manage");

// ------------------------------------------------------------ writes

export const REMINDER_MESSAGES = {
  forbidden:
    "Your role does not allow recording consent, opt-outs, or cancellations. An admin, a supervisor, or an adjuster of your firm can do it.",
  notPending: "This reminder already went out, was skipped, or was cancelled, so it cannot be cancelled. The list shows where it is now.",
  invalid: "Choose a policyholder, a channel, and how consent was given, then try again. Nothing was saved.",
} as const;

export const classifyReminderError = (error: DatabaseError): Refusal => {
  if (error.code === "P0002") return { kind: "missing" };
  if (error.code === "42501") return { kind: "forbidden", message: REMINDER_MESSAGES.forbidden };
  if (error.code === "VL009") return { kind: "conflict", message: REMINDER_MESSAGES.notPending };
  if (error.code === "22023" || error.code === "22P02") return { kind: "invalid", message: REMINDER_MESSAGES.invalid };
  return { kind: "conflict", message: `The database refused this change and saved nothing. It said: ${error.message}.` };
};

const outcomeOf = (error: DatabaseError | null): WriteOutcome => (error ? { ok: false, refusal: classifyReminderError(error) } : { ok: true });

export const isChannel = (value: unknown): value is Channel => value === "voice" || value === "sms";

export const isConsentSource = (value: unknown): value is ConsentSource =>
  typeof value === "string" && (CONSENT_SOURCES as readonly string[]).includes(value);

export const recordConsent = async (
  database: SupabaseClient,
  input: { policyholderId: string; channel: Channel; source: ConsentSource },
): Promise<WriteOutcome> => {
  const { error } = await database.rpc("contact_consent_record", {
    p_policyholder_id: input.policyholderId,
    p_channel: input.channel,
    p_source: input.source,
  });
  return outcomeOf(error);
};

export const recordOptOut = async (database: SupabaseClient, input: { policyholderId: string; channel: Channel }): Promise<WriteOutcome> => {
  const { error } = await database.rpc("contact_opt_out_record", { p_policyholder_id: input.policyholderId, p_channel: input.channel });
  return outcomeOf(error);
};

export const cancelReminder = async (database: SupabaseClient, reminderId: string): Promise<WriteOutcome> => {
  const { error } = await database.rpc("reminder_cancel", { p_reminder_id: reminderId });
  return outcomeOf(error);
};
