// Handoffs and processed inbound events. This is the pure TypeScript twin of
// the handoff_reason, handoff_status, and inbound_event_status enums and of
// the checks handoff_claim and handoff_close make before they act
// (supabase/migrations/20261210120003_audited_functions.sql).

export const HANDOFF_REASONS = [
  "person_only_topic",
  "asked_for_person",
  "unclear",
  "cannot_help",
  "guardrail",
  "technical",
  "unknown_number",
] as const;

export type HandoffReason = (typeof HANDOFF_REASONS)[number];

export const HANDOFF_STATUSES = ["open", "claimed", "closed"] as const;

export type HandoffStatus = (typeof HANDOFF_STATUSES)[number];

export const HANDOFF_ACTIONS = ["claim", "close"] as const;

export type HandoffAction = (typeof HANDOFF_ACTIONS)[number];

export const isHandoffAction = (value: string): value is HandoffAction =>
  (HANDOFF_ACTIONS as readonly string[]).includes(value);

/** handoff_claim takes an open handoff only. handoff_close takes anything not closed. */
export const isHandoffActionAllowed = (status: HandoffStatus, action: HandoffAction): boolean =>
  action === "claim" ? status === "open" : status !== "closed";

/** What the staff page lists: handoffs nobody has closed. */
export const isOutstanding = (status: HandoffStatus): boolean => status !== "closed";

/**
 * What handoff_record_unmatched answers: a handoff was stored, one was
 * stored for the number in the last 24 hours, or a policyholder in the firm
 * has the number, so nothing was stored.
 */
export const UNMATCHED_HANDOFF_ANSWERS = ["recorded", "recent", "known_number"] as const;

export type UnmatchedHandoffAnswer = (typeof UNMATCHED_HANDOFF_ANSWERS)[number];

/** How long one number gets at most one handoff, per firm. */
export const UNMATCHED_HANDOFF_WINDOW_HOURS = 24;

/** The note a person sees on a handoff for a number that isn't on file. It never repeats what was said. */
export const unmatchedHandoffSummary = (channel: "sms" | "voice"): string =>
  channel === "sms"
    ? "A text came from a number that is not on file. The assistant asked them to call the number on their claim letter."
    : "A caller whose number is not on file asked for help. The assistant told them a person would follow up.";

/** What channel_conversation_record answers. */
export const CHANNEL_CONVERSATION_ANSWERS = ["recorded", "seen"] as const;

export type ChannelConversationAnswer = (typeof CHANNEL_CONVERSATION_ANSWERS)[number];

/** What inbound_event_claim answers. */
export const INBOUND_EVENT_CLAIMS = ["claimed", "duplicate", "in_progress"] as const;

export type InboundEventClaim = (typeof INBOUND_EVENT_CLAIMS)[number];
