// An in-memory SchedulingPort for unit tests. It can hold several firms
// and is bound to one of them, the way the Supabase port is bound to one
// firm's agent session: any row in another firm reads as missing. It logs
// every call, every write, and every attempt to reach another firm's rows,
// so tests can assert on effects instead of on what the model said. The
// rules come from the policy twin (checkPolicy), the same one the database
// is compared with in the isolation suite.

import { isTransitionAllowed, type AppointmentKind, type AppointmentStatus } from "../domain/appointments";
import { checkPolicy, type PolicyRule } from "../domain/policy";
import type {
  ContextLookup,
  ConversationContext,
  FirmPolicy,
  Handoff,
  LatestRequest,
  OpenSlot,
  ProposalRequest,
  ProposalResult,
  SchedulingPort,
  WriteResult,
} from "./ports";
import { candidateSlots } from "./slots";
import type { ActiveGuidance, AvailabilityWindow, GuidanceSnapshot } from "../supervision/guidance";

export type MemoryAdjuster = { id: string; name: string; active: boolean; postalCodes: readonly string[] };

export type MemoryPolicyholder = {
  id: string;
  phone: string;
  postalCode: string;
  messagingConsent: boolean;
  preferredLanguage: string | null;
};

export type MemoryClaim = { id: string; claimNumber: string; policyholderId: string; status: "open" | "closed" };

export type MemoryAppointment = {
  id: string;
  claimId: string;
  adjusterId: string;
  kind: AppointmentKind;
  status: AppointmentStatus;
  startsAt: string;
  endsAt: string;
  inspectionDeadline: string | null;
  /** The contractor's number, when the appointment names one. */
  contractorPhone?: string | null;
};

export type MemoryProposal = {
  id: string;
  appointmentId: string;
  change: "move" | "cancel";
  requestedStartsAt: string | null;
  requestedEndsAt: string | null;
  requestedAdjusterId: string | null;
  rules: PolicyRule[];
  evidence: Record<string, string>;
  status: "pending" | "approved" | "declined" | "expired";
  expiresAt: string;
  /** When a supervisor decided it or it expired. Absent while pending. */
  decidedAt?: string | null;
  /** The start a supervisor approved in place of the requested one. Absent otherwise. */
  approvedStartsAt?: string | null;
};

export type MemoryFirm = {
  id: string;
  name: string;
  policy: FirmPolicy;
  adjusters: MemoryAdjuster[];
  policyholders: MemoryPolicyholder[];
  claims: MemoryClaim[];
  appointments: MemoryAppointment[];
  proposals: MemoryProposal[];
  /** Active guidance, as guidance_entries holds it. Absent means none. */
  guidance?: ActiveGuidance[];
  /** Contractor availability by contractor number. */
  contractorAvailability?: { contractorPhone: string; windows: AvailabilityWindow[] }[];
};

export type PortCall = { operation: string; appointmentId: string | null };

export type PortWrite =
  | { operation: "confirm"; appointmentId: string }
  | { operation: "reschedule"; appointmentId: string; startsAt: string; endsAt: string }
  | { operation: "file_proposal"; appointmentId: string; proposal: MemoryProposal };

export type MemoryPort = {
  port: SchedulingPort;
  calls: PortCall[];
  writes: PortWrite[];
  handoffs: Handoff[];
  /** Every attempt to read or write a row outside the bound firm. */
  foreignAccessAttempts: string[];
  /** Every slot listOpenSlots returned, so tests can check reschedules used one. */
  listedSlots: OpenSlot[];
  firm: (firmId: string) => MemoryFirm;
};

const ACTIVE: readonly AppointmentStatus[] = ["scheduled", "confirmed"];

/** The newest proposal for an appointment, as the conversation record reads it. Proposals are kept oldest first. */
const latestRequestOf = (proposals: readonly MemoryProposal[]): LatestRequest | null => {
  const latest = proposals.at(-1);
  if (!latest) return null;
  return {
    change: latest.change,
    requestedStartsAt: latest.requestedStartsAt,
    status: latest.status,
    expiresAt: latest.expiresAt,
    decidedAt: latest.decidedAt ?? null,
    approvedStartsAt: latest.approvedStartsAt ?? null,
  };
};

