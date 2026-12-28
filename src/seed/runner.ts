// The seed engine. It is deterministic, can be applied again at any time,
// and uses no Node-only APIs, so the same code runs from the CLI
// (scripts/seed.ts) and from the Worker's reset job (src/jobs/reset.ts).
//
// It has two entry points.
//
// - seedBaseline adds whatever part of the baseline is missing and changes
//   nothing that exists. It never deletes a row, so receipts, handoffs,
//   proposals, conversation records, and Conversation Intelligence events
//   from real conversations stay, and running it twice changes nothing.
// - restoreBaseline is the full demo reset. It wipes the firm-scoped data
//   (firm_wipe, service role), then builds the whole baseline again.
//
// Both look each seeded record up by its seed key before writing it. Rows
// the service role writes directly (auth users, firms, offices,
// memberships, territories) get stable ids derived from their seed keys
// (src/seed/ids.ts), so even a full reset gives them the same ids. Rows the
// audited functions write (policyholders, claims, appointments, and what
// hangs off them) get their ids from the database when first created, and
// seedBaseline never recreates them. Policyholders are matched by name and
// claims by claim number within the firm.
//
// The baseline comes from src/seed/scenario.ts in two parts.
//
// 1. Firm setup, as the service role: offices, memberships (including the
//    deactivated ones), territories and who covers them, and the firm's
//    scheduling policy. There is no setup surface in the app.
// 2. The lifecycle, through the same audited functions the app calls.
//    Policyholders, claims, appointments, status changes, reschedules,
//    proposals, and decisions are written by the seeded users' own
//    sessions, so row-level security and permission checks apply during
//    seeding and the database writes the audit trail. Receipts are written
//    by the service role through receipt_write, the only caller that
//    function accepts, which prices each one from its synthetic usage with
//    the same receipt_cost the agent's receipts use. Last, each firm's agent account records handoffs,
//    one conversation state, and one processed inbound event under its own
//    session, and staff claim and close some of the handoffs.
//
// The engine writes no job_runs receipt. Each caller writes its own.
//
// A target with publicDatabase set is a database whose staff sign-ins are
// public, such as the hosted demo's (src/seed/public-database.ts). Each
// agent account then gets the password the caller gives for it, or a fresh
// random one, on every run, and the firm row cap is turned on. Without it,
// agent accounts follow the published rule and the cap is off.
//
// Every run sets each agent account's password again, and a reset sets
// every seeded account's password and display name again too. A person who
// signs in with a published demo account and changes its password through
// the auth API locks the next visitor out only until the next reset.

import { createClient, type SupabaseClient } from "@supabase/supabase-js";

import { addOnce } from "./add-once";
import { seedId } from "./ids";
import { PUBLIC_DATABASE_ROW_CAP, publicAgentPasswords, withAgentPasswords } from "./public-database";
import {
  buildScenario,
  SEEDED_PROPOSAL_DEADLINE_HOURS,
  demonstrationPersonaOf,
  FORMER_DEMONSTRATION_NAMES,
  resolveFiledAt,
  resolveLossDate,
  resolveSlot,
  type FirmExpectations,
  type FirmPlan,
  type ScenarioPlan,
  type SeedUser,
} from "./scenario";

export interface SeedTarget {
  url: string;
  anonKey: string;
  serviceRoleKey: string;
  /** Progress lines. console.log for the CLI, Workers Logs for the job. */
  log?: (line: string) => void;
  /**
   * Set when the database's staff sign-ins are public. agentPasswords maps
   * an agent account's email to the password the caller will sign in with.
   * Every agent it doesn't name gets a fresh random password. Absent, agent
   * accounts follow the published rule and the firm row cap is off.
   */
  publicDatabase?: { agentPasswords: Readonly<Record<string, string>> };
}

export type FirmSummary = FirmExpectations & { slug: string };

const clientOptions = { auth: { persistSession: false, autoRefreshToken: false } };

/** The service-role client for a target. Exported for the job's receipts. */
export const serviceClient = (target: SeedTarget): SupabaseClient =>
  createClient(target.url, target.serviceRoleKey, clientOptions);

type SupabaseResult = { data: unknown; error: { message: string } | null };

/** Unwraps a Supabase response or throws with context. */
const must = <Result extends SupabaseResult>(
  result: Result,
  context: string,
): Extract<Result, { error: null }>["data"] => {
  if (result.error) throw new Error(`${context}: ${result.error.message}`);
  return result.data as Extract<Result, { error: null }>["data"];
};

