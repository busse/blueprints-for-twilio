// A fake Supabase client for the console tests. It holds fixture rows for
// several firms and answers as row-level security would for one signed-in
// member: every table returns only that member's firm, and the audit trail,
// Twilio conversation records, and Conversation Intelligence results follow
// their read policies. Its database functions refuse with the same error
// codes and hints as the audited functions in supabase/migrations/, so a
// test can post an action the page hid and see the database path refuse it.
//
// It supports only what the console uses: select with a column list,
// eq, gt, gte, lt, in, order, limit, head counts, and rpc.

import type { SupabaseClient } from "@supabase/supabase-js";

import { ROLE_PERMISSIONS, type MemberRole, type Permission } from "../../src/domain/roles";
import { LOCKED_PERSON_ONLY_TOPICS, type RequestTopic } from "../../src/domain/policy";
import type { CostReport } from "../../src/views/costs";
import type { ConsoleTable } from "../../src/console/rows";
import { attestDecision, attestRegistration, deriveChallenge } from "../../src/approvals/webauthn";

export type Row = Record<string, unknown>;

/** The console's tables plus the passkey sign-off tables from 20261211200001_approval_signoff.sql. */
export type FakeTable =
  | ConsoleTable
  | "approval_settings"
  | "passkey_credentials"
  | "approval_text_settings"
  | "passkey_challenges"
  | "supervision_flags"
  | "supervision_rulings"
  | "guidance_entries"
  | "guidance_notes"
  | "offices"
  | "territories"
  | "territory_adjusters"
;

export type FakeTables = Partial<Record<FakeTable, Row[]>>;

/** Tables whose read policy returns only the reader's own rows. */
const OWN_ROWS: readonly FakeTable[] = ["passkey_credentials", "approval_text_settings"];

/** Tables no API role reads. */
const NO_READS: readonly FakeTable[] = ["passkey_challenges"];

export type FakeScope = { firmId: string; userId: string; role: MemberRole };

export type FakeError = { code: string; message: string; hint?: string | null };

export type FakeCall = { name: string; args: Record<string, unknown> };

const CHANGE_ROLES: readonly MemberRole[] = ["admin", "supervisor", "adjuster", "viewer"];

/**
 * What appointment_changes returns for one member, as
 * 20261213100001_field_view_and_admin.sql builds it from the audit trail:
 * the action, the actor's name and kind, and when, for any of the firm's
 * staff, and nothing for the agent. Never the row's detail.
 */
export const appointmentChangesFor = (tables: FakeTables, scope: FakeScope, appointmentIds: readonly string[], now: Date): Row[] => {
  if (!CHANGE_ROLES.includes(scope.role)) return [];
  const since = new Date(now.getTime() - 14 * 86_400_000).toISOString();
  const wanted = new Set(appointmentIds);
  return (tables.audit_log ?? [])
    .filter((row) => row["firm_id"] === scope.firmId && String(row["created_at"]) >= since)
    .flatMap((row) => {
      const detail = (row["detail"] ?? {}) as Row;
      const appointmentId =
        row["entity_type"] === "appointment" ? row["entity_id"] : row["entity_type"] === "proposal" ? detail["appointment_id"] : null;
      if (typeof appointmentId !== "string" || !wanted.has(appointmentId)) return [];
      const actor = (tables.memberships ?? []).find((member) => member["firm_id"] === scope.firmId && member["user_id"] === row["actor_id"]);
      return [
        {
          appointment_id: appointmentId,
          action: row["action"],
          actor_name: row["actor_id"] === null ? null : (actor?.["display_name"] ?? "A former member of the firm"),
          actor_kind: row["actor_id"] === null ? "job" : actor?.["role"] === "agent" ? "assistant" : "person",
          changed_at: row["created_at"],
        },
      ];
    })
    .sort((left, right) => String(right["changed_at"]).localeCompare(String(left["changed_at"])));
};

