// Reads the policies form. This checks only that each field is the right
// kind of value (a whole number, a time, a known choice), so it can be sent
// to the database at all. Every limit (ranges, opening before closing, the
// fixed person-only topics, decline on expiry) is the database's to
// enforce, and its refusals come back through classifyPolicyError.

import { PROPOSAL_DECISIONS, REQUEST_TOPICS, type ProposalDecision, type RequestTopic } from "../domain/policy";
import type { FirmPolicyRow } from "./rows";
import { timeInputValue } from "./format";
import type { PolicyUpdate, ReminderSettingsUpdate } from "./writes";

/** What the form shows in each field, as text. */
export type PolicyFormValues = {
  inspectionDeadlineDays: string;
  businessHoursStart: string;
  businessHoursEnd: string;
  weekends: "approval" | "assistant";
  adjusterChange: "approval" | "assistant";
  quietHoursStart: string;
  quietHoursEnd: string;
  proposalExpiryMinutes: string;
  schedulingToPerson: boolean;
};

export const FIELD = {
  inspectionDeadlineDays: "inspection_deadline_days",
  businessHoursStart: "business_hours_start",
  businessHoursEnd: "business_hours_end",
  weekends: "weekends",
  adjusterChange: "adjuster_change",
  quietHoursStart: "quiet_hours_start",
  quietHoursEnd: "quiet_hours_end",
  proposalExpiryMinutes: "proposal_expiry_minutes",
  schedulingToPerson: "scheduling_to_person",
  expiryOutcome: "expiry_outcome",
  personOnlyTopic: "person_only_topic",
} as const;

const SCHEDULING: RequestTopic = "scheduling";

export const formValuesOf = (policy: FirmPolicyRow): PolicyFormValues => ({
  inspectionDeadlineDays: String(policy.inspection_deadline_days),
  businessHoursStart: timeInputValue(policy.business_hours_start),
  businessHoursEnd: timeInputValue(policy.business_hours_end),
  weekends: policy.weekends_allowed ? "assistant" : "approval",
  adjusterChange: policy.adjuster_change_allowed ? "assistant" : "approval",
  quietHoursStart: timeInputValue(policy.quiet_hours_start),
  quietHoursEnd: timeInputValue(policy.quiet_hours_end),
  proposalExpiryMinutes: String(policy.proposal_expiry_minutes),
  schedulingToPerson: policy.person_only_topics.includes(SCHEDULING),
});

const WHOLE_NUMBER = /^\d{1,6}$/;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

const isDecision = (value: string): value is ProposalDecision =>
  (PROPOSAL_DECISIONS as readonly string[]).includes(value);

const isTopic = (value: string): value is RequestTopic => (REQUEST_TOPICS as readonly string[]).includes(value);

export type PolicyFormReading =
  | { ok: true; update: PolicyUpdate; values: PolicyFormValues }
  | { ok: false; message: string; values: PolicyFormValues };

const text = (form: FormData, name: string): string => String(form.get(name) ?? "").trim();

