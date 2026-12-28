// The words the console shows for each value the database stores. Every
// status carries a text label, so no page relies on color alone.

import type { AppointmentAction, AppointmentKind, AppointmentStatus } from "../domain/appointments";
import type { HandoffAction, HandoffReason, HandoffStatus } from "../domain/handoffs";
import type { ReceiptOutcome } from "../domain/outcomes";
import type { PolicyRule, ProposalDecision, RequestTopic } from "../domain/policy";
import type { ProposalStatus } from "../domain/proposals";
import type { Channel } from "./rows";

/** How a pill looks. Each tone pairs a text label with its color. */
export type Tone = "ok" | "wait" | "attention" | "neutral" | "person";

export type Labelled = { label: string; tone: Tone };

export const APPOINTMENT_STATUS: Record<AppointmentStatus, Labelled> = {
  scheduled: { label: "Not confirmed yet", tone: "wait" },
  confirmed: { label: "Confirmed", tone: "ok" },
  completed: { label: "Completed", tone: "neutral" },
  cancelled: { label: "Cancelled", tone: "attention" },
};

export const APPOINTMENT_KIND: Record<AppointmentKind, string> = {
  inspection: "Inspection",
  policy_review: "Policy review",
};

export const APPOINTMENT_ACTION: Record<AppointmentAction, string> = {
  confirm: "Confirm inspection",
  complete: "Mark completed",
  cancel: "Cancel inspection",
};

export const PROPOSAL_STATUS: Record<ProposalStatus, Labelled> = {
  pending: { label: "Waiting for a decision", tone: "wait" },
  approved: { label: "Approved", tone: "ok" },
  declined: { label: "Declined", tone: "neutral" },
  expired: { label: "Expired", tone: "attention" },
};

export const DECISION: Record<ProposalDecision, string> = {
  approve: "Approve",
  decline: "Decline",
};

export const RULE: Record<PolicyRule, string> = {
  past_deadline: "Past the inspection deadline",
  weekend: "Weekend visit",
  outside_business_hours: "Outside business hours",
  different_adjuster: "Different adjuster",
  out_of_territory: "Outside the adjuster's territory",
  cancellation: "Cancellation",
};

export const HANDOFF_STATUS: Record<HandoffStatus, Labelled> = {
  open: { label: "Waiting for a person", tone: "wait" },
  claimed: { label: "Claimed", tone: "person" },
  closed: { label: "Closed", tone: "neutral" },
};

export const HANDOFF_ACTION: Record<HandoffAction, string> = {
  claim: "Claim handoff",
  close: "Close handoff",
};

export const HANDOFF_REASON: Record<HandoffReason, string> = {
  person_only_topic: "A question only a person may answer",
  asked_for_person: "Asked for a person",
  unclear: "Still unclear after a question",
  cannot_help: "The assistant could not help",
  guardrail: "Stopped by a safety check",
  technical: "Technical problem",
  unknown_number: "Number not on file",
};

export const TOPIC: Record<RequestTopic, string> = {
  scheduling: "Scheduling",
  coverage: "Coverage",
  claim_value: "Claim value",
  liability: "Liability",
  payment: "Payment",
};

export const CHANNEL: Record<Channel, string> = {
  sms: "Text message",
  voice: "Phone call",
};

export const OUTCOME: Record<ReceiptOutcome, Labelled> = {
  confirmed: { label: "Confirmed the visit", tone: "ok" },
  rescheduled: { label: "Rebooked within policy", tone: "ok" },
  proposal_created: { label: "Filed a proposal", tone: "wait" },
  handed_to_person: { label: "Handed to a person", tone: "person" },
  no_action: { label: "Changed nothing", tone: "neutral" },
  abandoned: { label: "Call ended early", tone: "neutral" },
};

export const LINE_OF_BUSINESS: Record<"property" | "auto", string> = {
  property: "Property",
  auto: "Auto",
};