/**
 * Makes sure every seed auth user exists, and returns a map of email to
 * user id. An account that exists keeps its id. Each account in `reassert`
 * gets its plan password and display name again.
 */
const ensureAuthUsers = async (
  service: SupabaseClient,
  users: readonly Pick<SeedUser, "email" | "password" | "displayName">[],
  reassert: (email: string) => boolean,
): Promise<Map<string, string>> => {
  const existing = must(
    await service.auth.admin.listUsers({ page: 1, perPage: 1000 }),
    "listUsers",
  );
  const idByEmail = new Map<string, string>(
    existing.users.map((user) => [user.email ?? "", user.id]),
  );
  const ids = new Map<string, string>();
  for (const user of users) {
    const found = idByEmail.get(user.email);
    if (found) {
      ids.set(user.email, found);
      if (reassert(user.email)) {
        // The error names the account only. The password is never in it.
        must(
          await service.auth.admin.updateUserById(found, {
            password: user.password,
            user_metadata: { display_name: user.displayName },
          }),
          `updateUser ${user.email}`,
        );
      }
      continue;
    }
    const created = must(
      await service.auth.admin.createUser({
        id: await seedId("user", user.email),
        email: user.email,
        password: user.password,
        email_confirm: true,
        user_metadata: { display_name: user.displayName },
      }),
      `createUser ${user.email}`,
    );
    ids.set(user.email, created.user.id);
  }
  return ids;
};

const signIn = async (target: SeedTarget, user: SeedUser): Promise<SupabaseClient> => {
  const client = createClient(target.url, target.anonKey, clientOptions);
  must(
    await client.auth.signInWithPassword({ email: user.email, password: user.password }),
    `sign in ${user.email}`,
  );
  return client;
};

/** Looks up a key in a map built during seeding, or throws with context. */
const lookup = <Value>(map: Map<string, Value>, key: string, context: string): Value => {
  const value = map.get(key);
  if (value === undefined) throw new Error(`${context}: no entry for ${key}`);
  return value;
};

/** Reads `id` and one key column of a firm's rows, as a map from key to id. */
const idsByKey = async (
  service: SupabaseClient,
  table: string,
  keyColumn: string,
  firmId: string,
): Promise<Map<string, string>> => {
  const rows = must(
    await service.from(table).select(`id, ${keyColumn}`).eq("firm_id", firmId),
    `${table} lookup`,
  ) as unknown as Record<string, string>[];
  return new Map(rows.map((row) => [String(row[keyColumn]), String(row["id"])]));
};

/**
 * Firm setup as the service role. Each office, membership, and territory
 * is looked up by its natural key in the firm (office name, user,
 * territory name). One that exists keeps its id and fields. One that's
 * missing is created with its stable seed id. Returns membership ids by
 * user key.
 */