export const readPolicyForm = (form: FormData): PolicyFormReading => {
  const values: PolicyFormValues = {
    inspectionDeadlineDays: text(form, FIELD.inspectionDeadlineDays),
    businessHoursStart: text(form, FIELD.businessHoursStart),
    businessHoursEnd: text(form, FIELD.businessHoursEnd),
    weekends: text(form, FIELD.weekends) === "assistant" ? "assistant" : "approval",
    adjusterChange: text(form, FIELD.adjusterChange) === "assistant" ? "assistant" : "approval",
    quietHoursStart: text(form, FIELD.quietHoursStart),
    quietHoursEnd: text(form, FIELD.quietHoursEnd),
    proposalExpiryMinutes: text(form, FIELD.proposalExpiryMinutes),
    schedulingToPerson: text(form, FIELD.schedulingToPerson) === "yes",
  };
  const refuse = (message: string): PolicyFormReading => ({ ok: false, message, values });

  if (!WHOLE_NUMBER.test(values.inspectionDeadlineDays)) {
    return refuse("Enter the inspection deadline as a whole number of days.");
  }
  if (!WHOLE_NUMBER.test(values.proposalExpiryMinutes)) {
    return refuse("Enter the time to decide a proposal as a whole number of minutes.");
  }
  for (const time of [values.businessHoursStart, values.businessHoursEnd, values.quietHoursStart, values.quietHoursEnd]) {
    if (!TIME.test(time)) return refuse("Enter each time as hours and minutes, such as 08:00 or 18:30.");
  }
  const expiryOutcome = text(form, FIELD.expiryOutcome);
  if (!isDecision(expiryOutcome)) return refuse("The form was missing a value it needs. Reload the page and try again.");
  const sentTopics = form.getAll(FIELD.personOnlyTopic).map((value) => String(value));
  if (!sentTopics.every(isTopic)) return refuse("The form was missing a value it needs. Reload the page and try again.");
  const topics = sentTopics.filter(isTopic).filter((topic) => topic !== SCHEDULING);
  const personOnlyTopics = [...new Set(values.schedulingToPerson ? [SCHEDULING, ...topics] : topics)];

  return {
    ok: true,
    values,
    update: {
      inspectionDeadlineDays: Number(values.inspectionDeadlineDays),
      businessHoursStart: values.businessHoursStart,
      businessHoursEnd: values.businessHoursEnd,
      weekendsAllowed: values.weekends === "assistant",
      adjusterChangeAllowed: values.adjusterChange === "assistant",
      quietHoursStart: values.quietHoursStart,
      quietHoursEnd: values.quietHoursEnd,
      proposalExpiryMinutes: Number(values.proposalExpiryMinutes),
      expiryOutcome,
      personOnlyTopics,
    },
  };
};

// ------------------------------------------------------------ reminder settings

/** What the reminder settings form shows in each field, as text. */
export type ReminderFormValues = {
  enabled: boolean;
  leadHours: string;
  minLeadHours: string;
  maxAttempts: string;
  retryMinutes: string;
  voice: boolean;
  sms: boolean;
};

export const REMINDER_FIELD = {
  enabled: "reminders_enabled",
  leadHours: "reminder_lead_hours",
  minLeadHours: "reminder_min_lead_hours",
  maxAttempts: "reminder_max_attempts",
  retryMinutes: "reminder_retry_minutes",
  channel: "reminder_channel",
} as const;

export const reminderValuesOf = (policy: FirmPolicyRow): ReminderFormValues => ({
  enabled: policy.reminders_enabled,
  leadHours: String(policy.reminder_lead_hours),
  minLeadHours: String(policy.reminder_min_lead_hours),
  maxAttempts: String(policy.reminder_max_attempts),
  retryMinutes: String(policy.reminder_retry_minutes),
  voice: policy.reminder_channels.includes("voice"),
  sms: policy.reminder_channels.includes("sms"),
});

export type ReminderFormReading =
  | { ok: true; update: ReminderSettingsUpdate; values: ReminderFormValues }
  | { ok: false; message: string; values: ReminderFormValues };

/** Checks only that each number is a whole number. The database holds every range. */
export const readReminderForm = (form: FormData): ReminderFormReading => {
  const channels = form.getAll(REMINDER_FIELD.channel).map((value) => String(value));
  const values: ReminderFormValues = {
    enabled: text(form, REMINDER_FIELD.enabled) === "yes",
    leadHours: text(form, REMINDER_FIELD.leadHours),
    minLeadHours: text(form, REMINDER_FIELD.minLeadHours),
    maxAttempts: text(form, REMINDER_FIELD.maxAttempts),
    retryMinutes: text(form, REMINDER_FIELD.retryMinutes),
    voice: channels.includes("voice"),
    sms: channels.includes("sms"),
  };
  for (const number of [values.leadHours, values.minLeadHours, values.maxAttempts, values.retryMinutes]) {
    if (!WHOLE_NUMBER.test(number)) return { ok: false, message: "Enter each reminder setting as a whole number.", values };
  }
  return {
    ok: true,
    values,
    update: {
      enabled: values.enabled,
      leadHours: Number(values.leadHours),
      minLeadHours: Number(values.minLeadHours),
      maxAttempts: Number(values.maxAttempts),
      retryMinutes: Number(values.retryMinutes),
      channels: [...(values.voice ? (["voice"] as const) : []), ...(values.sms ? (["sms"] as const) : [])],
    },
  };
};
