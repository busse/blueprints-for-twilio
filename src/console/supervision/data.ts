// The Supervision section's reads. Like the rest of the console, every read
// runs on the signed-in person's own client, so row-level security decides
// the rows: flags and rulings for the firm's admins and supervisors (and a
// person's own raised flags), guidance for every member, and guidance
// notes for staff. Nothing here filters by firm. A failed read throws.

import type { SupabaseClient } from "@supabase/supabase-js";

import type { GuidanceKind, GuidanceStatus } from "../../supervision/guidance";
import type { SupervisionFlagSource, SupervisionFlagState, SupervisionSeverity, SupervisionVerdict } from "../../supervision/flags";
import type { AppointmentRow, AuditRow, ClaimRow, HandoffRow, IntelligenceRow, PolicyholderRow, ProposalRow, ReceiptRow } from "../rows";
import { COLUMNS } from "../rows";

export type FlagRow = {
  id: string;
  firm_id: string;
  source: SupervisionFlagSource;
  conversation_id: string | null;
  policyholder_id: string | null;
  appointment_id: string | null;
  claim_id: string | null;
  rule: string;
  operator_name: string | null;
  operator_result: Record<string, unknown> | null;
  note: string | null;
  severity: SupervisionSeverity;
  state: SupervisionFlagState;
  raised_by: string | null;
  created_at: string;
};

export type RulingRow = {
  id: string;
  firm_id: string;
  flag_id: string;
  verdict: SupervisionVerdict;
  note: string | null;
  supersedes: string | null;
  superseded_by: string | null;
  decided_by: string;
  decided_at: string;
};

export type GuidanceRow = {
  id: string;
  firm_id: string;
  kind: GuidanceKind;
  parameters: Record<string, unknown>;
  version: number;
  status: GuidanceStatus;
  ruling_id: string;
  published_by: string;
  published_at: string;
  ended_by: string | null;
  ended_at: string | null;
};

export type GuidanceNoteRow = { guidance_id: string; firm_id: string; note: string };

export const SUPERVISION_COLUMNS = {
  supervision_flags:
    "id, firm_id, source, conversation_id, policyholder_id, appointment_id, claim_id, rule, operator_name, " +
    "operator_result, note, severity, state, raised_by, created_at",
  supervision_rulings: "id, firm_id, flag_id, verdict, note, supersedes, superseded_by, decided_by, decided_at",
  guidance_entries: "id, firm_id, kind, parameters, version, status, ruling_id, published_by, published_at, ended_by, ended_at",
  guidance_notes: "guidance_id, firm_id, note",
} as const;

type SupervisionTable = keyof typeof SUPERVISION_COLUMNS;

/** The most flags one list reads. */
export const FLAG_READ_LIMIT = 200;

type ReadResult = { data: unknown; error: { message: string } | null };

const rowsOf = async <Row>(table: string, query: PromiseLike<ReadResult>): Promise<Row[]> => {
  const { data, error } = await query;
  if (error) throw new Error(`read ${table}: ${error.message}`);
  return (data ?? []) as Row[];
};

const select = (database: SupabaseClient, table: SupervisionTable) => database.from(table).select(SUPERVISION_COLUMNS[table]);

export const loadFlags = (database: SupabaseClient): Promise<FlagRow[]> =>
  rowsOf("supervision_flags", select(database, "supervision_flags").order("created_at", { ascending: false }).limit(FLAG_READ_LIMIT));

export const loadFlag = async (database: SupabaseClient, id: string): Promise<FlagRow | null> =>
  (await rowsOf<FlagRow>("supervision_flags", select(database, "supervision_flags").eq("id", id).limit(1)))[0] ?? null;

export const loadRulings = (database: SupabaseClient, flagIds: readonly string[]): Promise<RulingRow[]> =>
  flagIds.length === 0
    ? Promise.resolve([])
    : rowsOf("supervision_rulings", select(database, "supervision_rulings").in("flag_id", [...new Set(flagIds)]).order("decided_at", { ascending: true }));

/** Rulings by id, for the guidance history's links back to each flag. */
export const loadRulingsById = (database: SupabaseClient, ids: readonly string[]): Promise<RulingRow[]> =>
  ids.length === 0 ? Promise.resolve([]) : rowsOf("supervision_rulings", select(database, "supervision_rulings").in("id", [...new Set(ids)]));

