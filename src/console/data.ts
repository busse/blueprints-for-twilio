// The console's reads. Every query runs on the signed-in user's own client,
// so row-level security decides which rows come back: the user's own firm
// only, and the audit trail, Twilio conversation records, and Conversation
// Intelligence results only for the roles their read policies name. Nothing
// here takes a firm id from a request, and nothing filters by firm in the
// app. A failed read throws, and the router's error handler renders an
// error page, so an empty list is never a stand-in for a failed query.

import type { SupabaseClient } from "@supabase/supabase-js";

import type { A2hRecord } from "../approvals/a2h-proposal";
import type { HandoffStatus } from "../domain/handoffs";
import { countOpenFlags } from "./supervision/data";
import type { ProposalStatus } from "../domain/proposals";
import {
  COLUMNS,
  type AppointmentRow,
  type AuditRow,
  type ChannelConversationRow,
  type ClaimRow,
  type ConsoleTable,
  type FirmPolicyRow,
  type HandoffRow,
  type IntelligenceRow,
  type MembershipRow,
  type PolicyholderRow,
  type ProposalRow,
  type ReceiptRow,
} from "./rows";

const PENDING: ProposalStatus = "pending";
const OPEN: HandoffStatus = "open";

/** The most rows any one list reads. The pages say when a list is cut short. */
export const READ_LIMIT = 300;

type ReadResult = { data: unknown; error: { message: string } | null };

const rowsOf = async <Row>(table: ConsoleTable, query: PromiseLike<ReadResult>): Promise<Row[]> => {
  const { data, error } = await query;
  if (error) throw new Error(`read ${table}: ${error.message}`);
  return (data ?? []) as Row[];
};

const select = (database: SupabaseClient, table: ConsoleTable) =>
  database.from(table).select(COLUMNS[table]);

export const loadRoster = (database: SupabaseClient): Promise<MembershipRow[]> =>
  rowsOf("memberships", select(database, "memberships").order("display_name", { ascending: true }));

export const loadPolicyholders = (database: SupabaseClient, ids: readonly string[]): Promise<PolicyholderRow[]> =>
  ids.length === 0
    ? Promise.resolve([])
    : rowsOf("policyholders", select(database, "policyholders").in("id", [...new Set(ids)]));

export const loadClaims = (database: SupabaseClient, ids: readonly string[]): Promise<ClaimRow[]> =>
  ids.length === 0 ? Promise.resolve([]) : rowsOf("claims", select(database, "claims").in("id", [...new Set(ids)]));

export const loadAppointmentsBetween = (
  database: SupabaseClient,
  fromIso: string,
  untilIso: string,
): Promise<AppointmentRow[]> =>
  rowsOf(
    "appointments",
    select(database, "appointments")
      .gte("starts_at", fromIso)
      .lt("starts_at", untilIso)
      .order("starts_at", { ascending: true })
      .limit(READ_LIMIT),
  );

export const loadAppointments = (database: SupabaseClient, ids: readonly string[]): Promise<AppointmentRow[]> =>
  ids.length === 0
    ? Promise.resolve([])
    : rowsOf("appointments", select(database, "appointments").in("id", [...new Set(ids)]));

export const loadProposals = (database: SupabaseClient): Promise<ProposalRow[]> =>
  rowsOf(
    "proposals",
    select(database, "proposals").order("created_at", { ascending: false }).limit(READ_LIMIT),
  );

export const loadProposal = async (database: SupabaseClient, id: string): Promise<ProposalRow | null> => {
  const rows = await rowsOf<ProposalRow>("proposals", select(database, "proposals").eq("id", id).limit(1));
  return rows[0] ?? null;
};

export const loadHandoffs = (database: SupabaseClient): Promise<HandoffRow[]> =>
  rowsOf(
    "handoffs",
    select(database, "handoffs").order("created_at", { ascending: false }).limit(READ_LIMIT),
  );

