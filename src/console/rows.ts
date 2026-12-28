// The rows the console reads, one type per table, with the columns it
// selects. Each loader in data.ts reads one table with no embeds, and the
// view models join rows in TypeScript. That keeps every read a plain
// select under row-level security, and it lets the tests feed the view
// models fixture rows directly.

import type { AppointmentKind, AppointmentStatus } from "../domain/appointments";
import type { HandoffReason, HandoffStatus } from "../domain/handoffs";
import type { ReceiptOutcome } from "../domain/outcomes";
import type { PolicyRule, ProposalDecision, RequestTopic } from "../domain/policy";
import type { ProposalChange, ProposalStatus } from "../domain/proposals";
import type { MemberRole } from "../domain/roles";

export type Channel = "sms" | "voice";

export type MembershipRow = {
  id: string;
  firm_id: string;
  user_id: string;
  role: MemberRole;
  display_name: string;
  active: boolean;
};

export type PolicyholderRow = {
  id: string;
  firm_id: string;
  full_name: string;
};

export type ClaimRow = {
  id: string;
  firm_id: string;
  claim_number: string;
  policyholder_id: string;
  line_of_business: "property" | "auto";
  filed_at: string;
};

export type AppointmentRow = {
  id: string;
  firm_id: string;
  claim_id: string;
  adjuster_id: string;
  kind: AppointmentKind;
  status: AppointmentStatus;
  starts_at: string;
  ends_at: string;
  inspection_deadline: string | null;
  contractor_name: string | null;
};

export type ProposalRow = {
  id: string;
  firm_id: string;
  appointment_id: string;
  change: ProposalChange;
  requested_starts_at: string | null;
  requested_ends_at: string | null;
  requested_adjuster_id: string | null;
  rules: PolicyRule[];
  evidence: Record<string, unknown>;
  recommendation: ProposalDecision;
  status: ProposalStatus;
  expires_at: string;
  default_outcome: ProposalDecision;
  decided_by: string | null;
  decided_at: string | null;
  created_by: string | null;
  created_at: string;
  /** The inspection's time and adjuster when the proposal was filed. Null on rows from before that was kept. */
  original_starts_at: string | null;
  original_ends_at: string | null;
  original_adjuster_id: string | null;
  /** How it was decided: passkey, session, or recorded (seeded history). Null while pending and on expiry. */
  decided_with: "passkey" | "session" | "recorded" | null;
  /** The signing passkey's name and when it was added, kept on the proposal so every member can read them. */
  decided_credential_label: string | null;
  decided_credential_created_at: string | null;
  /** The time a supervisor approved in place of the requested one, with the inspection's own adjuster. Null otherwise. */
  approved_starts_at: string | null;
  approved_ends_at: string | null;
  approved_adjuster_id: string | null;
};

export type HandoffRow = {
  id: string;
  firm_id: string;
  policyholder_id: string | null;
  contact_phone: string | null;
  appointment_id: string | null;
  claim_id: string | null;
  topic: RequestTopic | null;
  reason: HandoffReason;
  summary: string;
  channel: Channel;
  status: HandoffStatus;
  created_at: string;
  claimed_by: string | null;
  claimed_at: string | null;
  closed_by: string | null;
  closed_at: string | null;
};

export type ReceiptRow = {
  id: string;
  firm_id: string;
  appointment_id: string | null;
  claim_id: string | null;
  channel: Channel;
  model_name: string;
  input_tokens: number;
  output_tokens: number;
  tool_calls: number;
  latency_ms: number;
  voice_seconds: number;
  /** Timing the channel measured for staff to read, or null where it did not (and on receipts written before it did). */
  model_calls: number | null;
  classifier_ms: number | null;
  model_ms: number | null;
  tool_ms: number | null;
  first_token_ms: number | null;
  outcome: ReceiptOutcome;
  estimated_cost_micro_usd: number;
  cost_partial: boolean;
  created_at: string;
};

export type AuditRow = {
  id: number;
  firm_id: string;
  actor_id: string | null;
  action: string;
  entity_type: string;
  entity_id: string | null;
  detail: Record<string, unknown>;
  created_at: string;
};

export type ChannelConversationRow = {
  firm_id: string;
  conversation_id: string;
  channel: Channel;
  policyholder_id: string | null;
  first_seen_at: string;
  last_seen_at: string;
};

export type IntelligenceRow = {
  id: string;
  firm_id: string;
  conversation_id: string;
  operator_name: string | null;
  sentiment_label: "positive" | "negative" | "neutral" | "mixed" | null;
  sentiment_score: number | null;
  summary: string | null;
  received_at: string;
};

