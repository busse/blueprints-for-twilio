// Proposal states. This is the pure TypeScript twin of the
// proposal_status enum and of the checks proposal_decide makes before it
// acts (supabase/migrations/20261210120003_audited_functions.sql).

export const PROPOSAL_STATUSES = ["pending", "approved", "declined", "expired"] as const;

export type ProposalStatus = (typeof PROPOSAL_STATUSES)[number];

export const PROPOSAL_CHANGES = ["move", "cancel"] as const;

export type ProposalChange = (typeof PROPOSAL_CHANGES)[number];

/**
 * A proposal can be decided once, while it is pending and before its
 * expiry time. The database refuses anything else with VL003, even when
 * the expiry job has not run yet.
 */
export const isDecidable = (status: ProposalStatus, expiresAt: string, now: Date): boolean =>
  status === "pending" && new Date(expiresAt).getTime() > now.getTime();

/**
 * Whether this user may decide this proposal now: it is decidable and they
 * did not file it. The database refuses a self-decision with 42501.
 */
export const canDecideProposal = (
  proposal: { status: ProposalStatus; expiresAt: string; createdBy: string | null },
  userId: string,
  now: Date,
): boolean => isDecidable(proposal.status, proposal.expiresAt, now) && proposal.createdBy !== userId;

/** Pending proposals first. The order within each group is kept. */
export const pendingFirst = <Item extends { status: ProposalStatus }>(items: readonly Item[]): Item[] => [
  ...items.filter((item) => item.status === "pending"),
  ...items.filter((item) => item.status !== "pending"),
];
