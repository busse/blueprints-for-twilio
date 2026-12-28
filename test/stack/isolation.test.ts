// The isolation suite. It signs in as every seeded user and as anonymous,
// and asserts exact row counts from the seed plan in every table: a
// cross-firm read is zero rows (never an error), anonymous sees nothing, a
// deactivated user is a stranger everywhere, and direct writes are refused
// at the grant layer. It also checks that every table has row-level
// security, that viewers, adjusters, and the agent are refused the writes
// their role lacks, that another firm's ids read as missing, and that the TypeScript
// twins of the permission table and the policy check match the database.
// The price list tables are read by every active member and nobody else.
// It reads only, but its exact audit counts need a fresh seed.
import { beforeAll, describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";

import { APPOINTMENT_STATUSES } from "../../src/domain/appointments";
import { checkPolicy, type PolicyCheckInput, type PolicyRule } from "../../src/domain/policy";
import { PRICE_LIST_VERSIONS } from "../../src/domain/prices";
import { PROPOSAL_STATUSES } from "../../src/domain/proposals";
import { ROLE_PERMISSIONS, type MemberRole } from "../../src/domain/roles";
import { resolveSlot, type FirmExpectations, type FirmPlan } from "../../src/seed/scenario";
import {
  anon,
  countRows,
  firmIdOf,
  firstUserWith,
  idsOf,
  plan,
  service,
  signInClient,
} from "./harness";

/** Every table that carries firm_id, plus firms itself. */
const FIRM_TABLES = [
  "firms",
  "offices",
  "memberships",
  "territories",
  "territory_adjusters",
  "policyholders",
  "claims",
  "appointments",
  "firm_policies",
  "proposals",
  "receipts",
  "receipt_signals",
  "audit_log",
  "handoffs",
  "conversation_states",
  "inbound_events",
  "channel_conversations",
  "intelligence_events",
  "approval_settings",
  "passkey_credentials",
  "approval_text_settings",
  "contractor_availability",
  "supervision_flags",
  "supervision_rulings",
  "guidance_entries",
  "guidance_notes",
  "contact_consents",
  "reminders",
  "reminder_attempts",
] as const;

/**
 * The passkey sign-off tables the API roles can read. The seed leaves them
 * empty, so every reader counts zero rows at the baseline.
 * test/stack/approvals.test.ts checks their read policies with rows in them.
 */
const APPROVAL_TABLES = ["approval_settings", "passkey_credentials", "approval_text_settings"] as const satisfies readonly FirmTable[];

/**
 * The supervision tables. The seed records one flag, in Harbor Ridge, and
 * leaves the rest empty. Only admins and supervisors read the flag (the
 * agent recorded it and can't read it back). test/stack/supervision.test.ts
 * checks their read policies, functions, and isolation with more rows in
 * them.
 */
const SUPERVISION_TABLES = ["supervision_flags", "supervision_rulings", "guidance_entries", "guidance_notes"] as const satisfies readonly FirmTable[];

/**
 * Tables the API roles can't select from at all: the passkey challenges,
 * the verifier key, and the prepared approval texts.
 * A read is refused with a permission error, so it can't even count rows.
 */
const PRIVATE_TABLES = ["passkey_challenges", "passkey_verifier", "approval_texts"] as const;

/**
 * The reminder tables the seed leaves empty. The scheduler makes reminders
 * at run time, so every reader counts zero rows at the baseline.
 * test/stack/reminders.test.ts checks their read policies with rows in them.
 */
const REMINDER_TABLES = ["reminders", "reminder_attempts"] as const satisfies readonly FirmTable[];

/** Tables the firm's staff read and its agent account doesn't. */
const STAFF_TABLES: readonly FirmTable[] = ["contact_consents", "reminders", "reminder_attempts"];

/** Tables only the firm's admins and its agent account read. */
const ADMIN_AND_AGENT_TABLES: readonly FirmTable[] = ["conversation_states", "inbound_events", "channel_conversations"];

/** Tables only the firm's admins and supervisors read. The agent writes them and can't read them back. */
const ADMIN_AND_SUPERVISOR_TABLES: readonly FirmTable[] = ["intelligence_events", "receipt_signals"];

/** Tables no API role reads. */
const SERVICE_TABLES = [
  "firm_row_cap",
  "job_runs",
  "role_permissions",
  "usage_reconciliations",
] as const;

/** The public price list: every active member reads all of it, and nobody else reads any. */
const PRICE_TABLES = ["price_list_versions", "price_lines"] as const;

const PRICE_ROWS: Record<(typeof PRICE_TABLES)[number], number> = {
  price_list_versions: PRICE_LIST_VERSIONS.length,
  price_lines: PRICE_LIST_VERSIONS.reduce((total, version) => total + version.lines.length, 0),
};

/** Every table an API role can select from, under row-level security. */
const READABLE_TABLES = [...FIRM_TABLES, ...SERVICE_TABLES, ...PRICE_TABLES] as const;

const ALL_TABLES = [...READABLE_TABLES, ...PRIVATE_TABLES] as const;

type FirmTable = (typeof FIRM_TABLES)[number];

const EXPECTED_COLUMN: Record<
  Exclude<
    FirmTable,
    | "firms"
    | "audit_log"
    | (typeof APPROVAL_TABLES)[number]
    | (typeof SUPERVISION_TABLES)[number]
    | (typeof REMINDER_TABLES)[number]
  >,
  keyof FirmExpectations
> = {
  offices: "offices",
  memberships: "memberships",
  territories: "territories",
  territory_adjusters: "territoryAdjusters",
  policyholders: "policyholders",
  claims: "claims",
  appointments: "appointments",
  firm_policies: "firmPolicies",
  proposals: "proposals",
  receipts: "receipts",
  receipt_signals: "receiptSignals",
  handoffs: "handoffs",
  conversation_states: "conversationStates",
  inbound_events: "inboundEvents",
  channel_conversations: "channelConversations",
  intelligence_events: "intelligenceEvents",
  contractor_availability: "contractorAvailability",
  contact_consents: "contactConsents",
};

const isApprovalTable = (table: FirmTable): table is (typeof APPROVAL_TABLES)[number] =>
  (APPROVAL_TABLES as readonly FirmTable[]).includes(table);

const isSupervisionTable = (table: FirmTable): table is (typeof SUPERVISION_TABLES)[number] =>
  (SUPERVISION_TABLES as readonly FirmTable[]).includes(table);
const isReminderTable = (table: FirmTable): table is (typeof REMINDER_TABLES)[number] =>
  (REMINDER_TABLES as readonly FirmTable[]).includes(table);

const expectedCount = (firm: FirmPlan, table: FirmTable, role: MemberRole): number => {
  if (table === "firms") return 1;
  if (isApprovalTable(table)) return 0;
  if (table === "supervision_flags") return role === "admin" || role === "supervisor" ? firm.expected.supervisionFlags : 0;
  if (isSupervisionTable(table)) return 0;
  if (isReminderTable(table)) return 0;
  if (STAFF_TABLES.includes(table) && role === "agent") return 0;
  if (table === "audit_log") return role === "admin" ? firm.expected.auditRows : 0;
  if (ADMIN_AND_AGENT_TABLES.includes(table) && role !== "admin" && role !== "agent") return 0;
  if (ADMIN_AND_SUPERVISOR_TABLES.includes(table) && role !== "admin" && role !== "supervisor") return 0;
  return firm.expected[EXPECTED_COLUMN[table]] as number;
};

const clients = new Map<string, SupabaseClient>(); // `${slug}/${key}`
const firmIds = new Map<string, string>();

const clientOf = (slug: string, key: string): SupabaseClient => {
  const client = clients.get(`${slug}/${key}`);
  if (!client) throw new Error(`no client for ${slug}/${key}`);
  return client;
};

const firmIdBySlug = (slug: string): string => {
  const id = firmIds.get(slug);
  if (!id) throw new Error(`no firm id for ${slug}`);
  return id;
};

const activeWithRole = (firm: FirmPlan, role: MemberRole) =>
  firstUserWith(firm, (user) => user.active && user.role === role);

const clientWithRole = (firm: FirmPlan, role: MemberRole): SupabaseClient =>
  clientOf(firm.slug, activeWithRole(firm, role).key);

/** Ids of one firm's rows, read once by the service role. */
type FirmIds = {
  appointmentId: string;
  claimId: string;
  policyholderId: string;
  pendingProposalId: string;
  adjusterMembershipId: string;
  openHandoffId: string;
  /** The policyholder of one of the firm's open handoffs that names one. */
  handoffPolicyholderId: string;
  policyholderPhone: string;
  /** The number on the firm's seeded handoff for a number that isn't on file. */
  unmatchedPhone: string;
  /** The firm's seeded Twilio conversation. */
  conversationId: string;
};

const sampleIds = new Map<string, FirmIds>();

const idsFor = (firm: FirmPlan): FirmIds => {
  const ids = sampleIds.get(firm.slug);
  if (!ids) throw new Error(`no sample ids for ${firm.slug}`);
  return ids;
};

const firstId = async (query: PromiseLike<{ data: unknown; error: unknown }>): Promise<string> => {
  const { data, error } = await query;
  expect(error).toBeNull();
  const rows = data as { id: string }[];
  expect(rows.length).toBeGreaterThan(0);
  return rows[0]!.id;
};

beforeAll(async () => {
  for (const firm of plan.firms) {
    const firmId = await firmIdOf(firm);
    firmIds.set(firm.slug, firmId);
    // Every seeded account signs in, deactivated ones included. The account
    // is valid. Deactivation removes the membership's access.
    for (const user of firm.users) {
      clients.set(`${firm.slug}/${user.key}`, (await signInClient(user)).client);
    }
    sampleIds.set(firm.slug, {
      appointmentId: await firstId(
        service.from("appointments").select("id").eq("firm_id", firmId).eq("status", "scheduled").limit(1),
      ),
      claimId: await firstId(service.from("claims").select("id").eq("firm_id", firmId).limit(1)),
      policyholderId: await firstId(service.from("policyholders").select("id").eq("firm_id", firmId).limit(1)),
      pendingProposalId: await firstId(
        service.from("proposals").select("id").eq("firm_id", firmId).eq("status", "pending").limit(1),
      ),
      adjusterMembershipId: await firstId(
        service.from("memberships").select("id").eq("firm_id", firmId).eq("role", "adjuster").eq("active", true).limit(1),
      ),
      openHandoffId: await firstId(service.from("handoffs").select("id").eq("firm_id", firmId).eq("status", "open").limit(1)),
      handoffPolicyholderId: ((await service.from("handoffs").select("policyholder_id").eq("firm_id", firmId).eq("status", "open").not("policyholder_id", "is", null).limit(1).single()).data as { policyholder_id: string }).policyholder_id,
      policyholderPhone: ((await service.from("policyholders").select("phone").eq("firm_id", firmId).limit(1).single()).data as { phone: string }).phone,
      unmatchedPhone: firm.agentRecords.unmatchedHandoffs[0]!.phone,
      conversationId: firm.agentRecords.channelConversations[0]!.conversationId,
    });
  }
}, 120_000);

// ------------------------------------------------------------ schema-wide checks

describe("every table is covered", () => {
  type TableSecurity = { table_name: string; rls_enabled: boolean; api_privileges: string[] };

  const report = async (): Promise<TableSecurity[]> => {
    const { data, error } = await service.rpc("table_security_report");
    expect(error).toBeNull();
    return data as TableSecurity[];
  };

  it("this suite names every table in the public schema", async () => {
    const tables = (await report()).map((row) => row.table_name).sort();
    expect(tables).toEqual([...ALL_TABLES].sort());
  });

  it("every table in the public schema has row-level security enabled", async () => {
    const withoutRls = (await report()).filter((row) => !row.rls_enabled).map((row) => row.table_name);
    expect(withoutRls).toEqual([]);
  });

  it("no API role holds any privilege beyond SELECT on any table", async () => {
    const granted = (await report()).filter((row) => row.api_privileges.length > 0);
    expect(granted).toEqual([]);
  });
});

// ------------------------------------------------------------ reads

describe("exact counts: every active user sees exactly their own firm", () => {
  for (const firm of plan.firms) {
    for (const user of firm.users.filter((candidate) => candidate.active)) {
      it(`${firm.slug}/${user.key} (${user.role})`, async () => {
        const client = clientOf(firm.slug, user.key);
        for (const table of FIRM_TABLES) {
          expect(await countRows(client, table), table).toBe(expectedCount(firm, table, user.role));
        }
        for (const table of SERVICE_TABLES) expect(await countRows(client, table), table).toBe(0);
        for (const table of PRICE_TABLES) expect(await countRows(client, table), table).toBe(PRICE_ROWS[table]);
      });
    }
  }
});

describe("statuses match the plan", () => {
  for (const firm of plan.firms) {
    it(`${firm.slug} appointments and proposals`, async () => {
      const viewer = clientWithRole(firm, "viewer");
      const appointments = await viewer.from("appointments").select("status");
      expect(appointments.error).toBeNull();
      const appointmentCounts = Object.fromEntries(APPOINTMENT_STATUSES.map((status) => [status, 0]));
      for (const row of appointments.data ?? []) appointmentCounts[row.status as string]! += 1;
      expect(appointmentCounts).toEqual(firm.expected.appointmentsByStatus);

      const proposals = await viewer.from("proposals").select("status");
      expect(proposals.error).toBeNull();
      const proposalCounts = Object.fromEntries(PROPOSAL_STATUSES.map((status) => [status, 0]));
      for (const row of proposals.data ?? []) proposalCounts[row.status as string]! += 1;
      expect(proposalCounts).toEqual(firm.expected.proposalsByStatus);
    });

    it(`${firm.slug} proposals carry the rules the plan expects`, async () => {
      const { data, error } = await service
        .from("proposals")
        .select("rules, default_outcome")
        .eq("firm_id", firmIdBySlug(firm.slug))
        .order("created_at", { ascending: true });
      expect(error).toBeNull();
      const expectedRules = firm.appointments.flatMap((appointment) =>
        appointment.steps.flatMap((step) => (step.action === "propose" ? [step.expectedRules] : [])),
      );
      expect((data ?? []).map((row) => row.rules)).toEqual(expectedRules);
      for (const row of data ?? []) expect(row.default_outcome).toBe("decline");
    });
  }
});

describe("cross-firm reads are zero rows, never an error", () => {
  for (const firm of plan.firms) {
    for (const user of firm.users.filter((candidate) => candidate.active)) {
      it(`${firm.slug}/${user.key} sees nothing of the other firms in any table`, async () => {
        const client = clientOf(firm.slug, user.key);
        for (const other of plan.firms.filter((candidate) => candidate.slug !== firm.slug)) {
          const otherId = firmIdBySlug(other.slug);
          for (const table of FIRM_TABLES) {
            const column = table === "firms" ? "id" : "firm_id";
            const { data, error } = await client.from(table).select("*").eq(column, otherId);
            expect(error, `${table}: ${error?.message}`).toBeNull();
            expect(data, `${table} of ${other.slug}`).toHaveLength(0);
          }
        }
      });
    }
  }
});

describe("the private tables refuse every API role's read", () => {
  for (const table of PRIVATE_TABLES) {
    it(`anon and an admin are refused reading ${table}`, async () => {
      const [firm] = plan.firms;
      for (const client of [anon, clientWithRole(firm!, "admin")]) {
        const { error } = await client.from(table).select("*").limit(1);
        expect(error?.code ?? error?.message, table).toMatch(/42501|permission denied/);
      }
    });
  }
});

describe("anonymous sees nothing anywhere", () => {
  for (const table of READABLE_TABLES) {
    it(`anon sees zero rows in ${table}`, async () => {
      expect(await countRows(anon, table)).toBe(0);
    });
  }
});

describe("a deactivated user is a stranger everywhere", () => {
  for (const firm of plan.firms) {
    for (const user of firm.users.filter((candidate) => !candidate.active)) {
      it(`${firm.slug}/${user.key} signs in and sees nothing`, async () => {
        const client = clientOf(firm.slug, user.key);
        for (const table of READABLE_TABLES) expect(await countRows(client, table), table).toBe(0);
      });

      it(`${firm.slug}/${user.key} cannot write`, async () => {
        const client = clientOf(firm.slug, user.key);
        const ids = idsFor(firm);
        const intake = await client.rpc("policyholder_create", {
          p_firm_id: firmIdBySlug(firm.slug),
          p_full_name: "Nobody Example",
          p_phone: "+12915550199",
          p_postal_code: "00011",
          p_messaging_consent: true,
          p_consent_source: "claim_intake",
        });
        expect(intake.error?.code).toBe("42501");
        // The appointment is in their own firm, and it still reads as missing.
        const confirm = await client.rpc("appointment_confirm", { p_appointment_id: ids.appointmentId });
        expect(confirm.error?.code).toBe("P0002");
      });
    }
  }
});

// ------------------------------------------------------------ writes

describe("no API role writes a table directly", () => {
  /** A column and value each table has, so the request reaches the database. */
  const probeOf = (table: (typeof ALL_TABLES)[number], firmId: string): [string, string] => {
    if (table === "firms") return ["id", firmId];
    if (table === "job_runs") return ["job", "seed"];
    if (table === "role_permissions") return ["permission", "claims.create"];
    if (table === "usage_reconciliations") return ["product", "sms"];
    if (table === "passkey_verifier") return ["singleton", "true"];
    if (table === "firm_row_cap") return ["id", "true"];
    if (table === "price_list_versions" || table === "price_lines") return ["version", "2026-12-10"];
    return ["firm_id", firmId];
  };

  for (const table of ALL_TABLES) {
    it(`an admin's insert, update, and delete on ${table} are refused loudly`, async () => {
      const [firm] = plan.firms;
      const client = clientWithRole(firm!, "admin");
      const [column, value] = probeOf(table, firmIdBySlug(firm!.slug));

      const insert = await client.from(table).insert({});
      expect(insert.error?.code, `insert ${table}: ${insert.error?.message}`).toBe("42501");

      const update = await client.from(table).update({ [column]: value }).eq(column, value);
      expect(update.error?.code, `update ${table}: ${update.error?.message}`).toBe("42501");

      const remove = await client.from(table).delete().eq(column, value);
      expect(remove.error?.code, `delete ${table}: ${remove.error?.message}`).toBe("42501");
    });
  }
});

/** Every audited function, called with valid ids from the caller's own firm. */
const ownFirmCalls = (firm: FirmPlan): [string, Record<string, unknown>][] => {
  const ids = idsFor(firm);
  const firmId = firmIdBySlug(firm.slug);
  const slot = resolveSlot({ day: 1, at: "10:00", minutes: 60 }, new Date(), firm.timeZone);
  return [
    ["policyholder_create", { p_firm_id: firmId, p_full_name: "Nobody Example", p_phone: "+12915550199", p_postal_code: "00011", p_messaging_consent: true, p_consent_source: "claim_intake" }],
    ["claim_create", { p_firm_id: firmId, p_claim_number: "NEVER-0001", p_policyholder_id: ids.policyholderId, p_line_of_business: "property", p_loss_date: "2026-01-01", p_filed_at: new Date().toISOString(), p_assigned_adjuster_id: ids.adjusterMembershipId }],
    ["appointment_book", { p_claim_id: ids.claimId, p_kind: "inspection", p_starts_at: slot.startsAt, p_ends_at: slot.endsAt }],
    ["appointment_reschedule", { p_appointment_id: ids.appointmentId, p_starts_at: slot.startsAt, p_ends_at: slot.endsAt }],
    ["appointment_confirm", { p_appointment_id: ids.appointmentId }],
    ["appointment_complete", { p_appointment_id: ids.appointmentId }],
    ["appointment_cancel", { p_appointment_id: ids.appointmentId }],
    ["proposal_create", { p_appointment_id: ids.appointmentId, p_change: "cancel", p_recommendation: "decline" }],
    ["proposal_decide", { p_proposal_id: ids.pendingProposalId, p_decision: "approve" }],
    ["firm_policy_update", { p_firm_id: firmId, p_inspection_deadline_days: 5, p_business_hours_start: "08:00", p_business_hours_end: "17:00", p_weekends_allowed: true, p_adjuster_change_allowed: true, p_quiet_hours_start: "21:00", p_quiet_hours_end: "08:00", p_proposal_expiry_minutes: 60, p_expiry_outcome: "decline", p_person_only_topics: ["coverage", "claim_value", "liability", "payment"] }],
    ["handoff_record", { p_policyholder_id: ids.handoffPolicyholderId, p_appointment_id: null, p_claim_id: null, p_topic: null, p_reason: "asked_for_person", p_summary: "Never recorded.", p_channel: "sms" }],
    ["handoff_claim", { p_handoff_id: ids.openHandoffId }],
    ["handoff_close", { p_handoff_id: ids.openHandoffId }],
    ["receipt_record", { p_appointment_id: ids.appointmentId, p_claim_id: null, p_channel: "sms", p_model_name: "never-written", p_input_tokens: 1, p_output_tokens: 1, p_message_segments: 1, p_latency_ms: 1, p_tool_calls: 0, p_outcome: "no_action" }],
    ["conversation_state_save", { p_firm_id: firmId, p_phone: ids.policyholderPhone, p_appointment_id: null, p_state: { turns: 9 }, p_ttl_minutes: 60 }],
    ["conversation_state_load", { p_firm_id: firmId, p_phone: ids.policyholderPhone }],
    ["inbound_event_claim", { p_firm_id: firmId, p_event_id: "never-claimed", p_channel: "sms" }],
    ["inbound_event_complete", { p_firm_id: firmId, p_event_id: `seed-${firm.slug}-0001`, p_outcome: "no_action" }],
    ["handoff_record_unmatched", { p_firm_id: firmId, p_phone: "+12915550198", p_channel: "voice", p_summary: "Never recorded." }],
    ["channel_conversation_record", { p_firm_id: firmId, p_conversation_id: "conv_never_recorded", p_channel: "sms", p_phone: null, p_call_sid: null }],
    ["intelligence_event_record", { p_firm_id: firmId, p_conversation_id: ids.conversationId, p_event_key: "never-recorded", p_operator_name: null, p_sentiment_label: null, p_sentiment_score: null, p_summary: null, p_payload: {} }],
  ];
};

describe("viewers cannot write", () => {
  for (const firm of plan.firms) {
    it(`${firm.slug}: every audited function refuses the viewer`, async () => {
      const viewer = clientWithRole(firm, "viewer");
      for (const [name, args] of ownFirmCalls(firm)) {
        const { error } = await viewer.rpc(name, args);
        expect(error?.code, `${name}: ${error?.message}`).toBe("42501");
      }
    });
  }
});

describe("adjusters cannot decide proposals or change policy", () => {
  for (const firm of plan.firms) {
    it(`${firm.slug}`, async () => {
      const adjuster = clientWithRole(firm, "adjuster");
      for (const [name, args] of ownFirmCalls(firm)) {
        if (name !== "proposal_decide" && name !== "firm_policy_update" && name !== "claim_create") continue;
        const { error } = await adjuster.rpc(name, args);
        expect(error?.code, `${name}: ${error?.message}`).toBe("42501");
      }
      const decline = await adjuster.rpc("proposal_decide", {
        p_proposal_id: idsFor(firm).pendingProposalId,
        p_decision: "decline",
      });
      expect(decline.error?.code).toBe("42501");
    });
  }
});

describe("the agent is limited to its own permissions", () => {
  for (const firm of plan.firms) {
    it(`${firm.slug}: the agent cannot decide, cancel, book, complete, record claims, or change policy`, async () => {
      const agent = clientWithRole(firm, "agent");
      const expected: Record<string, string> = {
        policyholder_create: "42501",
        claim_create: "42501",
        appointment_book: "42501",
        appointment_complete: "42501",
        // A cancel from a role that may only propose is sent to a proposal.
        appointment_cancel: "VL001",
        proposal_decide: "42501",
        firm_policy_update: "42501",
        handoff_claim: "42501",
        handoff_close: "42501",
      };
      for (const [name, args] of ownFirmCalls(firm)) {
        const code = expected[name];
        if (!code) continue;
        const { error } = await agent.rpc(name, args);
        expect(error?.code, `${name}: ${error?.message}`).toBe(code);
      }
    });
  }

  it("the permissions table refuses to give the agent a decision, the policy, or handoff management", async () => {
    for (const permission of ["proposals.decide", "policies.update", "appointments.cancel", "handoffs.manage"]) {
      const { error } = await service.from("role_permissions").insert({ role: "agent", permission });
      expect(error?.code, permission).toBe("23514");
    }
  });
});

describe("another firm's ids read as missing", () => {
  for (const firm of plan.firms) {
    const other = plan.firms[(plan.firms.indexOf(firm) + 1) % plan.firms.length]!;
    it(`${firm.slug}'s supervisor against ${other.slug}'s rows`, async () => {
      const supervisor = clientWithRole(firm, "supervisor");
      const ownIds = idsFor(firm);
      const foreign = idsFor(other);
      const slot = resolveSlot({ day: 1, at: "10:00", minutes: 60 }, new Date(), other.timeZone);
      const missing: [string, Record<string, unknown>][] = [
        ["policy_check", { p_appointment_id: foreign.appointmentId, p_cancel: true }],
        ["appointment_book", { p_claim_id: foreign.claimId, p_kind: "inspection", p_starts_at: slot.startsAt, p_ends_at: slot.endsAt }],
        ["appointment_reschedule", { p_appointment_id: foreign.appointmentId, p_starts_at: slot.startsAt, p_ends_at: slot.endsAt }],
        ["appointment_confirm", { p_appointment_id: foreign.appointmentId }],
        ["appointment_complete", { p_appointment_id: foreign.appointmentId }],
        ["appointment_cancel", { p_appointment_id: foreign.appointmentId }],
        ["proposal_create", { p_appointment_id: foreign.appointmentId, p_change: "cancel", p_recommendation: "decline" }],
        ["proposal_decide", { p_proposal_id: foreign.pendingProposalId, p_decision: "approve" }],
        // Own appointment, but another firm's adjuster.
        ["appointment_reschedule", { p_appointment_id: ownIds.appointmentId, p_starts_at: slot.startsAt, p_ends_at: slot.endsAt, p_adjuster_id: foreign.adjusterMembershipId }],
        // Own firm, but another firm's policyholder.
        ["claim_create", { p_firm_id: firmIdBySlug(firm.slug), p_claim_number: "NEVER-0002", p_policyholder_id: foreign.policyholderId, p_line_of_business: "auto", p_loss_date: "2026-01-01", p_filed_at: new Date().toISOString(), p_assigned_adjuster_id: ownIds.adjusterMembershipId }],
      ];
      for (const [name, args] of missing) {
        const { error } = await supervisor.rpc(name, args);
        expect(error?.code, `${name}: ${error?.message}`).toBe("P0002");
        expect(error?.message, name).toMatch(/not found$/);
      }
      // A made-up id gets the same answer as a real one in another firm.
      const madeUp = await supervisor.rpc("appointment_confirm", {
        p_appointment_id: "00000000-0000-4000-8000-000000000000",
      });
      const real = await supervisor.rpc("appointment_confirm", { p_appointment_id: foreign.appointmentId });
      expect(real.error?.code).toBe(madeUp.error?.code);
      expect(real.error?.message).toBe(madeUp.error?.message);
    });

    it(`${firm.slug}'s supervisor cannot act in ${other.slug} by naming its firm id`, async () => {
      const supervisor = clientWithRole(firm, "supervisor");
      const { error } = await supervisor.rpc("policyholder_create", {
        p_firm_id: firmIdBySlug(other.slug),
        p_full_name: "Nobody Example",
        p_phone: "+12915550199",
        p_postal_code: "00011",
        p_messaging_consent: true,
        p_consent_source: "claim_intake",
      });
      expect(error?.code).toBe("42501");
    });
  }
});

describe("handoffs, receipts, conversation state, and inbound events stay in their firm", () => {
  for (const firm of plan.firms) {
    const other = plan.firms[(plan.firms.indexOf(firm) + 1) % plan.firms.length]!;
    it(`${firm.slug}'s agent and staff against ${other.slug}'s rows`, async () => {
      const agent = clientWithRole(firm, "agent");
      const supervisor = clientWithRole(firm, "supervisor");
      const admin = clientWithRole(firm, "admin");
      const foreign = idsFor(other);
      const otherFirmId = firmIdBySlug(other.slug);
      const refused: [SupabaseClient, string, Record<string, unknown>, string][] = [
        [agent, "handoff_record", { p_policyholder_id: foreign.handoffPolicyholderId, p_appointment_id: null, p_claim_id: null, p_topic: null, p_reason: "asked_for_person", p_summary: "Never recorded.", p_channel: "sms" }, "P0002"],
        [agent, "receipt_record", { p_appointment_id: foreign.appointmentId, p_claim_id: null, p_channel: "sms", p_model_name: "never-written", p_input_tokens: 1, p_output_tokens: 1, p_message_segments: 1, p_latency_ms: 1, p_tool_calls: 0, p_outcome: "no_action" }, "P0002"],
        [agent, "receipt_record", { p_appointment_id: null, p_claim_id: foreign.claimId, p_channel: "sms", p_model_name: "never-written", p_input_tokens: 1, p_output_tokens: 1, p_message_segments: 1, p_latency_ms: 1, p_tool_calls: 0, p_outcome: "no_action" }, "P0002"],
        [agent, "conversation_state_save", { p_firm_id: otherFirmId, p_phone: foreign.policyholderPhone, p_appointment_id: null, p_state: { turns: 9 }, p_ttl_minutes: 60 }, "42501"],
        [agent, "conversation_state_load", { p_firm_id: otherFirmId, p_phone: foreign.policyholderPhone }, "42501"],
        [agent, "inbound_event_claim", { p_firm_id: otherFirmId, p_event_id: `seed-${other.slug}-0001`, p_channel: "sms" }, "42501"],
        [agent, "inbound_event_complete", { p_firm_id: otherFirmId, p_event_id: `seed-${other.slug}-0001`, p_outcome: "no_action" }, "42501"],
        [agent, "handoff_record_unmatched", { p_firm_id: otherFirmId, p_phone: "+12915550197", p_channel: "sms", p_summary: "Never recorded." }, "42501"],
        [agent, "channel_conversation_record", { p_firm_id: otherFirmId, p_conversation_id: "conv_never_recorded", p_channel: "sms", p_phone: null, p_call_sid: null }, "42501"],
        [agent, "intelligence_event_record", { p_firm_id: otherFirmId, p_conversation_id: foreign.conversationId, p_event_key: "never-recorded", p_operator_name: null, p_sentiment_label: null, p_sentiment_score: null, p_summary: null, p_payload: {} }, "42501"],
        // Its own firm id with another firm's conversation id: refused. The
        // answer says only that the conversation is another firm's, or missing.
        [agent, "channel_conversation_record", { p_firm_id: firmIdBySlug(firm.slug), p_conversation_id: foreign.conversationId, p_channel: "sms", p_phone: null, p_call_sid: null }, "VL004"],
        [agent, "intelligence_event_record", { p_firm_id: firmIdBySlug(firm.slug), p_conversation_id: foreign.conversationId, p_event_key: "never-recorded", p_operator_name: null, p_sentiment_label: null, p_sentiment_score: null, p_summary: null, p_payload: {} }, "P0002"],
        [supervisor, "handoff_claim", { p_handoff_id: foreign.openHandoffId }, "P0002"],
        [supervisor, "handoff_close", { p_handoff_id: foreign.openHandoffId }, "P0002"],
        // Staff can't fabricate a receipt, even in their own firm.
        [admin, "receipt_record", { p_appointment_id: idsFor(firm).appointmentId, p_claim_id: null, p_channel: "sms", p_model_name: "never-written", p_input_tokens: 1, p_output_tokens: 1, p_message_segments: 1, p_latency_ms: 1, p_tool_calls: 0, p_outcome: "no_action" }, "42501"],
      ];
      for (const [client, name, args, code] of refused) {
        const { error } = await client.rpc(name, args);
        expect(error?.code, `${name}: ${error?.message}`).toBe(code);
      }
    });
  }
});

describe("handoffs for numbers that aren't on file", () => {
  for (const firm of plan.firms) {
    it(`${firm.slug}: one per number per day, never for a policyholder's number, and never through handoff_record`, async () => {
      const agent = clientWithRole(firm, "agent");
      const firmId = firmIdBySlug(firm.slug);
      const ids = idsFor(firm);
      // The seeded number already has a handoff today, so nothing is written.
      const again = await agent.rpc("handoff_record_unmatched", { p_firm_id: firmId, p_phone: ids.unmatchedPhone, p_channel: "sms", p_summary: "Never recorded." });
      expect(again.error).toBeNull();
      expect(again.data).toBe("recent");
      const known = await agent.rpc("handoff_record_unmatched", { p_firm_id: firmId, p_phone: ids.policyholderPhone, p_channel: "sms", p_summary: "Never recorded." });
      expect(known.error).toBeNull();
      expect(known.data).toBe("known_number");
      // handoff_record stays strict: it refuses the reason for a number that isn't on file.
      const strict = await agent.rpc("handoff_record", { p_policyholder_id: ids.handoffPolicyholderId, p_appointment_id: null, p_claim_id: null, p_topic: null, p_reason: "unknown_number", p_summary: "Never recorded.", p_channel: "sms" });
      expect(strict.error?.code).toBe("P0001");
      const { data } = await service.from("handoffs").select("contact_phone, policyholder_id, reason").eq("firm_id", firmId).not("contact_phone", "is", null);
      expect(data).toEqual([{ contact_phone: ids.unmatchedPhone, policyholder_id: null, reason: "unknown_number" }]);
    });
  }

  it("the CHECKs refuse a handoff with neither or both of a policyholder and a number, or a mismatched reason", async () => {
    const [firm] = plan.firms;
    const firmId = firmIdBySlug(firm!.slug);
    const ids = idsFor(firm!);
    const base = { firm_id: firmId, summary: "Never recorded.", channel: "sms" };
    const shapes = [
      { ...base, reason: "unknown_number" },
      { ...base, reason: "asked_for_person", policyholder_id: ids.handoffPolicyholderId, contact_phone: ids.unmatchedPhone },
      { ...base, reason: "unknown_number", policyholder_id: ids.handoffPolicyholderId },
      { ...base, reason: "asked_for_person", contact_phone: ids.unmatchedPhone },
      { ...base, reason: "unknown_number", contact_phone: ids.unmatchedPhone, claim_id: ids.claimId },
      { ...base, reason: "unknown_number", contact_phone: "555-0100" },
    ];
    for (const shape of shapes) {
      const { error } = await service.from("handoffs").insert(shape);
      expect(error?.code, JSON.stringify(shape)).toBe("23514");
    }
  });
});

describe("channel conversations and intelligence events stay in their firm", () => {
  it("a conversation id can't be held by two firms, even by the service role", async () => {
    const [firm, other] = plan.firms;
    const { error } = await service
      .from("channel_conversations")
      .insert({ firm_id: firmIdBySlug(other!.slug), conversation_id: idsFor(firm!).conversationId, channel: "sms" });
    expect(error?.code).toBe("23505");
  });

  it("an intelligence event can't point at another firm's conversation, even by the service role", async () => {
    const [firm, other] = plan.firms;
    const { error } = await service.from("intelligence_events").insert({
      firm_id: firmIdBySlug(other!.slug),
      conversation_id: idsFor(firm!).conversationId,
      event_key: "never-recorded",
      payload: {},
    });
    expect(error?.code).toBe("23503");
  });

  for (const firm of plan.firms) {
    it(`${firm.slug}: the agent reads its own conversations and none of the intelligence events it stored`, async () => {
      const agent = clientWithRole(firm, "agent");
      const conversations = await agent.from("channel_conversations").select("conversation_id");
      expect(conversations.error).toBeNull();
      expect((conversations.data ?? []).map((row) => row.conversation_id).sort()).toEqual(
        firm.agentRecords.channelConversations.map((conversation) => conversation.conversationId).sort(),
      );
      expect(await countRows(agent, "intelligence_events")).toBe(0);
      expect(await countRows(clientWithRole(firm, "supervisor"), "channel_conversations")).toBe(0);
      expect(await countRows(clientWithRole(firm, "adjuster"), "intelligence_events")).toBe(0);
    });
  }
});

describe("service-only functions refuse every API role", () => {
  const SERVICE_ONLY: [string, Record<string, unknown>][] = [
    ["proposals_expire_due", {}],
    ["cost_report_all_firms", { p_from: "2026-12-01", p_to: "2026-12-31" }],
    ["table_security_report", {}],
    ["firm_row_cap_report", {}],
    ["firm_wipe", {}],
  ];

  it("an admin is refused with a permission error, and anon is refused", async () => {
    const [firm] = plan.firms;
    const admin = clientWithRole(firm!, "admin");
    const ids = idsFor(firm!);
    const receipt: [string, Record<string, unknown>] = [
      "receipt_write",
      { p_firm_id: firmIdBySlug(firm!.slug), p_appointment_id: ids.appointmentId, p_claim_id: null, p_channel: "sms", p_model_name: "claude-haiku-5-5", p_input_tokens: 1, p_output_tokens: 1, p_message_segments: 1, p_voice_seconds: 0, p_latency_ms: 1, p_outcome: "no_action" },
    ];
    for (const [name, args] of [...SERVICE_ONLY, receipt]) {
      const asAdmin = await admin.rpc(name, args);
      expect(asAdmin.error?.code, name).toBe("42501");
      const asAnon = await anon.rpc(name, args);
      expect(asAnon.error, name).not.toBeNull();
    }
  });

  it("anon cannot call the audited functions", async () => {
    const [firm] = plan.firms;
    for (const [name, args] of ownFirmCalls(firm!)) {
      const { error } = await anon.rpc(name, args);
      expect(error, name).not.toBeNull();
    }
  });
});

// ------------------------------------------------------------ twins

describe("the permissions table matches its TypeScript twin", () => {
  it("has exactly the rows ROLE_PERMISSIONS describes", async () => {
    const { data, error } = await service.from("role_permissions").select("role, permission");
    expect(error).toBeNull();
    const actual = (data ?? []).map((row) => `${row.role}:${row.permission}`).sort();
    const expected = Object.entries(ROLE_PERMISSIONS)
      .flatMap(([role, permissions]) => permissions.map((permission) => `${role}:${permission}`))
      .sort();
    expect(actual).toEqual(expected);
  });
});

describe("policy_check matches its TypeScript twin", () => {
  type PolicyRow = {
    business_hours_start: string;
    business_hours_end: string;
    weekends_allowed: boolean;
    adjuster_change_allowed: boolean;
  };
  type AppointmentRow = {
    id: string;
    adjuster_id: string;
    inspection_deadline: string | null;
    claims: { policyholders: { postal_code: string } };
  };

  for (const firm of plan.firms) {
    it(`${firm.slug}: every active appointment against a spread of requests`, async () => {
      const firmId = firmIdBySlug(firm.slug);
      const supervisor = clientWithRole(firm, "supervisor");
      const policyRow = await service.from("firm_policies").select("*").eq("firm_id", firmId).single();
      expect(policyRow.error).toBeNull();
      const policy = policyRow.data as PolicyRow;
      const coverageRows = await service
        .from("territory_adjusters")
        .select("adjuster_id, territories(postal_codes)")
        .eq("firm_id", firmId);
      expect(coverageRows.error).toBeNull();
      const coverage = new Map<string, string[]>();
      for (const row of (coverageRows.data ?? []) as unknown as { adjuster_id: string; territories: { postal_codes: string[] } }[]) {
        coverage.set(row.adjuster_id, [...(coverage.get(row.adjuster_id) ?? []), ...row.territories.postal_codes]);
      }
      const adjusterIds = await service
        .from("memberships")
        .select("id")
        .eq("firm_id", firmId)
        .eq("role", "adjuster")
        .eq("active", true);
      const appointments = await service
        .from("appointments")
        .select("id, adjuster_id, inspection_deadline, claims(policyholders(postal_code))")
        .eq("firm_id", firmId)
        .in("status", ["scheduled", "confirmed"]);
      expect(appointments.error).toBeNull();

      const now = new Date();
      const slots = [
        { day: 1, at: "10:00", minutes: 60 },
        { day: 2, at: "07:00", minutes: 60 },
        { day: 3, at: "16:30", minutes: 90 },
        { day: "saturday" as const, at: "10:00", minutes: 120 },
        { day: 20, at: "11:00", minutes: 60 },
      ].map((slot) => resolveSlot(slot, now, firm.timeZone));

      let compared = 0;
      const seenRules = new Set<PolicyRule>();
      for (const appointment of (appointments.data ?? []) as unknown as AppointmentRow[]) {
        const base = {
          policy: {
            timeZone: firm.timeZone,
            businessHoursStart: policy.business_hours_start,
            businessHoursEnd: policy.business_hours_end,
            weekendsAllowed: policy.weekends_allowed,
            adjusterChangeAllowed: policy.adjuster_change_allowed,
          },
          appointment: { adjusterId: appointment.adjuster_id, inspectionDeadline: appointment.inspection_deadline },
          policyholderPostalCode: appointment.claims.policyholders.postal_code,
        };
        const requests: { rpc: Record<string, unknown>; twin: PolicyCheckInput }[] = [
          {
            rpc: { p_appointment_id: appointment.id, p_cancel: true },
            twin: { ...base, requestedAdjusterPostalCodes: [], request: { change: "cancel" } },
          },
        ];
        for (const slot of slots) {
          for (const { id: adjusterId } of adjusterIds.data ?? []) {
            requests.push({
              rpc: { p_appointment_id: appointment.id, p_starts_at: slot.startsAt, p_ends_at: slot.endsAt, p_adjuster_id: adjusterId },
              twin: {
                ...base,
                requestedAdjusterPostalCodes: coverage.get(adjusterId as string) ?? [],
                request: { change: "move", ...slot, adjusterId: adjusterId as string },
              },
            });
          }
        }
        for (const request of requests) {
          const { data, error } = await supervisor.rpc("policy_check", request.rpc);
          expect(error).toBeNull();
          const twin = checkPolicy(request.twin);
          expect(data, JSON.stringify(request.rpc)).toEqual(twin);
          for (const rule of twin.rules) seenRules.add(rule);
          compared += 1;
        }
      }
      expect(compared).toBeGreaterThan(20);
      // The spread exercises most rules in every firm. Which ones depends on
      // the firm's settings, so only the always-on rules are required here.
      for (const rule of ["past_deadline", "outside_business_hours", "out_of_territory", "cancellation"] as const) {
        expect(seenRules.has(rule), `${firm.slug} never triggered ${rule}`).toBe(true);
      }
    }, 60_000);
  }
});

describe("seeded ids used by the suites", () => {
  it("every firm has rows to probe with", async () => {
    for (const firm of plan.firms) {
      expect((await idsOf("appointments", firmIdBySlug(firm.slug))).length).toBe(firm.expected.appointments);
    }
  });
});