export type FirmPolicyRow = {
  firm_id: string;
  inspection_deadline_days: number;
  business_hours_start: string;
  business_hours_end: string;
  weekends_allowed: boolean;
  adjuster_change_allowed: boolean;
  quiet_hours_start: string;
  quiet_hours_end: string;
  proposal_expiry_minutes: number;
  expiry_outcome: ProposalDecision;
  person_only_topics: RequestTopic[];
  updated_at: string;
  reminders_enabled: boolean;
  reminder_lead_hours: number;
  reminder_min_lead_hours: number;
  reminder_max_attempts: number;
  reminder_retry_minutes: number;
  reminder_channels: Channel[];
  /** How many visits one adjuster takes in a day. Approving a different time keeps to it. */
  adjuster_daily_visits: number;
};

/** A reminder the scheduler made (supabase/migrations/20261212200001_outbound_reminders.sql). */
export type ReminderRow = {
  id: string;
  firm_id: string;
  appointment_id: string;
  policyholder_id: string;
  channel: Channel;
  appointment_starts_at: string;
  due_at: string;
  status: "pending" | "sending" | "calling" | "completed" | "skipped" | "exhausted" | "cancelled" | "failed";
  attempts: number;
  reason: string | null;
  updated_at: string;
};

/** One try at a reminder. The outcome is null while it's in flight. */
export type ReminderAttemptRow = {
  id: string;
  firm_id: string;
  reminder_id: string;
  attempt: number;
  channel: Channel;
  outcome: string | null;
  detail: string | null;
  started_at: string;
  finished_at: string | null;
};

/** A policyholder's consent or opt-out on one channel. No row means no consent. */
export type ContactConsentRow = {
  firm_id: string;
  policyholder_id: string;
  channel: Channel;
  status: "consented" | "opted_out";
  source: "claim_intake" | "phone_call" | "sms_reply" | "stop_request" | "staff";
  recorded_at: string;
};

/** The columns each loader selects. The fake client in the tests reads the same lists. */
export const COLUMNS = {
  memberships: "id, firm_id, user_id, role, display_name, active",
  policyholders: "id, firm_id, full_name",
  claims: "id, firm_id, claim_number, policyholder_id, line_of_business, filed_at",
  appointments:
    "id, firm_id, claim_id, adjuster_id, kind, status, starts_at, ends_at, inspection_deadline, contractor_name",
  proposals:
    "id, firm_id, appointment_id, change, requested_starts_at, requested_ends_at, requested_adjuster_id, rules, " +
    "evidence, recommendation, status, expires_at, default_outcome, decided_by, decided_at, created_by, created_at, " +
    "original_starts_at, original_ends_at, original_adjuster_id, decided_with, decided_credential_label, decided_credential_created_at, " +
    "approved_starts_at, approved_ends_at, approved_adjuster_id",
  handoffs:
    "id, firm_id, policyholder_id, contact_phone, appointment_id, claim_id, topic, reason, summary, channel, status, " +
    "created_at, claimed_by, claimed_at, closed_by, closed_at",
  receipts:
    "id, firm_id, appointment_id, claim_id, channel, model_name, input_tokens, output_tokens, tool_calls, latency_ms, " +
    "voice_seconds, model_calls, classifier_ms, model_ms, tool_ms, first_token_ms, outcome, estimated_cost_micro_usd, " +
    "cost_partial, created_at",
  audit_log: "id, firm_id, actor_id, action, entity_type, entity_id, detail, created_at",
  channel_conversations: "firm_id, conversation_id, channel, policyholder_id, first_seen_at, last_seen_at",
  intelligence_events:
    "id, firm_id, conversation_id, operator_name, sentiment_label, sentiment_score, summary, received_at",
  firm_policies:
    "firm_id, inspection_deadline_days, business_hours_start, business_hours_end, weekends_allowed, " +
    "adjuster_change_allowed, quiet_hours_start, quiet_hours_end, proposal_expiry_minutes, expiry_outcome, " +
    "person_only_topics, updated_at, reminders_enabled, reminder_lead_hours, reminder_min_lead_hours, reminder_max_attempts, " +
    "reminder_retry_minutes, reminder_channels, adjuster_daily_visits",
  reminders: "id, firm_id, appointment_id, policyholder_id, channel, appointment_starts_at, due_at, status, attempts, reason, updated_at",
  reminder_attempts: "id, firm_id, reminder_id, attempt, channel, outcome, detail, started_at, finished_at",
  contact_consents: "firm_id, policyholder_id, channel, status, source, recorded_at",
} as const;

export type ConsoleTable = keyof typeof COLUMNS;
