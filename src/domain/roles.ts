// Roles and permissions. This is the pure TypeScript twin of the
// member_role enum and the role_permissions table (supabase/migrations).
// Route handlers and UI affordances consult this module. The database
// enforces the same rules on every call, and the isolation suite checks
// that ROLE_PERMISSIONS matches the role_permissions rows exactly.

export const MEMBER_ROLES = ["admin", "supervisor", "adjuster", "viewer", "agent"] as const;

export type MemberRole = (typeof MEMBER_ROLES)[number];

export const PERMISSIONS = [
  "claims.create",
  "appointments.book",
  "appointments.reschedule",
  "appointments.confirm",
  "appointments.complete",
  "appointments.cancel",
  "proposals.create",
  "proposals.decide",
  "policies.update",
  "handoffs.create",
  "handoffs.manage",
  "receipts.create",
  "conversations.record",
  "channel_conversations.record",
  "intelligence_events.record",
  "supervision_flags.record",
  "supervision.flag",
  "supervision.rule",
  "guidance.publish",
  "reminders.manage",
  "contacts.opt_out",
  "reminders.record",
  "firm.administer",
] as const;

export type Permission = (typeof PERMISSIONS)[number];

const FIELD_WORK: readonly Permission[] = [
  "appointments.book",
  "appointments.reschedule",
  "appointments.confirm",
  "appointments.complete",
  "proposals.create",
  "handoffs.manage",
  "supervision.flag",
  "reminders.manage",
];

const SUPERVISION: readonly Permission[] = [
  "claims.create",
  ...FIELD_WORK,
  "appointments.cancel",
  "proposals.decide",
  "supervision.rule",
  "guidance.publish",
];

/**
 * The automated scheduling assistant. It confirms, reschedules within
 * policy (the database refuses anything else), files proposals, records
 * handoffs and the receipt for its own turn, keeps its conversation state
 * and processed events, records which Twilio conversation belongs to its
 * firm, stores the Conversation Intelligence results routed to its firm,
 * and records a supervision flag when a fixed rule fires on one of them.
 * It also records an opt-out the channel code heard and how a reminder
 * call went. It never claims or closes a handoff, rules on a flag,
 * publishes guidance, records a consent, or cancels a reminder. The
 * role_permissions_agent_limited CHECK holds the same list in the database.
 */
export const AGENT_PERMISSIONS: readonly Permission[] = [
  "appointments.confirm",
  "appointments.reschedule",
  "proposals.create",
  "handoffs.create",
  "receipts.create",
  "conversations.record",
  "channel_conversations.record",
  "intelligence_events.record",
  "supervision_flags.record",
  "contacts.opt_out",
  "reminders.record",
];

export const ROLE_PERMISSIONS: Readonly<Record<MemberRole, readonly Permission[]>> = {
  admin: [...SUPERVISION, "policies.update", "firm.administer"],
  supervisor: SUPERVISION,
  adjuster: FIELD_WORK,
  viewer: [],
  agent: AGENT_PERMISSIONS,
};

/** A role name that arrived as text stays a string until this says otherwise. */
export const isMemberRole = (value: string): value is MemberRole =>
  (MEMBER_ROLES as readonly string[]).includes(value);

export const hasPermission = (role: MemberRole, permission: Permission): boolean =>
  ROLE_PERMISSIONS[role].includes(permission);

/** The audit trail is readable by admins only (the audit_log_read policy). */
export const canReadAuditLog = (role: MemberRole): boolean => role === "admin";

/**
 * The roles that may read the firm's cost report. cost_report checks the
 * same list in the database and refuses anyone else with 42501.
 */
export const COST_REPORT_ROLES: readonly MemberRole[] = ["admin", "supervisor"];

export const canReadCostReport = (role: MemberRole): boolean => COST_REPORT_ROLES.includes(role);

/**
 * The roles that may read Twilio Conversation Intelligence results. The
 * intelligence_events_read policy holds the same list in the database.
 */
export const INTELLIGENCE_READ_ROLES: readonly MemberRole[] = ["admin", "supervisor"];

export const canReadIntelligence = (role: MemberRole): boolean => INTELLIGENCE_READ_ROLES.includes(role);

/** The agent works through the database only. It has no web app session. */
export const canUseWebApp = (role: MemberRole): boolean => role !== "agent";

/**
 * The roles that read every supervision flag and ruling. The
 * supervision_flags_read and supervision_rulings_read policies hold the same
 * list, and a person also reads the flags they raised.
 */
export const SUPERVISION_READ_ROLES: readonly MemberRole[] = ["admin", "supervisor"];

export const canReadSupervision = (role: MemberRole): boolean => SUPERVISION_READ_ROLES.includes(role);