const provisionFirm = async (
  service: SupabaseClient,
  plan: FirmPlan,
  firmId: string,
  userIds: Map<string, string>,
): Promise<Map<string, string>> => {
  const officeIds = await idsByKey(service, "offices", "name", firmId);
  const officeIdOf = (officeKey: string, context: string): string => {
    const office = plan.offices.find((candidate) => candidate.key === officeKey);
    if (!office) throw new Error(`${context}: no office ${officeKey}`);
    return lookup(officeIds, office.name, context);
  };
  for (const office of plan.offices) {
    if (officeIds.has(office.name)) continue;
    const id = await seedId("office", plan.slug, office.key);
    must(
      await service.from("offices").insert({ id, firm_id: firmId, name: office.name }),
      `${plan.slug}: office ${office.key}`,
    );
    officeIds.set(office.name, id);
  }

  const membershipIdsByUser = await idsByKey(service, "memberships", "user_id", firmId);
  const membershipIds = new Map<string, string>();
  for (const user of plan.users) {
    const userId = lookup(userIds, user.email, `${plan.slug}: auth user`);
    const existing = membershipIdsByUser.get(userId);
    if (existing) {
      membershipIds.set(user.key, existing);
      continue;
    }
    const id = await seedId("membership", plan.slug, user.key);
    must(
      await service.from("memberships").insert({
        id,
        firm_id: firmId,
        user_id: userId,
        role: user.role,
        office_id: user.officeKey ? officeIdOf(user.officeKey, `${plan.slug}: membership office`) : null,
        display_name: user.displayName,
        active: user.active,
      }),
      `${plan.slug}: membership ${user.key}`,
    );
    membershipIds.set(user.key, id);
  }

  const territoryIds = await idsByKey(service, "territories", "name", firmId);
  for (const territory of plan.territories) {
    // A territory that exists keeps its coverage too, as a person set it.
    if (territoryIds.has(territory.name)) continue;
    const id = await seedId("territory", plan.slug, territory.name);
    must(
      await service.from("territories").insert({
        id,
        firm_id: firmId,
        office_id: officeIdOf(territory.officeKey, `${plan.slug}: territory office`),
        name: territory.name,
        postal_codes: territory.postalCodes,
      }),
      `${plan.slug}: territory ${territory.name}`,
    );
    must(
      await service.from("territory_adjusters").insert(
        territory.adjusterKeys.map((adjusterKey) => ({
          firm_id: firmId,
          territory_id: id,
          adjuster_id: lookup(membershipIds, adjusterKey, `${plan.slug}: territory adjuster`),
        })),
      ),
      `${plan.slug}: coverage for ${territory.name}`,
    );
  }

  must(
    await service.from("firm_policies").upsert(
      {
        firm_id: firmId,
        inspection_deadline_days: plan.policy.inspectionDeadlineDays,
        business_hours_start: plan.policy.businessHoursStart,
        business_hours_end: plan.policy.businessHoursEnd,
        weekends_allowed: plan.policy.weekendsAllowed,
        adjuster_change_allowed: plan.policy.adjusterChangeAllowed,
        quiet_hours_start: plan.policy.quietHoursStart,
        quiet_hours_end: plan.policy.quietHoursEnd,
        proposal_expiry_minutes: plan.policy.proposalExpiryMinutes,
      },
      { onConflict: "firm_id", ignoreDuplicates: true },
    ),
    `${plan.slug}: policy`,
  );

  // Contractor availability is firm setup, like territories, so the
  // service role writes it and no audit row is written. A window that
  // exists is left as it is.
  const availability = plan.contractorAvailability.flatMap((contractor) =>
    contractor.windows.map((window) => ({
      firm_id: firmId,
      contractor_phone: contractor.contractorPhone,
      weekday: window.weekday,
      starts_at: window.startsAt,
      ends_at: window.endsAt,
    })),
  );
  if (availability.length > 0) {
    must(
      await service.from("contractor_availability").upsert(availability, {
        onConflict: "firm_id,contractor_phone,weekday,starts_at",
        ignoreDuplicates: true,
      }),
      `${plan.slug}: contractor availability`,
    );
  }
  return membershipIds;
};

/**
 * Whether a row matching every column value exists, as the service role sees
 * it. It reads one row instead of asking for a count with HEAD, because
 * PostgREST closes the connection after it answers a HEAD request, and the
 * write that follows would go out on an older connection.
 */
const rowExists = async (
  service: SupabaseClient,
  table: string,
  match: Record<string, string>,
  context: string,
): Promise<boolean> => {
  const { data, error } = await service.from(table).select("firm_id").match(match).limit(1);
  if (error) throw new Error(`${context}: ${error.message}`);
  return data.length > 0;
};

/**
 * The id of a seeded receipt on a claim that already existed, or null when
 * it isn't there. The service role wrote it with no recorded_by, and its
 * claim, channel, outcome, and token counts pick it out.
 */
const seededReceiptId = async (
  service: SupabaseClient,
  firmId: string,
  plan: FirmPlan,
  receiptIndex: number,
  context: string,
): Promise<string | null> => {
  const receipt = plan.receipts[receiptIndex];
  const claim = plan.claims.find((candidate) => candidate.key === receipt?.claimKey);
  if (!receipt || !claim) throw new Error(`${context}: the plan has no receipt ${receiptIndex}`);
  const claimRow = await service.from("claims").select("id").eq("firm_id", firmId).eq("claim_number", claim.claimNumber).maybeSingle();
  if (claimRow.error) throw new Error(`${context}: ${claimRow.error.message}`);
  if (!claimRow.data) return null;
  const found = await service
    .from("receipts")
    .select("id")
    .eq("firm_id", firmId)
    .eq("claim_id", (claimRow.data as { id: string }).id)
    .eq("channel", receipt.channel)
    .eq("outcome", receipt.outcome)
    .eq("input_tokens", receipt.inputTokens)
    .eq("output_tokens", receipt.outputTokens)
    .is("recorded_by", null)
    .order("created_at", { ascending: true })
    .limit(1);
  if (found.error) throw new Error(`${context}: ${found.error.message}`);
  return (found.data as { id: string }[])[0]?.id ?? null;
};

/** How many policyholders and claims one lifecycle run created. */
type LifecycleCounts = { policyholders: number; claims: number };