export const loadReceiptsSince = (database: SupabaseClient, sinceIso: string): Promise<ReceiptRow[]> =>
  rowsOf(
    "receipts",
    select(database, "receipts")
      .gte("created_at", sinceIso)
      .order("created_at", { ascending: true })
      .limit(READ_LIMIT * 4),
  );

/** Zero rows for every role but admin: the audit_log_read policy decides. */
export const loadAuditSince = (database: SupabaseClient, sinceIso: string): Promise<AuditRow[]> =>
  rowsOf(
    "audit_log",
    select(database, "audit_log")
      .gte("created_at", sinceIso)
      .order("created_at", { ascending: false })
      .limit(READ_LIMIT),
  );

/** Zero rows for every role but admin: the channel_conversations_read policy decides. */
export const loadChannelConversations = (
  database: SupabaseClient,
  sinceIso: string,
): Promise<ChannelConversationRow[]> =>
  rowsOf(
    "channel_conversations",
    select(database, "channel_conversations")
      .gte("last_seen_at", sinceIso)
      .order("last_seen_at", { ascending: false })
      .limit(READ_LIMIT),
  );

/** Zero rows for every role but admin and supervisor: the intelligence_events_read policy decides. */
export const loadIntelligenceEvents = (database: SupabaseClient): Promise<IntelligenceRow[]> =>
  rowsOf(
    "intelligence_events",
    select(database, "intelligence_events").order("received_at", { ascending: false }).limit(50),
  );

/** The firm's one policy row. Row-level security returns only the reader's own firm. */
export const loadFirmPolicy = async (database: SupabaseClient): Promise<FirmPolicyRow | null> => {
  const rows = await rowsOf<FirmPolicyRow>("firm_policies", select(database, "firm_policies").limit(1));
  return rows[0] ?? null;
};

const countOf = async (table: ConsoleTable, query: PromiseLike<{ count: number | null; error: { message: string } | null }>) => {
  const { count, error } = await query;
  if (error) throw new Error(`count ${table}: ${error.message}`);
  return count ?? 0;
};

export type NavigationCounts = { pendingApprovals: number; openHandoffs: number; openFlags: number };

/**
 * The counts beside Approvals, Handoffs, and Supervision in the
 * navigation. A pending proposal past its expiry time is left out, because
 * the database refuses to decide it. Row-level security limits the flags
 * to the ones the reader may read.
 */
export const loadNavigationCounts = async (database: SupabaseClient, now: Date): Promise<NavigationCounts> => {
  const [pendingApprovals, openHandoffs, openFlags] = await Promise.all([
    countOf(
      "proposals",
      database
        .from("proposals")
        .select("id", { count: "exact", head: true })
        .eq("status", PENDING)
        .gt("expires_at", now.toISOString()),
    ),
    countOf("handoffs", database.from("handoffs").select("id", { count: "exact", head: true }).eq("status", OPEN)),
    countOpenFlags(database),
  ]);
  return { pendingApprovals, openHandoffs, openFlags };
};

/** What proposal_a2h_record answered: the record, or why the database refused. */
export type A2hRecordRead = { ok: true; record: A2hRecord } | { ok: false; code: "42501" | "P0002" };

/**
 * A proposal's stored A2H values, through proposal_a2h_record. The database
 * answers admins and supervisors of the proposal's firm only: anyone else
 * gets 42501, and a proposal in another firm reads as missing (P0002).
 */
export const loadA2hRecord = async (database: SupabaseClient, proposalId: string): Promise<A2hRecordRead> => {
  const { data, error } = await database.rpc("proposal_a2h_record", { p_proposal_id: proposalId });
  if (error) {
    if (error.code === "42501" || error.code === "P0002") return { ok: false, code: error.code };
    throw new Error(`read proposal_a2h_record: ${error.message}`);
  }
  return { ok: true, record: data as A2hRecord };
};