export const loadGuidance = (database: SupabaseClient): Promise<GuidanceRow[]> =>
  rowsOf("guidance_entries", select(database, "guidance_entries").order("published_at", { ascending: false }));

export const loadGuidanceNotes = (database: SupabaseClient, ids: readonly string[]): Promise<GuidanceNoteRow[]> =>
  ids.length === 0 ? Promise.resolve([]) : rowsOf("guidance_notes", select(database, "guidance_notes").in("guidance_id", [...new Set(ids)]));

/** The count beside Supervision in the navigation: flags nobody has ruled on yet. */
export const countOpenFlags = async (database: SupabaseClient): Promise<number> => {
  const { count, error } = await database.from("supervision_flags").select("id", { count: "exact", head: true }).eq("state", "open");
  if (error) throw new Error(`count supervision_flags: ${error.message}`);
  return count ?? 0;
};

/** What the assistant did around a flag, from the records the app keeps. There's no transcript. */
export type FlagRecords = {
  policyholder: PolicyholderRow | null;
  claims: ClaimRow[];
  appointments: AppointmentRow[];
  receipts: ReceiptRow[];
  proposals: ProposalRow[];
  handoffs: HandoffRow[];
  intelligence: IntelligenceRow[];
  /** The audit trail for the flag's appointment, or null when the reader's role can't read it. */
  audit: AuditRow[] | null;
};

const consoleSelect = <Table extends keyof typeof COLUMNS>(database: SupabaseClient, table: Table) =>
  database.from(table).select(COLUMNS[table]);

/** How far back the detail page reads the policyholder's receipts and changes. */
export const FLAG_RECORD_DAYS = 3;

export const loadFlagRecords = async (
  database: SupabaseClient,
  flag: FlagRow,
  options: { readAudit: boolean },
): Promise<FlagRecords> => {
  const since = new Date(new Date(flag.created_at).getTime() - FLAG_RECORD_DAYS * 86_400_000).toISOString();
  const policyholder = flag.policyholder_id
    ? ((await rowsOf<PolicyholderRow>("policyholders", consoleSelect(database, "policyholders").eq("id", flag.policyholder_id)))[0] ?? null)
    : null;
  const claims = flag.policyholder_id
    ? await rowsOf<ClaimRow>("claims", consoleSelect(database, "claims").eq("policyholder_id", flag.policyholder_id))
    : [];
  const claimIds = claims.map((claim) => claim.id);
  const appointments =
    claimIds.length === 0 ? [] : await rowsOf<AppointmentRow>("appointments", consoleSelect(database, "appointments").in("claim_id", claimIds));
  const appointmentIds = appointments.map((appointment) => appointment.id);
  const [byClaim, byAppointment, proposals, handoffs, intelligence, audit] = await Promise.all([
    claimIds.length === 0
      ? Promise.resolve([] as ReceiptRow[])
      : rowsOf<ReceiptRow>("receipts", consoleSelect(database, "receipts").in("claim_id", claimIds).gte("created_at", since)),
    appointmentIds.length === 0
      ? Promise.resolve([] as ReceiptRow[])
      : rowsOf<ReceiptRow>("receipts", consoleSelect(database, "receipts").in("appointment_id", appointmentIds).gte("created_at", since)),
    appointmentIds.length === 0
      ? Promise.resolve([] as ProposalRow[])
      : rowsOf<ProposalRow>("proposals", consoleSelect(database, "proposals").in("appointment_id", appointmentIds)),
    flag.policyholder_id
      ? rowsOf<HandoffRow>("handoffs", consoleSelect(database, "handoffs").eq("policyholder_id", flag.policyholder_id))
      : Promise.resolve([] as HandoffRow[]),
    flag.conversation_id
      ? rowsOf<IntelligenceRow>("intelligence_events", consoleSelect(database, "intelligence_events").eq("conversation_id", flag.conversation_id))
      : Promise.resolve([] as IntelligenceRow[]),
    options.readAudit && appointmentIds.length > 0
      ? rowsOf<AuditRow>(
          "audit_log",
          consoleSelect(database, "audit_log").in("entity_id", appointmentIds).gte("created_at", since).order("created_at", { ascending: true }),
        )
      : Promise.resolve(null),
  ]);
  const receipts = [...new Map([...byClaim, ...byAppointment].map((receipt) => [receipt.id, receipt])).values()].sort((left, right) =>
    left.created_at.localeCompare(right.created_at),
  );
  return { policyholder, claims, appointments, receipts, proposals, handoffs, intelligence, audit };
};