/**
 * The lifecycle, through the audited functions, as the seeded users. It
 * creates only what's missing: a policyholder whose name isn't in the firm,
 * a claim whose number isn't, and the appointments, proposals, receipts,
 * and handoffs of the claims it creates. Each agent record is created only
 * when its own key (conversation id, event key, or event id) is new.
 */
const runLifecycle = async (
  target: SeedTarget,
  service: SupabaseClient,
  plan: FirmPlan,
  firmId: string,
  membershipIds: Map<string, string>,
  userIds: Map<string, string>,
  seedInstant: Date,
): Promise<LifecycleCounts> => {
  // What exists already. A record found here is left exactly as it is,
  // and so is everything the plan hangs off it.
  const existingPolicyholders = await idsByKey(service, "policyholders", "full_name", firmId);
  // A demonstration persona still under its former name, in a database the
  // rename migration hasn't reached yet, is the same policyholder.
  for (const [formerName, name] of Object.entries(FORMER_DEMONSTRATION_NAMES)) {
    const formerId = existingPolicyholders.get(formerName);
    if (formerId && !existingPolicyholders.has(name)) existingPolicyholders.set(name, formerId);
  }
  const existingClaims = await idsByKey(service, "claims", "claim_number", firmId);
  const newClaims = plan.claims.filter((claim) => !existingClaims.has(claim.claimNumber));
  const newClaimKeys = new Set(newClaims.map((claim) => claim.key));
  const newPolicyholders = plan.policyholders.filter((holder) => !existingPolicyholders.has(holder.fullName));
  const newPolicyholderKeys = new Set(newPolicyholders.map((holder) => holder.key));
  const counts: LifecycleCounts = { policyholders: newPolicyholders.length, claims: newClaims.length };

  const clients = new Map<string, SupabaseClient>();
  for (const user of plan.users.filter((candidate) => candidate.active)) {
    clients.set(user.key, await signIn(target, user));
  }
  const clientOf = (key: string) => lookup(clients, key, `${plan.slug}: signed-in client`);
  const membershipOf = (key: string) => lookup(membershipIds, key, `${plan.slug}: membership`);
  const intake = plan.users.find((user) => user.active && user.role === "supervisor");
  if (!intake) throw new Error(`${plan.slug}: the plan has no active supervisor for intake`);
  const slotOf = (slot: Parameters<typeof resolveSlot>[0]) => resolveSlot(slot, seedInstant, plan.timeZone);

  const policyholderIds = new Map<string, string>();
  for (const holder of plan.policyholders) {
    const existing = existingPolicyholders.get(holder.fullName);
    if (existing) {
      policyholderIds.set(holder.key, existing);
      continue;
    }
    const id = must(
      await clientOf(intake.key).rpc("policyholder_create", {
        p_firm_id: firmId,
        p_full_name: holder.fullName,
        p_phone: holder.phone,
        p_postal_code: holder.postalCode,
        p_messaging_consent: holder.messagingConsent,
        p_consent_source: holder.consentSource,
        p_preferred_language: holder.preferredLanguage,
      }),
      `${plan.slug}: policyholder ${holder.key}`,
    ) as string;
    policyholderIds.set(holder.key, id);
  }
  for (const contact of plan.contacts.filter((candidate) => newPolicyholderKeys.has(candidate.policyholderKey))) {
    const policyholderId = lookup(policyholderIds, contact.policyholderKey, `${plan.slug}: policyholder`);
    must(
      await clientOf(intake.key).rpc("contact_consent_record", {
        p_policyholder_id: policyholderId,
        p_channel: contact.channel,
        p_source: contact.source,
      }),
      `${plan.slug}: consent ${contact.policyholderKey} ${contact.channel}`,
    );
    if (contact.optedOut) {
      must(
        await clientOf(intake.key).rpc("contact_opt_out_record", { p_policyholder_id: policyholderId, p_channel: contact.channel }),
        `${plan.slug}: opt-out ${contact.policyholderKey} ${contact.channel}`,
      );
    }
  }

  const claimIds = new Map<string, string>();
  for (const claim of newClaims) {
    const id = must(
      await clientOf(intake.key).rpc("claim_create", {
        p_firm_id: firmId,
        p_claim_number: claim.claimNumber,
        p_policyholder_id: lookup(policyholderIds, claim.policyholderKey, `${plan.slug}: policyholder`),
        p_line_of_business: claim.lineOfBusiness,
        p_loss_date: resolveLossDate(claim, seedInstant, plan.timeZone),
        p_filed_at: resolveFiledAt(claim, seedInstant),
        p_assigned_adjuster_id: membershipOf(claim.adjusterKey),
      }),
      `${plan.slug}: claim ${claim.key}`,
    ) as string;
    claimIds.set(claim.key, id);
  }

  // Indexed like plan.appointments. An appointment on a claim that existed
  // before this run is left alone, so its slot stays empty here.
  const appointmentIds: (string | undefined)[] = [];
  const pendingProposals: { id: string; requestedStart: number | null }[] = [];
  for (const [index, appointment] of plan.appointments.entries()) {
    if (!newClaimKeys.has(appointment.claimKey)) {
      appointmentIds.push(undefined);
      continue;
    }
    const context = `${plan.slug}: appointment ${index}`;
    const booked = slotOf(appointment.slot);
    const appointmentId = must(
      await clientOf(appointment.bookedBy).rpc("appointment_book", {
        p_claim_id: lookup(claimIds, appointment.claimKey, context),
        p_kind: appointment.kind,
        p_starts_at: booked.startsAt,
        p_ends_at: booked.endsAt,
        p_adjuster_id: appointment.adjusterKey ? membershipOf(appointment.adjusterKey) : null,
        p_contractor_name: appointment.contractor?.name ?? null,
        p_contractor_phone: appointment.contractor?.phone ?? null,
      }),
      `${context}: book`,
    ) as string;
    appointmentIds.push(appointmentId);

    for (const step of appointment.steps) {
      const caller = clientOf(step.by);
      if (step.action === "confirm" || step.action === "complete" || step.action === "cancel") {
        must(
          await caller.rpc(`appointment_${step.action}`, { p_appointment_id: appointmentId }),
          `${context}: ${step.action}`,
        );
      } else if (step.action === "reschedule") {
        const moved = slotOf(step.slot);
        must(
          await caller.rpc("appointment_reschedule", {
            p_appointment_id: appointmentId,
            p_starts_at: moved.startsAt,
            p_ends_at: moved.endsAt,
            p_adjuster_id: step.adjusterKey ? membershipOf(step.adjusterKey) : null,
          }),
          `${context}: reschedule`,
        );
      } else {
        const requested = step.change === "move" ? slotOf(step.slot) : null;
        const proposalId = must(
          await caller.rpc("proposal_create", {
            p_appointment_id: appointmentId,
            p_change: step.change,
            p_recommendation: step.recommendation,
            p_starts_at: requested?.startsAt ?? null,
            p_ends_at: requested?.endsAt ?? null,
            p_adjuster_id:
              step.change === "move" && step.adjusterKey ? membershipOf(step.adjusterKey) : null,
            p_evidence: { channel: "sms", request: step.request },
          }),
          `${context}: propose`,
        ) as string;
        if (step.decision) {
          // A historical decision, recorded as the person who made it
          // through a service-role-only function. It never touches the
          // firm's session sign-off switch.
          const decider = plan.users.find((user) => user.key === step.decision?.by);
          if (!decider) throw new Error(`${context}: no user ${step.decision.by}`);
          must(
            await service.rpc("proposal_decide_recorded", {
              p_proposal_id: proposalId,
              p_decision: step.decision.decision,
              p_decided_by: lookup(userIds, decider.email, `${context}: decider`),
            }),
            `${context}: decide`,
          );
        } else {
          pendingProposals.push({ id: proposalId, requestedStart: requested ? Date.parse(requested.startsAt) : null });
        }
      }
    }
  }

  // A pending proposal's deadline comes from the firm's policy, often two
  // hours or less, which would empty the Approvals page a few hours after a
  // reset. The service role moves each seeded pending proposal's deadline
  // to a day or more out, so a demonstration on the same day finds them
  // waiting, and never past the time the proposal asks for, which is the rule
  // the audited function keeps. That function stays the only way a person
  // files one.
  const latestDeadline = seedInstant.getTime() + SEEDED_PROPOSAL_DEADLINE_HOURS * 3_600_000;
  for (const proposal of pendingProposals) {
    const deadline = new Date(Math.min(latestDeadline, proposal.requestedStart ?? latestDeadline)).toISOString();
    must(await service.from("proposals").update({ expires_at: deadline }).eq("id", proposal.id), `${plan.slug}: pending proposal deadlines`);
  }

  const receiptIds = new Map<number, string>();
  for (const [index, receipt] of plan.receipts.entries()) {
    if (!newClaimKeys.has(receipt.claimKey)) continue;
    const appointmentId =
      receipt.appointmentIndex === null ? null : appointmentIds[receipt.appointmentIndex];
    if (appointmentId === undefined) throw new Error(`${plan.slug}: receipt ${index} has no appointment`);
    const receiptId = must(
      await service.rpc("receipt_write", {
        p_firm_id: firmId,
        p_appointment_id: appointmentId,
        p_claim_id: lookup(claimIds, receipt.claimKey, `${plan.slug}: receipt ${index}`),
        p_channel: receipt.channel,
        p_model_name: receipt.modelName,
        p_input_tokens: receipt.inputTokens,
        p_output_tokens: receipt.outputTokens,
        p_message_segments: receipt.messageSegments,
        p_voice_seconds: receipt.voiceSeconds,
        p_latency_ms: receipt.latencyMs,
        p_outcome: receipt.outcome,
        p_inbound_message_segments: receipt.inboundSegments,
        p_orchestrator_characters: receipt.orchestratorCharacters,
        p_memory_generation_characters: receipt.memoryGenerationCharacters,
        p_memory_recalls: receipt.memoryRecalls,
        p_tool_calls: receipt.toolCalls,
        p_cache_read_input_tokens: receipt.cacheReadInputTokens,
        p_cache_write_input_tokens: receipt.cacheWriteInputTokens,
        p_transcription_seconds: receipt.transcriptionSeconds,
        p_intelligence_operator_characters: receipt.intelligenceOperatorCharacters,
        p_model_calls: receipt.modelCalls,
        p_classifier_ms: receipt.classifierMs,
        p_model_ms: receipt.modelMs,
        p_tool_ms: receipt.toolMs,
        p_first_token_ms: receipt.firstTokenMs,
      }),
      `${plan.slug}: receipt ${index}`,
    ) as string;
    receiptIds.set(index, receiptId);
  }

  // The receipts' signals, for the Misses page. A receipt written above has
  // its id. A receipt on a claim that already existed is found by its claim
  // and its own figures, as the service role wrote it. Each signal is added
  // only when the receipt has no row for it, so a run never changes a count.
  for (const seeded of plan.receiptSignals) {
    const context = `${plan.slug}: receipt ${seeded.receiptIndex} signals`;
    const receiptId = receiptIds.get(seeded.receiptIndex) ?? (await seededReceiptId(service, firmId, plan, seeded.receiptIndex, context));
    if (receiptId === null) continue;
    for (const [signal, count] of Object.entries(seeded.signals)) {
      await addOnce({
        context,
        exists: () => rowExists(service, "receipt_signals", { receipt_id: receiptId, signal }, context),
        add: () => service.from("receipt_signals").insert({ receipt_id: receiptId, firm_id: firmId, signal, count }),
      });
    }
  }

  // The agent's own records, under the agent's session, through the same
  // audited functions the SMS channel calls.
  const agent = plan.users.find((user) => user.active && user.role === "agent");
  if (!agent) throw new Error(`${plan.slug}: the plan has no active agent`);
  const agentClient = clientOf(agent.key);
  for (const [index, handoff] of plan.agentRecords.handoffs.entries()) {
    if (!newClaimKeys.has(handoff.claimKey)) continue;
    const context = `${plan.slug}: handoff ${index}`;
    const claim = plan.claims.find((candidate) => candidate.key === handoff.claimKey);
    if (!claim) throw new Error(`${context}: no claim ${handoff.claimKey}`);
    const appointmentIndex = plan.appointments.findIndex((appointment) => appointment.claimKey === claim.key);
    const handoffId = must(
      await agentClient.rpc("handoff_record", {
        p_policyholder_id: lookup(policyholderIds, claim.policyholderKey, context),
        p_appointment_id: appointmentIndex >= 0 ? (appointmentIds[appointmentIndex] ?? null) : null,
        p_claim_id: lookup(claimIds, claim.key, context),
        p_topic: handoff.topic,
        p_reason: handoff.reason,
        p_summary: handoff.summary,
        p_channel: handoff.channel,
      }),
      `${context}: record`,
    ) as string;
    if (handoff.claimedBy) {
      must(await clientOf(handoff.claimedBy).rpc("handoff_claim", { p_handoff_id: handoffId }), `${context}: claim`);
    }
    if (handoff.closedBy) {
      must(await clientOf(handoff.closedBy).rpc("handoff_close", { p_handoff_id: handoffId }), `${context}: close`);
    }
  }
  const recorded = (table: string, match: Record<string, string>, context: string) =>
    rowExists(service, table, { firm_id: firmId, ...match }, `${plan.slug}: ${context}`);
  for (const [index, unmatched] of plan.agentRecords.unmatchedHandoffs.entries()) {
    if (await recorded("handoffs", { contact_phone: unmatched.phone, summary: unmatched.summary }, "unmatched handoff")) continue;
    const answer = must(
      await agentClient.rpc("handoff_record_unmatched", {
        p_firm_id: firmId,
        p_phone: unmatched.phone,
        p_channel: unmatched.channel,
        p_summary: unmatched.summary,
      }),
      `${plan.slug}: unmatched handoff ${index}`,
    );
    if (answer !== "recorded") throw new Error(`${plan.slug}: unmatched handoff ${index} was ${String(answer)}`);
  }
  for (const [index, conversation] of plan.agentRecords.channelConversations.entries()) {
    const holder = plan.policyholders.find((candidate) => candidate.key === conversation.policyholderKey);
    if (!holder) throw new Error(`${plan.slug}: channel conversation ${index} has no policyholder`);
    if (await recorded("channel_conversations", { conversation_id: conversation.conversationId }, "channel conversation")) continue;
    const answer = must(
      await agentClient.rpc("channel_conversation_record", {
        p_firm_id: firmId,
        p_conversation_id: conversation.conversationId,
        p_channel: conversation.channel,
        p_phone: holder.phone,
        p_call_sid: null,
      }),
      `${plan.slug}: channel conversation ${index}`,
    );
    if (answer !== "recorded") throw new Error(`${plan.slug}: channel conversation ${index} was ${String(answer)}`);
  }
  // The supervision example: the flag a fixed rule raises from an operator
  // result, recorded by the agent as the intelligence webhook would.
  for (const [index, flag] of plan.agentRecords.supervisionFlags.entries()) {
    if (await recorded("supervision_flags", { event_key: flag.eventKey, rule: flag.rule }, "supervision flag")) continue;
    const answer = must(
      await agentClient.rpc("supervision_flag_record", {
        p_firm_id: firmId,
        p_conversation_id: flag.conversationId,
        p_event_key: flag.eventKey,
        p_rule: flag.rule,
        p_operator_name: flag.operatorName,
        p_operator_result: flag.operatorResult,
        p_severity: flag.severity,
      }),
      `${plan.slug}: supervision flag ${index}`,
    );
    if (answer !== "recorded") throw new Error(`${plan.slug}: supervision flag ${index} was ${String(answer)}`);
  }
  for (const [index, event] of plan.agentRecords.intelligenceEvents.entries()) {
    if (await recorded("intelligence_events", { event_key: event.eventKey }, "intelligence event")) continue;
    const answer = must(
      await agentClient.rpc("intelligence_event_record", {
        p_firm_id: firmId,
        p_conversation_id: event.conversationId,
        p_event_key: event.eventKey,
        p_operator_name: event.operatorName,
        p_sentiment_label: event.sentimentLabel,
        p_sentiment_score: event.sentimentScore,
        p_summary: event.summary,
        p_payload: { format: "json", body: { seeded: true } },
      }),
      `${plan.slug}: intelligence event ${index}`,
    );
    if (answer !== "recorded") throw new Error(`${plan.slug}: intelligence event ${index} was ${String(answer)}`);
  }
  for (const [index, state] of plan.agentRecords.conversationStates.entries()) {
    if (!newPolicyholderKeys.has(state.policyholderKey)) continue;
    const holder = plan.policyholders.find((candidate) => candidate.key === state.policyholderKey);
    if (!holder) throw new Error(`${plan.slug}: conversation state ${index} has no policyholder`);
    must(
      await agentClient.rpc("conversation_state_save", {
        p_firm_id: firmId,
        p_phone: holder.phone,
        p_appointment_id: null,
        p_state: {
          turns: state.turns,
          unclear_turns_in_row: state.unclearTurnsInRow,
          tokens_used: 0,
          offered_slots: [],
        },
        p_ttl_minutes: 1440,
      }),
      `${plan.slug}: conversation state ${index}`,
    );
  }
  for (const eventId of plan.agentRecords.inboundEvents) {
    if (await recorded("inbound_events", { event_id: eventId }, "inbound event")) continue;
    const claimed = must(
      await agentClient.rpc("inbound_event_claim", { p_firm_id: firmId, p_event_id: eventId, p_channel: "sms" }),
      `${plan.slug}: claim event ${eventId}`,
    );
    if (claimed !== "claimed") throw new Error(`${plan.slug}: event ${eventId} was ${String(claimed)}`);
    must(
      await agentClient.rpc("inbound_event_complete", { p_firm_id: firmId, p_event_id: eventId, p_outcome: "no_action" }),
      `${plan.slug}: complete event ${eventId}`,
    );
  }
  return counts;
};