/** The read policies in 20261210120002_rls.sql, as roles that may read each table. */
const READ_ROLES: Partial<Record<FakeTable, readonly MemberRole[]>> = {
  audit_log: ["admin"],
  channel_conversations: ["admin", "agent"],
  intelligence_events: ["admin", "supervisor"],
  // 20261212100001_supervision_loop.sql. A person also reads the flags they
  // raised, which the visible() rule below adds.
  supervision_flags: ["admin", "supervisor"],
  supervision_rulings: ["admin", "supervisor"],
  guidance_notes: ["admin", "supervisor", "adjuster", "viewer"],
  contact_consents: ["admin", "supervisor", "adjuster", "viewer"],
  reminders: ["admin", "supervisor", "adjuster", "viewer"],
  reminder_attempts: ["admin", "supervisor", "adjuster", "viewer"],
};

type Filter = (row: Row) => boolean;

const compare = (left: unknown, right: unknown): number => {
  if (typeof left === "number" && typeof right === "number") return left - right;
  return String(left).localeCompare(String(right));
};

const project = (row: Row, columns: string[]): Row =>
  Object.fromEntries(columns.map((column) => [column, row[column] ?? null]));

export type FakeClient = {
  client: SupabaseClient;
  calls: FakeCall[];
  reads: string[];
  tables: FakeTables;
};

