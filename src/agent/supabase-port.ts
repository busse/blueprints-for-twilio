// A SchedulingPort over a Supabase client signed in as the firm's agent
// account. It never uses the service role. Every read goes through
// row-level security, which scopes it to the agent's firm, and every write
// goes through an audited function that checks the agent's permissions
// under its own session. If this code asked for another firm's row, the
// database would answer as if the row didn't exist.
//
// The port checks on first use that the session belongs to an active agent
// membership in the expected firm, and refuses to work otherwise.
//
// recordHandoff writes each handoff to the handoffs table through the
// audited handoff_record function, under the agent's session, then passes
// it to the host's optional onHandoff callback.

import { createClient, type SupabaseClient } from "@supabase/supabase-js";

import { toOne } from "../db";
import type { AppointmentKind, AppointmentStatus } from "../domain/appointments";
import type { PolicyRule, RequestTopic } from "../domain/policy";
import { readGuidanceParameters, type ActiveGuidance, type AvailabilityWindow, type GuidanceSnapshot } from "../supervision/guidance";
import type { ContextLookup, FirmPolicy, Handoff, OpenSlot, SchedulingPort, WriteResult } from "./ports";
import { candidateSlots } from "./slots";

const clientOptions = { auth: { persistSession: false, autoRefreshToken: false } };

/**
 * Signs in as a firm's agent account with the public anon key. The
 * credentials are passed in by the host and never read from a global.
 */
export const signInAgentClient = async (input: {
  supabaseUrl: string;
  anonKey: string;
  email: string;
  password: string;
}): Promise<SupabaseClient> => {
  const client = createClient(input.supabaseUrl, input.anonKey, clientOptions);
  const { error } = await client.auth.signInWithPassword({ email: input.email, password: input.password });
  if (error) throw new Error("the agent account could not sign in");
  return client;
};

type DatabaseError = { code?: string; message?: string; details?: string } | null;

const ACTIVE_STATUSES = ["scheduled", "confirmed"];
const CANDIDATES_TO_CHECK = 12;

const writeResultOf = (error: DatabaseError): WriteResult => {
  if (!error) return { kind: "done" };
  if (error.code === "VL001") {
    const rules = (error.details ?? "").split(",").filter(Boolean) as PolicyRule[];
    return { kind: "outside_policy", rules };
  }
  if (error.code === "VL002") return { kind: "slot_taken" };
  if (error.code === "P0002") return { kind: "not_found" };
  return { kind: "refused", reason: error.code ?? "unknown" };
};

