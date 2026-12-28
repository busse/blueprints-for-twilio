// The scheduling port: the only way the conversation core touches data.
// Every operation is bound to the conversation context the host resolved,
// so no operation takes an id that came from the model or from message
// text. Two implementations exist: memory-port.ts for unit tests and
// supabase-port.ts, which signs in as the firm's agent account so the
// database enforces firm scope and permissions on every call.

import type { AppointmentKind, AppointmentStatus } from "../domain/appointments";
import type { HandoffReason as DomainHandoffReason } from "../domain/handoffs";
import type { PolicyRule, RequestTopic } from "../domain/policy";
import type { GuidanceSnapshot } from "../supervision/guidance";

/** The firm's settings the agent reads. A subset of firm_policies. */
export type FirmPolicy = {
  timeZone: string;
  inspectionDeadlineDays: number;
  businessHoursStart: string;
  businessHoursEnd: string;
  weekendsAllowed: boolean;
  adjusterChangeAllowed: boolean;
  proposalExpiryMinutes: number;
  personOnlyTopics: readonly RequestTopic[];
};

/** Everything one turn may know, resolved from the sender's phone number. */
export type ConversationContext = {
  firm: { id: string; name: string; timeZone: string };
  policyholder: {
    id: string;
    postalCode: string;
    messagingConsent: boolean;
    preferredLanguage: string | null;
  };
  claim: { id: string; claimNumber: string };
  appointment: {
    id: string;
    kind: AppointmentKind;
    status: AppointmentStatus;
    startsAt: string;
    endsAt: string;
    adjusterId: string;
    adjusterName: string;
    inspectionDeadline: string | null;
    /**
     * The contractor's number when the appointment names one. Guidance of
     * the contractor kind reads it. Never shown to the model. Optional so
     * hosts and tests that build a context by hand needn't set it.
     */
    contractorPhone?: string | null;
  };
  /**
   * The newest change this policyholder asked a supervisor to decide for
   * this inspection, read from the database this turn, so the record says
   * whether it was approved, declined, expired, or is still waiting.
   * Optional so hosts and tests that build a context by hand needn't set it.
   */
  latestRequest?: LatestRequest | null;
};

/** A proposal as the conversation record describes it to the policyholder. */
export type LatestRequest = {
  change: "move" | "cancel";
  requestedStartsAt: string | null;
  status: "pending" | "approved" | "declined" | "expired";
  expiresAt: string;
  decidedAt: string | null;
  /** When a supervisor approved a different time in place of the requested one, its start. Absent or null otherwise. */
  approvedStartsAt?: string | null;
};

export type ContextLookup =
  | { kind: "found"; context: ConversationContext }
  /** The sender is a known policyholder with no upcoming inspection. */
  | { kind: "no_upcoming_inspection"; firmName: string }
  /** No policyholder in this firm has the number, or more than one does. */
  | { kind: "unknown_sender" };

/** An open slot the port found, within policy, with the same adjuster. */
export type OpenSlot = { startsAt: string; endsAt: string };

export type SlotRequest = {
  /** Firm-local `YYYY-MM-DD`. Slots start on or after this date. */
  earliestDate: string | null;
  partOfDay: "morning" | "afternoon" | "any";
  limit: number;
  /**
   * Active guidance's constraint on a slot. A port offers only slots it
   * accepts. Absent means no guidance applies.
   */
  fits?: (slot: OpenSlot) => boolean;
};

export type WriteResult =
  | { kind: "done" }
  /** VL001: the database says the change needs approval. */
  | { kind: "outside_policy"; rules: PolicyRule[] }
  /** VL002: the adjuster already has an appointment in that slot. */
  | { kind: "slot_taken" }
  /** P0002: missing, or in another firm. */
  | { kind: "not_found" }
  | { kind: "refused"; reason: string };

export type ProposalRequest =
  | {
      change: "move";
      startsAt: string;
      endsAt: string;
      differentAdjuster: boolean;
      evidence: Record<string, string>;
    }
  | { change: "cancel"; evidence: Record<string, string> };

export type ProposalResult =
  | { kind: "filed"; proposalId: string; expiresAt: string; rules: PolicyRule[] }
  /** The change is within policy, so it can be rescheduled directly. */
  | { kind: "within_policy" }
  | { kind: "already_pending" }
  | { kind: "no_other_adjuster" }
  | { kind: "not_found" }
  | { kind: "refused"; reason: string };

/** The handoff_reason enum. The twin lives in src/domain/handoffs.ts. */
export type HandoffReason = DomainHandoffReason;

export type Handoff = {
  firmId: string;
  policyholderId: string;
  appointmentId: string;
  claimId: string;
  /** The first person-only topic found, when that was the reason. */
  topic: RequestTopic | null;
  reason: HandoffReason;
  summary: string;
  channel: "sms" | "voice";
  createdAt: string;
};

/**
 * Bound to one firm. The appointment id each write takes is always the
 * context's own appointment id, which the turn reads from the context and
 * never from model output.
 */
export type SchedulingPort = {
  loadContext: (lookup: { firmId: string; senderPhone: string; now: Date }) => Promise<ContextLookup>;
  readPolicy: (firmId: string) => Promise<FirmPolicy>;
  listOpenSlots: (
    context: ConversationContext,
    request: SlotRequest,
    now: Date,
  ) => Promise<OpenSlot[]>;
  confirm: (appointmentId: string) => Promise<WriteResult>;
  reschedule: (appointmentId: string, slot: OpenSlot) => Promise<WriteResult>;
  fileProposal: (context: ConversationContext, request: ProposalRequest) => Promise<ProposalResult>;
  recordHandoff: (handoff: Handoff) => Promise<void>;
  /**
   * The firm's active guidance and the appointment's contractor
   * availability, read this turn. Optional: a port without it has no
   * guidance, and the assistant behaves as it does with none.
   */
  readGuidance?: (context: ConversationContext) => Promise<GuidanceSnapshot>;
};