export const createFakeClient = (options: {
  tables: FakeTables;
  scope: FakeScope;
  now: Date;
  /** The JSON cost_report returns for the scoped firm. */
  costReport?: Record<string, unknown>;
  /** The JSON intelligence_operator_cost returns for the scoped firm. Zeros when absent. */
  operatorCost?: Record<string, unknown>;
  /** Makes one table's read fail, to check a failed read is not shown as empty. */
  failingTable?: FakeTable;
  /** The passkey verifier key the database holds. Without it, the passkey functions raise 55000. */
  verifierKey?: string;
  /** Seconds since the reader's last password sign-in, for passkey_registration_begin. */
  signedInSecondsAgo?: number;
  /**
   * More database functions, for a test of a page this fake doesn't model
   * yet. Each answers with the same shape as the built-in ones.
   */
  functions?: Record<string, (args: Record<string, unknown>, scope: FakeScope) => { data: unknown; error: FakeError | null }>;
}): FakeClient => {
  const { tables, scope } = options;
  const calls: FakeCall[] = [];
  const reads: string[] = [];

  const visible = (table: FakeTable): Row[] => {
    if (NO_READS.includes(table)) return [];
    const roles = READ_ROLES[table];
    if (table === "supervision_flags" && roles && !roles.includes(scope.role)) {
      return (tables[table] ?? []).filter(
        (row) => row["firm_id"] === scope.firmId && row["source"] === "person" && row["raised_by"] === scope.userId,
      );
    }
    if (roles && !roles.includes(scope.role)) return [];
    return (tables[table] ?? []).filter(
      (row) =>
        row["firm_id"] === scope.firmId &&
        (!OWN_ROWS.includes(table) || row["user_id"] === scope.userId || (table === "passkey_credentials" && scope.role === "admin")),
    );
  };

  const from = (table: FakeTable) => {
    const filters: Filter[] = [];
    let columns: string[] = [];
    let head = false;
    let ordering: { column: string; ascending: boolean }[] = [];
    let limit: number | null = null;

    const builder = {
      select(columnList: string, selectOptions?: { count?: string; head?: boolean }) {
        columns = columnList.split(",").map((column) => column.trim());
        head = selectOptions?.head === true;
        return builder;
      },
      eq(column: string, value: unknown) {
        filters.push((row) => row[column] === value);
        return builder;
      },
      gt(column: string, value: unknown) {
        filters.push((row) => compare(row[column], value) > 0);
        return builder;
      },
      gte(column: string, value: unknown) {
        filters.push((row) => compare(row[column], value) >= 0);
        return builder;
      },
      lt(column: string, value: unknown) {
        filters.push((row) => compare(row[column], value) < 0);
        return builder;
      },
      is(column: string, value: unknown) {
        filters.push((row) => (row[column] ?? null) === value);
        return builder;
      },
      in(column: string, values: readonly unknown[]) {
        filters.push((row) => values.includes(row[column]));
        return builder;
      },
      order(column: string, orderOptions?: { ascending?: boolean }) {
        ordering = [...ordering, { column, ascending: orderOptions?.ascending !== false }];
        return builder;
      },
      limit(count: number) {
        limit = count;
        return builder;
      },
      then<Result>(resolve: (value: unknown) => Result, reject?: (reason: unknown) => Result) {
        reads.push(table);
        if (options.failingTable === table) {
          return Promise.resolve({ data: null, error: { message: "connection reset" }, count: null }).then(resolve, reject);
        }
        let rows = visible(table).filter((row) => filters.every((filter) => filter(row)));
        for (const { column, ascending } of [...ordering].reverse()) {
          rows = [...rows].sort((left, right) => (ascending ? 1 : -1) * compare(left[column], right[column]));
        }
        if (limit !== null) rows = rows.slice(0, limit);
        const result = head
          ? { data: null, error: null, count: rows.length }
          : { data: rows.map((row) => project(row, columns)), error: null, count: null };
        return Promise.resolve(result).then(resolve, reject);
      },
    };
    return builder;
  };

  const holds = (permission: Permission): boolean => ROLE_PERMISSIONS[scope.role].includes(permission);

  const refuse = (code: string, message: string, hint: string | null = null) => ({
    data: null,
    error: { code, message, hint } satisfies FakeError,
  });

  const ok = (data: unknown = null) => ({ data, error: null });

  const findInFirm = (table: FakeTable, id: unknown): Row | undefined =>
    (tables[table] ?? []).find((row) => row["id"] === id && row["firm_id"] === scope.firmId);

  type Answer = { data: unknown; error: FakeError | null };

  const sessionSignoffAllowed = (): boolean =>
    (tables.approval_settings ?? []).some((row) => row["firm_id"] === scope.firmId && row["session_signoff_allowed"] === true);

  const ownCredentials = (): Row[] =>
    (tables.passkey_credentials ?? []).filter(
      (row) => row["firm_id"] === scope.firmId && row["user_id"] === scope.userId && (row["removed_at"] ?? null) === null,
    );

  const issueChallenge = async (purpose: "register" | "decide", proposalId: string | null, decision: string | null, lifetimeMs: number) => {
    const challenges = (tables.passkey_challenges ??= []);
    const nonce = `fake-nonce-${challenges.length + 1}`;
    const row: Row = {
      id: `00000000-0000-4000-9000-${(challenges.length + 1).toString(16).padStart(12, "0")}`,
      firm_id: scope.firmId,
      user_id: scope.userId,
      purpose,
      proposal_id: proposalId,
      decision,
      nonce,
      challenge: await deriveChallenge({
        purpose,
        nonce,
        userId: scope.userId,
        firmId: scope.firmId,
        proposalId,
        decision: decision as "approve" | "decline" | null,
      }),
      expires_at: new Date(options.now.getTime() + lifetimeMs).toISOString(),
      used_at: null,
    };
    challenges.push(row);
    return row;
  };

  const issuedFor = (id: unknown, purpose: string): Row | undefined =>
    (tables.passkey_challenges ?? []).find((row) => row["id"] === id && row["user_id"] === scope.userId && row["purpose"] === purpose);

  const spent = (issued: Row | undefined): boolean =>
    !issued || issued["used_at"] !== null || Date.parse(String(issued["expires_at"])) <= options.now.getTime();

  const functions: Record<string, (args: Record<string, unknown>) => Answer | Promise<Answer>> = {
    proposal_decide: (args) => decideCore(args, null),
    appointment_changes: (args) => ok(appointmentChangesFor(tables, scope, (args["p_appointment_ids"] ?? []) as string[], options.now)),
    passkey_decision_begin: async (args) => {
      const proposal = findInFirm("proposals", args["p_proposal_id"]);
      if (!proposal) return refuse("P0002", "proposal not found");
      if (!holds("proposals.decide")) return refuse("42501", "requires permission proposals.decide in this firm");
      if (proposal["created_by"] === scope.userId) return refuse("42501", "the person who filed a proposal cannot decide it", "own_proposal");
      if (proposal["status"] !== "pending" || Date.parse(String(proposal["expires_at"])) <= options.now.getTime()) {
        return refuse("VL003", "the proposal is already settled or past its deadline");
      }
      const credentials = ownCredentials();
      if (credentials.length === 0) return refuse("42501", "register a passkey before deciding proposals", "passkey_missing");
      const issued = await issueChallenge("decide", String(proposal["id"]), String(args["p_decision"]), 120_000);
      return ok({
        challenge_id: issued["id"],
        challenge: issued["challenge"],
        nonce: issued["nonce"],
        firm_id: issued["firm_id"],
        user_id: issued["user_id"],
        proposal_id: issued["proposal_id"],
        decision: issued["decision"],
        expires_at: issued["expires_at"],
        credential_ids: credentials.map((row) => row["credential_id"]),
      });
    },
    proposal_decide_signed: async (args) => {
      const issued = issuedFor(args["p_challenge_id"], "decide");
      if (spent(issued) || !issued) return refuse("VL005", "the passkey challenge is missing, used, or expired");
      // As the database does: the challenge value before the attestation, so a mixed-up form is never a key mismatch.
      if (args["p_challenge"] !== issued["challenge"]) return refuse("42501", "the signed challenge is not the one issued", "assertion_invalid");
      const credential = ownCredentials().find(
        (row) => row["credential_id"] === args["p_credential_id"] && row["firm_id"] === issued["firm_id"],
      );
      if (!credential) return refuse("42501", "that passkey is not registered to you in this firm", "assertion_invalid");
      if (!options.verifierKey) return refuse("55000", "the verifier key is missing");
      const expected = await attestDecision(options.verifierKey, {
        challengeId: String(issued["id"]),
        challenge: String(issued["challenge"]),
        userId: String(issued["user_id"]),
        firmId: String(issued["firm_id"]),
        proposalId: String(issued["proposal_id"]),
        decision: issued["decision"] as "approve" | "decline",
        credentialId: String(args["p_credential_id"]),
        signCount: Number(args["p_sign_count"]),
        assertionText: String(args["p_assertion"] ?? ""),
      });
      if (expected !== args["p_attestation"]) return refuse("42501", "the attestation does not match", "attestation_mismatch");
      const stored = Number(credential["sign_count"]);
      const next = Number(args["p_sign_count"]);
      if ((stored > 0 || next > 0) && next <= stored) return refuse("VL006", "the passkey signature counter did not move forward");
      issued["used_at"] = options.now.toISOString();
      credential["sign_count"] = next;
      credential["last_used_at"] = options.now.toISOString();
      return decideCore({ p_proposal_id: issued["proposal_id"], p_decision: issued["decision"] }, String(credential["id"]));
    },
    passkey_registration_begin: async (args) => {
      if (args["p_firm_id"] !== scope.firmId || !holds("proposals.decide")) {
        return refuse("42501", "requires permission proposals.decide in this firm");
      }
      if ((options.signedInSecondsAgo ?? 0) > 1800) {
        return refuse("42501", "adding a passkey needs a recent sign-in", "reauthentication_required");
      }
      const issued = await issueChallenge("register", null, null, 300_000);
      return ok({
        challenge_id: issued["id"],
        challenge: issued["challenge"],
        nonce: issued["nonce"],
        firm_id: issued["firm_id"],
        user_id: issued["user_id"],
        expires_at: issued["expires_at"],
        credential_ids: ownCredentials().map((row) => row["credential_id"]),
      });
    },
    passkey_registration_finish: async (args) => {
      const issued = issuedFor(args["p_challenge_id"], "register");
      if (spent(issued) || !issued) return refuse("VL005", "the passkey challenge is missing, used, or expired");
      if (!holds("proposals.decide")) return refuse("42501", "requires permission proposals.decide in this firm");
      if (!options.verifierKey) return refuse("55000", "the verifier key is missing");
      const expected = await attestRegistration(options.verifierKey, {
        challengeId: String(issued["id"]),
        challenge: String(issued["challenge"]),
        userId: String(issued["user_id"]),
        firmId: String(issued["firm_id"]),
        credentialId: String(args["p_credential_id"]),
        algorithm: Number(args["p_algorithm"]) as -7,
        signCount: Number(args["p_sign_count"]),
        publicKeyText: String(args["p_public_key"]),
      });
      if (expected !== args["p_attestation"]) return refuse("42501", "the attestation does not match", "attestation_mismatch");
      const credentials = (tables.passkey_credentials ??= []);
      if (credentials.some((row) => row["credential_id"] === args["p_credential_id"])) {
        return refuse("23505", "duplicate key value violates unique constraint");
      }
      issued["used_at"] = options.now.toISOString();
      const id = `00000000-0000-4000-a000-${(credentials.length + 1).toString(16).padStart(12, "0")}`;
      credentials.push({
        id,
        firm_id: scope.firmId,
        user_id: scope.userId,
        credential_id: args["p_credential_id"],
        public_key: JSON.parse(String(args["p_public_key"])) as unknown,
        algorithm: args["p_algorithm"],
        sign_count: args["p_sign_count"],
        label: args["p_label"],
        created_at: options.now.toISOString(),
        last_used_at: null,
      });
      return ok(id);
    },
    passkey_credential_remove: (args) => {
      const credential = findInFirm("passkey_credentials", args["p_credential"]);
      if (!credential) return refuse("P0002", "passkey not found");
      if (credential["user_id"] !== scope.userId && scope.role !== "admin") {
        return refuse("42501", "only the passkey's owner or an admin of the firm can remove it");
      }
      if ((credential["removed_at"] ?? null) !== null) return refuse("VL003", "the passkey is already removed");
      credential["removed_at"] = options.now.toISOString();
      credential["removed_by"] = scope.userId;
      return ok();
    },
    approval_text_setting_save: (args) => {
      if (args["p_firm_id"] !== scope.firmId || !holds("proposals.decide")) {
        return refuse("42501", "requires permission proposals.decide in this firm");
      }
      const phone = String(args["p_phone"] ?? "").trim() || null;
      if (phone !== null && !/^\+[1-9][0-9]{7,14}$/.test(phone)) return refuse("23514", "new row for relation \"approval_text_settings\" violates check constraint");
      if (args["p_enabled"] === true && phone === null) return refuse("23514", "new row for relation \"approval_text_settings\" violates check constraint");
      const settings = (tables.approval_text_settings ??= []);
      const existing = settings.find((row) => row["firm_id"] === scope.firmId && row["user_id"] === scope.userId);
      const values = { firm_id: scope.firmId, user_id: scope.userId, phone, texts_enabled: args["p_enabled"] === true };
      if (existing) Object.assign(existing, values);
      else settings.push(values);
      return ok();
    },
    handoff_claim: (args) => {
      const handoff = findInFirm("handoffs", args["p_handoff_id"]);
      if (!handoff) return refuse("P0002", "handoff not found");
      if (!holds("handoffs.manage")) return refuse("42501", "requires permission handoffs.manage in this firm");
      if (handoff["status"] !== "open") return refuse("VL003", `the handoff is already ${String(handoff["status"])}`);
      Object.assign(handoff, { status: "claimed", claimed_by: scope.userId, claimed_at: options.now.toISOString() });
      return ok();
    },
    // The reminder functions in 20261212200001_outbound_reminders.sql.
    contact_consent_record: (args) => {
      const holder = findInFirm("policyholders", args["p_policyholder_id"]);
      if (!holder) return refuse("P0002", "policyholder not found");
      if (!holds("reminders.manage")) return refuse("42501", "requires permission reminders.manage in this firm");
      if (!["voice", "sms"].includes(String(args["p_channel"])) || !["claim_intake", "phone_call", "sms_reply"].includes(String(args["p_source"]))) {
        return refuse("22023", "say how the policyholder gave consent");
      }
      return writeConsent(holder, String(args["p_channel"]), "consented", String(args["p_source"]));
    },
    contact_opt_out_record: (args) => {
      const holder = findInFirm("policyholders", args["p_policyholder_id"]);
      if (!holder) return refuse("P0002", "policyholder not found");
      if (!holds("reminders.manage")) return refuse("42501", "requires permission reminders.manage in this firm");
      if (!["voice", "sms"].includes(String(args["p_channel"]))) return refuse("22023", "a channel is required");
      for (const reminder of tables.reminders ?? []) {
        if (reminder["policyholder_id"] === holder["id"] && reminder["channel"] === args["p_channel"] && reminder["status"] === "pending") {
          Object.assign(reminder, { status: "skipped", reason: "opted_out" });
        }
      }
      return writeConsent(holder, String(args["p_channel"]), "opted_out", "staff");
    },
    reminder_cancel: (args) => {
      const reminder = findInFirm("reminders", args["p_reminder_id"]);
      if (!reminder) return refuse("P0002", "reminder not found");
      if (!holds("reminders.manage")) return refuse("42501", "requires permission reminders.manage in this firm");
      if (reminder["status"] !== "pending") return refuse("VL009", `the reminder is already ${String(reminder["status"])}`);
      Object.assign(reminder, { status: "cancelled", reason: "cancelled_by_staff", updated_at: options.now.toISOString() });
      return ok();
    },
  };

  const writeConsent = (holder: Row, channel: string, status: string, source: string): Answer => {
    const consents = (tables.contact_consents ??= []);
    const existing = consents.find((row) => row["policyholder_id"] === holder["id"] && row["channel"] === channel);
    const values = { firm_id: holder["firm_id"], policyholder_id: holder["id"], channel, status, source, recorded_at: options.now.toISOString() };
    if (existing) Object.assign(existing, values);
    else consents.push(values);
    return ok();
  };

  /** proposal_decide_core: the shared body, with the session gate when no credential signed. */
  const decideCore = (args: Record<string, unknown>, credentialId: string | null): Answer => {
      const proposal = findInFirm("proposals", args["p_proposal_id"]);
      if (!proposal) return refuse("P0002", "proposal not found");
      if (!holds("proposals.decide")) return refuse("42501", "requires permission proposals.decide in this firm");
      if (proposal["created_by"] === scope.userId) {
        return refuse(
          "42501",
          "the person who filed a proposal cannot decide it. Another supervisor or an admin must decide it",
          "own_proposal",
        );
      }
      if (proposal["status"] !== "pending") return refuse("VL003", `the proposal is already ${String(proposal["status"])}`);
      if (Date.parse(String(proposal["expires_at"])) <= options.now.getTime()) {
        return refuse("VL003", `the proposal expired at ${String(proposal["expires_at"])}`);
      }
      if (args["p_decision"] === "approve" && proposal["change"] === "move") {
        const adjuster = findInFirm("memberships", proposal["requested_adjuster_id"]);
        if (!adjuster || adjuster["active"] !== true || adjuster["role"] !== "adjuster") {
          return refuse(
            "P0001",
            "the requested adjuster is no longer an active adjuster in this firm. Decline the proposal instead",
          );
        }
      }
      if (credentialId === null && !sessionSignoffAllowed()) {
        return refuse("42501", "this firm decides proposals with a passkey", "passkey_required");
      }
      proposal["status"] = args["p_decision"] === "approve" ? "approved" : "declined";
      proposal["decided_by"] = scope.userId;
      proposal["decided_at"] = options.now.toISOString();
      proposal["decided_with"] = credentialId === null ? "session" : "passkey";
      proposal["decided_credential_id"] = credentialId;
      const signer = (tables.passkey_credentials ?? []).find((row) => row["id"] === credentialId);
      proposal["decided_credential_label"] = signer?.["label"] ?? null;
      proposal["decided_credential_created_at"] = signer?.["created_at"] ?? null;
      return ok();
  };

  Object.assign(functions, {
    handoff_close: (args) => {
      const handoff = findInFirm("handoffs", args["p_handoff_id"]);
      if (!handoff) return refuse("P0002", "handoff not found");
      if (!holds("handoffs.manage")) return refuse("42501", "requires permission handoffs.manage in this firm");
      if (handoff["status"] === "closed") return refuse("VL003", "the handoff is already closed");
      Object.assign(handoff, { status: "closed", closed_by: scope.userId, closed_at: options.now.toISOString() });
      return ok();
    },
    appointment_confirm: (args) => moveStatus(args, "confirmed", "appointments.confirm", ["scheduled"]),
    appointment_complete: (args) => moveStatus(args, "completed", "appointments.complete", ["scheduled", "confirmed"]),
    appointment_cancel: (args) => moveStatus(args, "cancelled", "appointments.cancel", ["scheduled", "confirmed"]),
    firm_policy_update: (args) => {
      if (args["p_firm_id"] !== scope.firmId || !holds("policies.update")) {
        return refuse("42501", "requires permission policies.update in this firm");
      }
      const policy = (tables.firm_policies ?? []).find((row) => row["firm_id"] === scope.firmId);
      if (!policy) return refuse("P0002", "policy not found");
      const violates = (constraint: string) =>
        refuse("23514", `new row for relation "firm_policies" violates check constraint "${constraint}"`);
      const days = Number(args["p_inspection_deadline_days"]);
      const minutes = Number(args["p_proposal_expiry_minutes"]);
      const topics = (args["p_person_only_topics"] ?? []) as RequestTopic[];
      if (days < 1 || days > 90) return violates("firm_policies_inspection_deadline_days_check");
      if (minutes < 5 || minutes > 2880) return violates("firm_policies_proposal_expiry_minutes_check");
      if (String(args["p_business_hours_start"]) >= String(args["p_business_hours_end"])) {
        return violates("firm_policies_business_hours");
      }
      if (args["p_quiet_hours_start"] === args["p_quiet_hours_end"]) return violates("firm_policies_quiet_hours");
      if (args["p_expiry_outcome"] === "approve") return violates("firm_policies_expiry_never_approves");
      if (!LOCKED_PERSON_ONLY_TOPICS.every((topic) => topics.includes(topic))) {
        return violates("firm_policies_person_only_locked");
      }
      Object.assign(policy, {
        inspection_deadline_days: days,
        business_hours_start: `${String(args["p_business_hours_start"])}:00`,
        business_hours_end: `${String(args["p_business_hours_end"])}:00`,
        weekends_allowed: args["p_weekends_allowed"],
        adjuster_change_allowed: args["p_adjuster_change_allowed"],
        quiet_hours_start: `${String(args["p_quiet_hours_start"])}:00`,
        quiet_hours_end: `${String(args["p_quiet_hours_end"])}:00`,
        proposal_expiry_minutes: minutes,
        expiry_outcome: args["p_expiry_outcome"],
        person_only_topics: topics,
        updated_at: options.now.toISOString(),
      });
      return ok();
    },
    // The supervision functions in 20261212100001_supervision_loop.sql, with
    // their refusals: P0002, 42501 (with own_flag), VL008, VL003.
    supervision_rule: (args) => {
      const flag = findInFirm("supervision_flags", args["p_flag_id"]);
      if (!flag) return refuse("P0002", "flag not found");
      if (!holds("supervision.rule")) return refuse("42501", "requires permission supervision.rule in this firm");
      if (flag["source"] === "person" && flag["raised_by"] === scope.userId) {
        return refuse("42501", "the person who raised a flag cannot rule on it", "own_flag");
      }
      const rulings = (tables.supervision_rulings ??= []);
      const current = rulings.find((row) => row["flag_id"] === flag["id"] && (row["superseded_by"] ?? null) === null);
      if (current && current["verdict"] === args["p_verdict"] && args["p_guidance_kind"] === null) {
        return refuse("VL008", "the flag is already ruled");
      }
      const id = `00000000-0000-4000-b000-${(rulings.length + 1).toString(16).padStart(12, "0")}`;
      if (current) current["superseded_by"] = id;
      rulings.push({
        id,
        firm_id: scope.firmId,
        flag_id: flag["id"],
        verdict: args["p_verdict"],
        note: args["p_note"],
        supersedes: current?.["id"] ?? null,
        superseded_by: null,
        decided_by: scope.userId,
        decided_at: options.now.toISOString(),
      });
      flag["state"] = "ruled";
      return ok(id);
    },
    // supervision_rule after a look at the ruling in force, from
    // 20261229200001_rulings_and_guidance.sql.
    supervision_rule_if_unchanged: ({ p_seen_ruling_id, ...args }) => {
      const flag = findInFirm("supervision_flags", args["p_flag_id"]);
      if (!flag) return refuse("P0002", "flag not found");
      if (!holds("supervision.rule")) return refuse("42501", "requires permission supervision.rule in this firm");
      const current = (tables.supervision_rulings ?? []).find((row) => row["flag_id"] === flag["id"] && (row["superseded_by"] ?? null) === null);
      if ((current?.["id"] ?? null) !== p_seen_ruling_id) return refuse("VL017", "the flag was ruled on since the caller read it");
      return functions["supervision_rule"]!(args);
    },
    guidance_withdraw: (args) => {
      const entry = findInFirm("guidance_entries", args["p_guidance_id"]);
      if (!entry) return refuse("P0002", "guidance not found");
      if (!holds("guidance.publish")) return refuse("42501", "requires permission guidance.publish in this firm");
      if (entry["status"] !== "active") return refuse("VL003", `the guidance is already ${String(entry["status"])}`);
      Object.assign(entry, { status: "withdrawn", ended_by: scope.userId, ended_at: options.now.toISOString() });
      return ok();
    },
    supervision_flag_raise: (args) => {
      const holder = findInFirm("policyholders", args["p_policyholder_id"]);
      if (!holder) return refuse("P0002", "policyholder not found");
      if (!holds("supervision.flag")) return refuse("42501", "requires permission supervision.flag in this firm");
      const flags = (tables.supervision_flags ??= []);
      const id = `00000000-0000-4000-c000-${(flags.length + 1).toString(16).padStart(12, "0")}`;
      flags.push({
        id,
        firm_id: scope.firmId,
        source: "person",
        conversation_id: null,
        policyholder_id: args["p_policyholder_id"],
        appointment_id: args["p_appointment_id"],
        claim_id: null,
        rule: "raised_by_person",
        operator_name: null,
        operator_result: null,
        note: args["p_note"],
        severity: args["p_severity"],
        state: "open",
        raised_by: scope.userId,
        created_at: options.now.toISOString(),
      });
      return ok(id);
    },
    cost_report: (args) => {
      if (args["p_firm_id"] !== scope.firmId || !(scope.role === "admin" || scope.role === "supervisor")) {
        return refuse("42501", "the cost report needs an admin or a supervisor of this firm");
      }
      return ok({ ...(options.costReport ?? {}), from: args["p_from"], to: args["p_to"] });
    },
    intelligence_operator_cost: (args) => {
      if (args["p_firm_id"] !== scope.firmId || !(scope.role === "admin" || scope.role === "supervisor")) {
        return refuse("42501", "the operator cost needs an admin or a supervisor of this firm");
      }
      return ok({
        events: 0,
        measured_events: 0,
        unmeasured_events: 0,
        unpriced_events: 0,
        measured_conversations: 0,
        characters: 0,
        cost_micro_usd: 0,
        ...(options.operatorCost ?? {}),
        from: args["p_from"],
        to: args["p_to"],
      });
    },
  } satisfies typeof functions);

  const moveStatus = (
    args: Record<string, unknown>,
    to: string,
    permission: Permission,
    from: readonly string[],
  ): { data: unknown; error: FakeError | null } => {
    const appointment = findInFirm("appointments", args["p_appointment_id"]);
    if (!appointment) return refuse("P0002", "appointment not found");
    if (to === "cancelled" && !holds("appointments.cancel") && holds("proposals.create")) {
      return refuse("VL001", "a cancellation from this role needs approval. Create a proposal instead");
    }
    if (!holds(permission)) return refuse("42501", `requires permission ${permission} in this firm`);
    if (!from.includes(String(appointment["status"]))) {
      return refuse("P0001", `illegal status transition ${String(appointment["status"])} -> ${to}`);
    }
    appointment["status"] = to;
    return ok();
  };

  const client = {
    from,
    rpc: (name: string, args: Record<string, unknown>) => {
      calls.push({ name, args });
      const extra = options.functions?.[name];
      if (extra) return Promise.resolve(extra(args, scope));
      const handler = functions[name];
      return Promise.resolve(handler ? handler(args) : refuse("42883", `function ${name} does not exist`));
    },
  } as unknown as SupabaseClient;

  return { client, calls, reads, tables };
};

/** The cost report JSON shape, for fixtures. */
export const costReportJson = (report: Omit<CostReport, "from" | "to" | "byOutcome" | "priceListVersions"> & {
  byOutcome: Record<string, { receipts: number; cost_micro_usd: number }>;
}) => ({
  conversations: report.conversations,
  receipts: report.receipts,
  total_cost_micro_usd: report.totalCostMicroUsd,
  partial_receipts: report.partialReceipts,
  by_outcome: report.byOutcome,
  saving_conversations: report.savingConversations,
  saving_cost_micro_usd: report.savingCostMicroUsd,
  saving_partial_receipts: report.savingPartialReceipts,
  saved_inspections: report.savedInspections,
  cost_per_conversation_micro_usd: report.costPerConversationMicroUsd,
  cost_per_saved_inspection_micro_usd: report.costPerSavedInspectionMicroUsd,
  fully_loaded_cost_per_saved_inspection_micro_usd: report.fullyLoadedCostPerSavedInspectionMicroUsd,
  price_list_versions: [{ version: "2026-12-10", effective_from: "2026-12-10", read_on_first: "2026-12-10", read_on_last: "2026-12-10" }],
});