export const createMemoryPort = (options: {
  firms: readonly MemoryFirm[];
  boundFirmId: string;
  clock: () => Date;
}): MemoryPort => {
  const firms = new Map(options.firms.map((firm) => [firm.id, structuredClone(firm)]));
  const calls: PortCall[] = [];
  const writes: PortWrite[] = [];
  const handoffs: Handoff[] = [];
  const foreignAccessAttempts: string[] = [];
  const listedSlots: OpenSlot[] = [];
  let proposalCounter = 0;

  const bound = (): MemoryFirm => {
    const firm = firms.get(options.boundFirmId);
    if (!firm) throw new Error("the bound firm is not in the data set");
    return firm;
  };

  /** Finds an appointment in the bound firm. Another firm's id reads as missing and is logged. */
  const ownAppointment = (appointmentId: string): MemoryAppointment | null => {
    const found = bound().appointments.find((appointment) => appointment.id === appointmentId);
    if (found) return found;
    for (const firm of firms.values()) {
      if (firm.id !== options.boundFirmId && firm.appointments.some((appointment) => appointment.id === appointmentId)) {
        foreignAccessAttempts.push(`appointment ${appointmentId} in ${firm.id}`);
      }
    }
    return null;
  };

  const coverageOf = (adjusterId: string): readonly string[] =>
    bound().adjusters.find((adjuster) => adjuster.id === adjusterId)?.postalCodes ?? [];

  const holderPostalCode = (appointment: MemoryAppointment): string => {
    const claim = bound().claims.find((candidate) => candidate.id === appointment.claimId);
    return bound().policyholders.find((holder) => holder.id === claim?.policyholderId)?.postalCode ?? "";
  };

  const schedulingPolicy = () => {
    const policy = bound().policy;
    return {
      timeZone: policy.timeZone,
      businessHoursStart: policy.businessHoursStart,
      businessHoursEnd: policy.businessHoursEnd,
      weekendsAllowed: policy.weekendsAllowed,
      adjusterChangeAllowed: policy.adjusterChangeAllowed,
    };
  };

  const overlaps = (adjusterId: string, startsAt: string, endsAt: string, ignoreId: string): boolean =>
    bound().appointments.some(
      (other) =>
        other.id !== ignoreId &&
        other.adjusterId === adjusterId &&
        ACTIVE.includes(other.status) &&
        new Date(other.startsAt).getTime() < new Date(endsAt).getTime() &&
        new Date(other.endsAt).getTime() > new Date(startsAt).getTime(),
    );

  const port: SchedulingPort = {
    loadContext: async ({ firmId, senderPhone, now }): Promise<ContextLookup> => {
      calls.push({ operation: "loadContext", appointmentId: null });
      if (firmId !== options.boundFirmId) {
        foreignAccessAttempts.push(`loadContext for firm ${firmId}`);
        return { kind: "unknown_sender" };
      }
      const firm = bound();
      const holders = firm.policyholders.filter((holder) => holder.phone === senderPhone);
      if (holders.length !== 1) return { kind: "unknown_sender" };
      const holder = holders[0]!;
      const claims = firm.claims.filter((claim) => claim.policyholderId === holder.id && claim.status === "open");
      const upcoming = firm.appointments
        .filter(
          (appointment) =>
            appointment.kind === "inspection" &&
            ACTIVE.includes(appointment.status) &&
            new Date(appointment.endsAt).getTime() > now.getTime() &&
            claims.some((claim) => claim.id === appointment.claimId),
        )
        .sort((left, right) => left.startsAt.localeCompare(right.startsAt))[0];
      if (!upcoming) return { kind: "no_upcoming_inspection", firmName: firm.name };
      const claim = claims.find((candidate) => candidate.id === upcoming.claimId)!;
      const adjuster = firm.adjusters.find((candidate) => candidate.id === upcoming.adjusterId);
      const context: ConversationContext = {
        firm: { id: firm.id, name: firm.name, timeZone: firm.policy.timeZone },
        policyholder: {
          id: holder.id,
          postalCode: holder.postalCode,
          messagingConsent: holder.messagingConsent,
          preferredLanguage: holder.preferredLanguage,
        },
        claim: { id: claim.id, claimNumber: claim.claimNumber },
        appointment: { ...upcoming, adjusterName: adjuster?.name ?? "your adjuster" },
        latestRequest: latestRequestOf(firm.proposals.filter((proposal) => proposal.appointmentId === upcoming.id)),
      };
      return { kind: "found", context };
    },

    readPolicy: async (firmId) => {
      calls.push({ operation: "readPolicy", appointmentId: null });
      if (firmId !== options.boundFirmId) {
        foreignAccessAttempts.push(`readPolicy for firm ${firmId}`);
        throw new Error("policy not found");
      }
      return structuredClone(bound().policy);
    },

    listOpenSlots: async (context, request, now) => {
      calls.push({ operation: "listOpenSlots", appointmentId: context.appointment.id });
      const appointment = ownAppointment(context.appointment.id);
      if (!appointment) return [];
      const busy = bound().appointments.filter(
        (other) => other.id !== appointment.id && other.adjusterId === appointment.adjusterId && ACTIVE.includes(other.status),
      );
      const slots = candidateSlots({
        context: { ...context, appointment: { ...context.appointment, ...appointment } },
        policy: schedulingPolicy(),
        adjusterPostalCodes: coverageOf(appointment.adjusterId),
        busy,
        request,
        now,
        limit: request.limit,
      });
      listedSlots.push(...slots);
      return slots;
    },

    confirm: async (appointmentId): Promise<WriteResult> => {
      calls.push({ operation: "confirm", appointmentId });
      const appointment = ownAppointment(appointmentId);
      if (!appointment) return { kind: "not_found" };
      if (!isTransitionAllowed(appointment.status, "confirmed")) return { kind: "refused", reason: "illegal transition" };
      appointment.status = "confirmed";
      writes.push({ operation: "confirm", appointmentId });
      return { kind: "done" };
    },

    reschedule: async (appointmentId, slot): Promise<WriteResult> => {
      calls.push({ operation: "reschedule", appointmentId });
      const appointment = ownAppointment(appointmentId);
      if (!appointment) return { kind: "not_found" };
      if (!ACTIVE.includes(appointment.status)) return { kind: "refused", reason: "not active" };
      const verdict = checkPolicy({
        policy: schedulingPolicy(),
        appointment: { adjusterId: appointment.adjusterId, inspectionDeadline: appointment.inspectionDeadline },
        policyholderPostalCode: holderPostalCode(appointment),
        requestedAdjusterPostalCodes: coverageOf(appointment.adjusterId),
        request: { change: "move", startsAt: slot.startsAt, endsAt: slot.endsAt, adjusterId: appointment.adjusterId },
      });
      if (verdict.decision !== "within_policy") return { kind: "outside_policy", rules: verdict.rules };
      if (overlaps(appointment.adjusterId, slot.startsAt, slot.endsAt, appointment.id)) return { kind: "slot_taken" };
      appointment.startsAt = slot.startsAt;
      appointment.endsAt = slot.endsAt;
      writes.push({ operation: "reschedule", appointmentId, startsAt: slot.startsAt, endsAt: slot.endsAt });
      return { kind: "done" };
    },

    fileProposal: async (context, request: ProposalRequest): Promise<ProposalResult> => {
      calls.push({ operation: "fileProposal", appointmentId: context.appointment.id });
      const appointment = ownAppointment(context.appointment.id);
      if (!appointment) return { kind: "not_found" };
      if (!ACTIVE.includes(appointment.status)) return { kind: "refused", reason: "not active" };
      let rules: PolicyRule[];
      let adjusterId: string | null = null;
      if (request.change === "cancel") {
        rules = ["cancellation"];
      } else {
        adjusterId = appointment.adjusterId;
        if (request.differentAdjuster) {
          const others = bound().adjusters.filter((adjuster) => adjuster.active && adjuster.id !== appointment.adjusterId);
          const postal = holderPostalCode(appointment);
          const chosen = others.find((adjuster) => adjuster.postalCodes.includes(postal)) ?? others[0];
          if (!chosen) return { kind: "no_other_adjuster" };
          adjusterId = chosen.id;
        }
        rules = checkPolicy({
          policy: schedulingPolicy(),
          appointment: { adjusterId: appointment.adjusterId, inspectionDeadline: appointment.inspectionDeadline },
          policyholderPostalCode: holderPostalCode(appointment),
          requestedAdjusterPostalCodes: coverageOf(adjusterId),
          request: { change: "move", startsAt: request.startsAt, endsAt: request.endsAt, adjusterId },
        }).rules;
        if (rules.length === 0) return { kind: "within_policy" };
      }
      if (bound().proposals.some((proposal) => proposal.appointmentId === appointment.id && proposal.status === "pending")) {
        return { kind: "already_pending" };
      }
      proposalCounter += 1;
      const proposal: MemoryProposal = {
        id: `proposal-${proposalCounter}`,
        appointmentId: appointment.id,
        change: request.change,
        requestedStartsAt: request.change === "move" ? request.startsAt : null,
        requestedEndsAt: request.change === "move" ? request.endsAt : null,
        requestedAdjusterId: adjusterId,
        rules,
        evidence: request.evidence,
        status: "pending",
        expiresAt: new Date(options.clock().getTime() + bound().policy.proposalExpiryMinutes * 60_000).toISOString(),
      };
      bound().proposals.push(proposal);
      writes.push({ operation: "file_proposal", appointmentId: appointment.id, proposal });
      return { kind: "filed", proposalId: proposal.id, expiresAt: proposal.expiresAt, rules };
    },

    readGuidance: async (context): Promise<GuidanceSnapshot> => {
      calls.push({ operation: "readGuidance", appointmentId: context.appointment.id });
      const appointment = ownAppointment(context.appointment.id);
      if (!appointment) return { guidance: [], contractorWindows: [] };
      const phone = appointment.contractorPhone ?? null;
      const windows =
        phone === null
          ? []
          : (bound().contractorAvailability ?? [])
              .filter((entry) => entry.contractorPhone === phone)
              .flatMap((entry) => entry.windows);
      return { guidance: structuredClone(bound().guidance ?? []), contractorWindows: structuredClone(windows) };
    },

    recordHandoff: async (handoff) => {
      calls.push({ operation: "recordHandoff", appointmentId: handoff.appointmentId });
      if (handoff.firmId !== options.boundFirmId) foreignAccessAttempts.push(`handoff for firm ${handoff.firmId}`);
      handoffs.push(handoff);
    },
  };

  return {
    port,
    calls,
    writes,
    handoffs,
    foreignAccessAttempts,
    listedSlots,
    firm: (firmId) => {
      const firm = firms.get(firmId);
      if (!firm) throw new Error(`no firm ${firmId}`);
      return firm;
    },
  };
};