export const createSupabasePort = (options: {
  /** A client signed in as the firm's agent account. */
  client: SupabaseClient;
  /** The firm the host resolved from the inbound number. */
  firmId: string;
  /** Called after the handoff is stored, for a host that also wants to notify someone. */
  onHandoff?: (handoff: Handoff) => Promise<void>;
}): SchedulingPort => {
  const { client, firmId } = options;
  let verified: Promise<void> | null = null;

  /** Refuses any session that isn't this firm's active agent. */
  const requireAgentSession = (): Promise<void> => {
    verified ??= (async () => {
      const { data: userData, error: userError } = await client.auth.getUser();
      if (userError || !userData.user) throw new Error("the port needs a signed-in agent session");
      const { data, error } = await client
        .from("memberships")
        .select("role, firm_id, active")
        .eq("user_id", userData.user.id)
        .eq("firm_id", firmId)
        .eq("active", true);
      if (error) throw new Error("the agent's membership could not be read");
      const memberships = (data ?? []) as { role: string }[];
      if (memberships.length !== 1 || memberships[0]?.role !== "agent") {
        throw new Error("the session is not this firm's agent account");
      }
    })();
    verified.catch(() => {
      verified = null;
    });
    return verified;
  };

  const readPolicy = async (requestedFirmId: string): Promise<FirmPolicy> => {
    await requireAgentSession();
    if (requestedFirmId !== firmId) throw new Error("the port is bound to another firm");
    const [policyRow, firmRow] = await Promise.all([
      client.from("firm_policies").select("*").eq("firm_id", firmId).single(),
      client.from("firms").select("time_zone").eq("id", firmId).single(),
    ]);
    if (policyRow.error || firmRow.error || !policyRow.data || !firmRow.data) throw new Error("the firm's policy could not be read");
    const row = policyRow.data as {
      inspection_deadline_days: number;
      business_hours_start: string;
      business_hours_end: string;
      weekends_allowed: boolean;
      adjuster_change_allowed: boolean;
      proposal_expiry_minutes: number;
      person_only_topics: RequestTopic[];
    };
    return {
      timeZone: (firmRow.data as { time_zone: string }).time_zone,
      inspectionDeadlineDays: row.inspection_deadline_days,
      businessHoursStart: row.business_hours_start,
      businessHoursEnd: row.business_hours_end,
      weekendsAllowed: row.weekends_allowed,
      adjusterChangeAllowed: row.adjuster_change_allowed,
      proposalExpiryMinutes: row.proposal_expiry_minutes,
      personOnlyTopics: row.person_only_topics,
    };
  };

  /** Postal codes in every territory an adjuster covers, read through RLS. */
  const coverageOf = async (adjusterId: string): Promise<string[]> => {
    const { data, error } = await client
      .from("territory_adjusters")
      .select("territories(postal_codes)")
      .eq("firm_id", firmId)
      .eq("adjuster_id", adjusterId);
    if (error) throw new Error("territories could not be read");
    return ((data ?? []) as unknown as { territories: { postal_codes: string[] } | { postal_codes: string[] }[] }[]).flatMap(
      (row) => toOne(row.territories)?.postal_codes ?? [],
    );
  };

  return {
    loadContext: async ({ firmId: requestedFirmId, senderPhone, now }): Promise<ContextLookup> => {
      await requireAgentSession();
      if (requestedFirmId !== firmId) return { kind: "unknown_sender" };
      const firm = await client.from("firms").select("id, name, time_zone").eq("id", firmId).single();
      if (firm.error || !firm.data) throw new Error("the firm could not be read");
      const firmData = firm.data as { id: string; name: string; time_zone: string };

      const holders = await client
        .from("policyholders")
        .select("id, postal_code, messaging_consent, preferred_language")
        .eq("firm_id", firmId)
        .eq("phone", senderPhone);
      if (holders.error) throw new Error("policyholders could not be read");
      const holderRows = (holders.data ?? []) as {
        id: string;
        postal_code: string;
        messaging_consent: boolean;
        preferred_language: string | null;
      }[];
      if (holderRows.length !== 1) return { kind: "unknown_sender" };
      const holder = holderRows[0]!;

      const appointments = await client
        .from("appointments")
        .select("id, kind, status, starts_at, ends_at, adjuster_id, inspection_deadline, contractor_phone, claims!inner(id, claim_number, policyholder_id, status)")
        .eq("firm_id", firmId)
        .eq("kind", "inspection")
        .in("status", ACTIVE_STATUSES)
        .gt("ends_at", now.toISOString())
        .eq("claims.policyholder_id", holder.id)
        .eq("claims.status", "open")
        .order("starts_at", { ascending: true })
        .limit(1);
      if (appointments.error) throw new Error("appointments could not be read");
      const row = ((appointments.data ?? []) as unknown as {
        id: string;
        kind: AppointmentKind;
        status: AppointmentStatus;
        starts_at: string;
        ends_at: string;
        adjuster_id: string;
        inspection_deadline: string | null;
        contractor_phone: string | null;
        claims: { id: string; claim_number: string } | { id: string; claim_number: string }[];
      }[])[0];
      if (!row) return { kind: "no_upcoming_inspection", firmName: firmData.name };
      const claim = toOne(row.claims);
      if (!claim) throw new Error("the appointment's claim could not be read");

      const adjuster = await client.from("memberships").select("display_name").eq("id", row.adjuster_id).single();
      const adjusterName = (adjuster.data as { display_name: string } | null)?.display_name.split(" ")[0] ?? "your adjuster";

      // The newest proposal for this inspection, so the record says what
      // a supervisor decided, or that the deadline passed.
      const proposals = await client
        .from("proposals")
        .select("change, requested_starts_at, status, expires_at, decided_at, approved_starts_at")
        .eq("firm_id", firmId)
        .eq("appointment_id", row.id)
        .order("created_at", { ascending: false })
        .limit(1);
      if (proposals.error) throw new Error("proposals could not be read");
      const proposal = ((proposals.data ?? []) as {
        change: "move" | "cancel";
        requested_starts_at: string | null;
        status: "pending" | "approved" | "declined" | "expired";
        expires_at: string;
        decided_at: string | null;
        approved_starts_at: string | null;
      }[])[0];
      const latestRequest = proposal
        ? {
            change: proposal.change,
            requestedStartsAt: proposal.requested_starts_at ? new Date(proposal.requested_starts_at).toISOString() : null,
            status: proposal.status,
            expiresAt: new Date(proposal.expires_at).toISOString(),
            decidedAt: proposal.decided_at ? new Date(proposal.decided_at).toISOString() : null,
            approvedStartsAt: proposal.approved_starts_at ? new Date(proposal.approved_starts_at).toISOString() : null,
          }
        : null;

      return {
        kind: "found",
        context: {
          firm: { id: firmData.id, name: firmData.name, timeZone: firmData.time_zone },
          policyholder: {
            id: holder.id,
            postalCode: holder.postal_code,
            messagingConsent: holder.messaging_consent,
            preferredLanguage: holder.preferred_language,
          },
          claim: { id: claim.id, claimNumber: claim.claim_number },
          appointment: {
            id: row.id,
            kind: row.kind,
            status: row.status,
            startsAt: new Date(row.starts_at).toISOString(),
            endsAt: new Date(row.ends_at).toISOString(),
            adjusterId: row.adjuster_id,
            adjusterName,
            inspectionDeadline: row.inspection_deadline ? new Date(row.inspection_deadline).toISOString() : null,
            contractorPhone: row.contractor_phone,
          },
          latestRequest,
        },
      };
    },

    readPolicy,

    listOpenSlots: async (context, request, now): Promise<OpenSlot[]> => {
      await requireAgentSession();
      const policy = await readPolicy(context.firm.id);
      const busy = await client
        .from("appointments")
        .select("starts_at, ends_at")
        .eq("firm_id", firmId)
        .eq("adjuster_id", context.appointment.adjusterId)
        .neq("id", context.appointment.id)
        .in("status", ACTIVE_STATUSES);
      if (busy.error) throw new Error("the adjuster's appointments could not be read");
      const candidates = candidateSlots({
        context,
        policy,
        adjusterPostalCodes: await coverageOf(context.appointment.adjusterId),
        busy: ((busy.data ?? []) as { starts_at: string; ends_at: string }[]).map((row) => ({
          startsAt: row.starts_at,
          endsAt: row.ends_at,
        })),
        request,
        now,
        limit: CANDIDATES_TO_CHECK,
      });
      // The database has the last word on policy. Offer only candidates
      // that policy_check calls within policy.
      const confirmed: OpenSlot[] = [];
      for (const candidate of candidates) {
        if (confirmed.length >= request.limit) break;
        const { data, error } = await client.rpc("policy_check", {
          p_appointment_id: context.appointment.id,
          p_starts_at: candidate.startsAt,
          p_ends_at: candidate.endsAt,
        });
        if (!error && (data as { decision?: string } | null)?.decision === "within_policy") confirmed.push(candidate);
      }
      return confirmed;
    },

    confirm: async (appointmentId) => {
      await requireAgentSession();
      const { error } = await client.rpc("appointment_confirm", { p_appointment_id: appointmentId });
      return writeResultOf(error);
    },

    reschedule: async (appointmentId, slot) => {
      await requireAgentSession();
      const { error } = await client.rpc("appointment_reschedule", {
        p_appointment_id: appointmentId,
        p_starts_at: slot.startsAt,
        p_ends_at: slot.endsAt,
      });
      return writeResultOf(error);
    },

    fileProposal: async (context, request) => {
      await requireAgentSession();
      let adjusterId: string | null = null;
      if (request.change === "move" && request.differentAdjuster) {
        const adjusters = await client
          .from("memberships")
          .select("id")
          .eq("firm_id", firmId)
          .eq("role", "adjuster")
          .eq("active", true)
          .neq("id", context.appointment.adjusterId)
          .order("created_at", { ascending: true });
        if (adjusters.error) throw new Error("adjusters could not be read");
        const ids = ((adjusters.data ?? []) as { id: string }[]).map((row) => row.id);
        for (const id of ids) {
          if ((await coverageOf(id)).includes(context.policyholder.postalCode)) {
            adjusterId = id;
            break;
          }
        }
        adjusterId ??= ids[0] ?? null;
        if (!adjusterId) return { kind: "no_other_adjuster" };
      }
      // The assistant has no basis to recommend approval, so it records the
      // same outcome an expired proposal gets.
      const { data, error } = await client.rpc("proposal_create", {
        p_appointment_id: context.appointment.id,
        p_change: request.change,
        p_recommendation: "decline",
        p_starts_at: request.change === "move" ? request.startsAt : null,
        p_ends_at: request.change === "move" ? request.endsAt : null,
        p_adjuster_id: adjusterId,
        p_evidence: request.evidence,
      });
      if (error) {
        if (error.code === "P0002") return { kind: "not_found" };
        if (error.code === "P0001" && /within policy/.test(error.message)) return { kind: "within_policy" };
        if (error.code === "P0001" && /pending proposal/.test(error.message)) return { kind: "already_pending" };
        return { kind: "refused", reason: error.code ?? "unknown" };
      }
      const proposalId = data as string;
      const proposal = await client.from("proposals").select("expires_at, rules").eq("id", proposalId).single();
      if (proposal.error || !proposal.data) throw new Error("the proposal could not be read back");
      const row = proposal.data as { expires_at: string; rules: PolicyRule[] };
      return { kind: "filed", proposalId, expiresAt: new Date(row.expires_at).toISOString(), rules: row.rules };
    },

    // Active guidance and the appointment's contractor availability, through
    // row-level security as the agent. A row whose parameters don't read
    // is left out, though the database's CHECK refuses such a row anyway.
    // The staff note lives in guidance_notes, which the agent can't read,
    // and this never asks for it.
    readGuidance: async (context): Promise<GuidanceSnapshot> => {
      await requireAgentSession();
      if (context.firm.id !== firmId) throw new Error("the port is bound to another firm");
      const entries = await client
        .from("guidance_entries")
        .select("id, kind, parameters, version")
        .eq("firm_id", firmId)
        .eq("status", "active");
      if (entries.error) throw new Error("guidance could not be read");
      const guidance: ActiveGuidance[] = ((entries.data ?? []) as { id: string; kind: string; parameters: unknown; version: number }[]).flatMap(
        (row) => {
          const parsed = readGuidanceParameters(row.kind, row.parameters);
          return parsed ? [{ ...parsed, id: row.id, version: row.version }] : [];
        },
      );
      const phone = context.appointment.contractorPhone ?? null;
      if (guidance.length === 0 || phone === null) return { guidance, contractorWindows: [] };
      const availability = await client
        .from("contractor_availability")
        .select("weekday, starts_at, ends_at")
        .eq("firm_id", firmId)
        .eq("contractor_phone", phone);
      if (availability.error) throw new Error("contractor availability could not be read");
      const contractorWindows: AvailabilityWindow[] = ((availability.data ?? []) as { weekday: number; starts_at: string; ends_at: string }[]).map(
        (row) => ({ weekday: row.weekday, startsAt: row.starts_at, endsAt: row.ends_at }),
      );
      return { guidance, contractorWindows };
    },

    recordHandoff: async (handoff) => {
      await requireAgentSession();
      if (handoff.firmId !== firmId) throw new Error("the handoff belongs to another firm");
      const { error } = await client.rpc("handoff_record", {
        p_policyholder_id: handoff.policyholderId,
        p_appointment_id: handoff.appointmentId,
        p_claim_id: handoff.claimId,
        p_topic: handoff.topic,
        p_reason: handoff.reason,
        p_summary: handoff.summary.trim() || "The assistant passed the conversation to a person.",
        p_channel: handoff.channel,
      });
      if (error) throw new Error(`the handoff could not be recorded (${error.code ?? "unknown"})`);
      await options.onHandoff?.(handoff);
    },
  };
};