/** The scenario with this run's agent passwords: random ones on a public database, the published rule otherwise. */
const planFor = (target: SeedTarget): ScenarioPlan => {
  const plan = buildScenario();
  return target.publicDatabase ? withAgentPasswords(plan, publicAgentPasswords(plan, target.publicDatabase.agentPasswords)) : plan;
};

/** Whether a run builds on what exists or wipes the firm-scoped data first. */
export type SeedMode = "keep" | "reset";

/** One firm's line in a seed run: the plan's counts, and what this run created. */
export type FirmSeedResult = FirmSummary & { created: LifecycleCounts };

const buildBaseline = async (target: SeedTarget, mode: SeedMode): Promise<FirmSeedResult[]> => {
  const log = target.log ?? (() => {});
  const service = serviceClient(target);
  const plan = planFor(target);
  const seedInstant = new Date();

  // Every run puts agent accounts on their password for this run. A reset
  // also puts every person's published password and name back.
  const agentEmails = new Set(plan.firms.flatMap((firm) => firm.users.filter((user) => user.role === "agent").map((user) => user.email)));
  const userIds = await ensureAuthUsers(
    service,
    plan.firms.flatMap((firm) => firm.users),
    (email) => mode === "reset" || agentEmails.has(email),
  );
  must(
    await service
      .from("firm_row_cap")
      .update({ max_rows: target.publicDatabase ? PUBLIC_DATABASE_ROW_CAP : null })
      .eq("id", true),
    "firm row cap",
  );

  if (mode === "reset") must(await service.rpc("firm_wipe"), "firm_wipe");

  const results: FirmSeedResult[] = [];
  for (const firm of plan.firms) {
    const existing = must(
      await service.from("firms").select("id").eq("slug", firm.slug).maybeSingle(),
      `${firm.slug}: lookup`,
    ) as { id: string } | null;
    const firmFields = { name: firm.name, kind: firm.kind, time_zone: firm.timeZone };
    let firmId = existing?.id;
    if (firmId) {
      // A reset puts the firm's own fields back. A keep run leaves them.
      if (mode === "reset") {
        must(await service.from("firms").update(firmFields).eq("id", firmId), `${firm.slug}: update`);
      }
    } else {
      firmId = await seedId("firm", firm.slug);
      must(
        await service.from("firms").insert({ id: firmId, slug: firm.slug, ...firmFields }),
        `${firm.slug}: create`,
      );
    }
    const membershipIds = await provisionFirm(service, firm, firmId, userIds);
    const created = await runLifecycle(target, service, firm, firmId, membershipIds, userIds, seedInstant);
    results.push({ slug: firm.slug, ...firm.expected, created });
    if (created.claims === 0 && created.policyholders === 0) {
      log(`${firm.slug}: every seeded claim and policyholder exists, so they were left as they are`);
    } else {
      log(
        `${firm.slug}: created ${created.policyholders} policyholders and ${created.claims} claims ` +
          `(a fresh firm has ${firm.expected.claims} claims, ${firm.expected.appointments} appointments, ` +
          `${firm.expected.receipts} receipts, and ${firm.expected.handoffs} handoffs)`,
      );
    }
    const persona = demonstrationPersonaOf(firm);
    log(
      `${firm.slug}: demonstration persona ${persona.policyholder.fullName}, ` +
        `claim ${persona.claim.claimNumber}, inspection with ${persona.adjusterName} and no proposal`,
    );
  }
  return results;
};

/**
 * Adds whatever part of the baseline is missing and changes nothing that
 * exists except the agent accounts' passwords. It never deletes a row and
 * never changes an id, so it's safe to run on a database a person is
 * testing with, as often as you like.
 */
export const seedBaseline = (target: SeedTarget): Promise<FirmSeedResult[]> => buildBaseline(target, "keep");

/**
 * The full demo reset. It wipes firm-scoped data (every receipt, handoff,
 * proposal, and conversation record included) and rebuilds the baseline.
 * Firms survive and are matched by slug. Auth accounts survive and are
 * matched by email. Offices, memberships, and territories come back with
 * their stable seed ids, and memberships (roles and deactivations) are
 * rebuilt from the plan, so a reset restores account state as well as data.
 */
export const restoreBaseline = async (target: SeedTarget): Promise<FirmSummary[]> =>
  (await buildBaseline(target, "reset")).map(({ created: _created, ...summary }) => summary);
