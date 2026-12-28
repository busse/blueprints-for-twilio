// The mapping between a proposal and A2H (agent-to-human) protocol v1.0
// messages: an AUTHORIZE request to one supervisor, the RESPONSE a passkey
// decision becomes, and the status of a proposal that reached its deadline.
// Field names and enum values follow the spec files a2h_framework.md and
// a2h-protocol.yaml. Where the spec has no field for something, the value
// sits under params.extensions, and the README's mapping table says so.
//
// This module is pure. It reads no clock, signs nothing, and sends nothing.

export const A2H_VERSION = "1.0";
export const PASSKEY_FACTOR = "passkey.webauthn.v1";
export const AGENT_ID = "quillfeather.scheduling-assistant";
const TTL_SECONDS_MINIMUM = 30;
const TTL_SECONDS_MAXIMUM = 86_400;

export const DEADLINE_DEFAULT_REASON = "Nobody decided before the deadline, so the request is declined and the visit stays as booked.";

type A2hDecision = "APPROVE" | "DECLINE";

export type PasskeyProof = { credentialId: string; clientDataJSON: string; authenticatorData: string; signature: string; userHandle: string | null };

export type AuthorizeRequest = {
  a2h_version: typeof A2H_VERSION;
  interaction_id: string;
  type: "AUTHORIZE";
  message_id: string;
  agent_id: string;
  principal_id: string;
  channel: { type: "sms"; address: string; expires_at: string };
  created_at: string;
  render: { title: string; body: string };
  ttl_sec: number;
  assurance: { level: "HIGH"; required_factors: [typeof PASSKEY_FACTOR] };
  explanation_bundle: { why: string };
  params: {
    extensions: {
      deadline_default: { decision: "DECLINE"; reason: string };
      proposal: {
        policy_rule: { rule_id: string; description: string };
        supporting_evidence: { label: string; value: string }[];
        recommendation: { decision: A2hDecision };
        filed_by: string;
        requested_change: { booked_starts_at: string; booked_ends_at: string; starts_at: string; ends_at: string };
      };
    };
  };
};

export type AuthorizeResponse = {
  type: "RESPONSE";
  interaction_id: string;
  responds_to: string;
  status: "ANSWERED";
  decision: A2hDecision;
  decided_at: string;
  evidence: { factor: typeof PASSKEY_FACTOR; proof: PasskeyProof };
};

export type ExpiredStatus = {
  interaction_id: string;
  state: "EXPIRED";
  created_at: string;
  updated_at: string;
  error: { code: "ERR.EXPIRED"; message: string; timestamp: string };
  extensions: { outcome: { decision: "DECLINE"; source: "deadline_default"; reason: string } };
};

/** The proposal columns the mapping reads. */
export type ProposalRow = {
  id: string;
  a2h_request_message_id: string;
  rules: string[];
  evidence: Record<string, unknown>;
  requested_starts_at: string;
  requested_ends_at: string;
  original_starts_at: string;
  original_ends_at: string;
  recommendation: "approve" | "decline";
  status: "pending" | "approved" | "declined" | "expired";
  expires_at: string;
  default_outcome: "decline";
  created_at: string;
  decided_at: string | null;
  decided_assertion: PasskeyProof | null;
};

const RULE_TEXT: Readonly<Record<string, string>> = {
  weekend: "The new time is on a weekend",
  outside_business_hours: "The new time is outside business hours",
};

export const ruleText = (rule: string): string => RULE_TEXT[rule] ?? rule.replace(/_/g, " ");

/** Every piece of evidence as text, so an approver never signs past something the page left out. */
export const evidenceEntries = (evidence: Record<string, unknown>): { label: string; value: string }[] =>
  Object.entries(evidence)
    .map(([label, value]) => ({ label, value: typeof value === "string" ? (/^[\s\u200b-\u200f\u2060\ufeff]*$/.test(value) ? "(empty)" : value) : JSON.stringify(value) }));

const toDecision = (decision: "approve" | "decline"): A2hDecision => (decision === "approve" ? "APPROVE" : "DECLINE");

/** The link a supervisor opens. It names the proposal and nothing else: no token and no personal data. */
export const approvalUrlFor = (appOrigin: string, proposalId: string): string =>
  `${new URL(appOrigin).origin}/approvals/${encodeURIComponent(proposalId)}`;

/**
 * The text a supervisor would receive. It names the business and the
 * deadline, never the customer or the requested time, since a text can show
 * on a locked screen.
 */
export const approvalTextBody = (input: { businessName: string; deadline: string; url: string }): string =>
  `${input.businessName}: a scheduling request needs a supervisor's decision by ${input.deadline}. Sign in and confirm with your passkey: ${input.url}`;

/**
 * The AUTHORIZE request for one supervisor, as of `now`. The TTL is the
 * time left before the deadline, within the spec's 30 to 86,400 seconds,
 * and the deadline itself goes in channel.expires_at. Returns null when
 * the deadline is less than 30 seconds away, since A2H allows no shorter TTL.
 */
export const authorizeRequestFor = (input: {
  proposal: ProposalRow;
  businessName: string;
  deadlineText: string;
  filedByName: string;
  recipient: { userId: string; phone: string };
  appOrigin: string;
  now: Date;
}): AuthorizeRequest | null => {
  const { proposal } = input;
  const secondsLeft = Math.floor((Date.parse(proposal.expires_at) - input.now.getTime()) / 1000);
  if (secondsLeft < TTL_SECONDS_MINIMUM) return null;
  const rules = proposal.rules.map(ruleText);
  return {
    a2h_version: A2H_VERSION,
    interaction_id: proposal.id,
    type: "AUTHORIZE",
    message_id: proposal.a2h_request_message_id,
    agent_id: AGENT_ID,
    principal_id: input.recipient.userId,
    channel: { type: "sms", address: `tel:${input.recipient.phone}`, expires_at: new Date(proposal.expires_at).toISOString() },
    created_at: new Date(proposal.created_at).toISOString(),
    render: {
      title: "Decision needed",
      body: approvalTextBody({ businessName: input.businessName, deadline: input.deadlineText, url: approvalUrlFor(input.appOrigin, proposal.id) }),
    },
    ttl_sec: Math.min(secondsLeft, TTL_SECONDS_MAXIMUM),
    assurance: { level: "HIGH", required_factors: [PASSKEY_FACTOR] },
    explanation_bundle: { why: `${rules.join(". ")}.` },
    params: {
      extensions: {
        deadline_default: { decision: "DECLINE", reason: DEADLINE_DEFAULT_REASON },
        proposal: {
          policy_rule: { rule_id: proposal.rules.join(","), description: rules.join(". ") },
          supporting_evidence: evidenceEntries(proposal.evidence),
          recommendation: { decision: toDecision(proposal.recommendation) },
          filed_by: input.filedByName,
          requested_change: {
            booked_starts_at: new Date(proposal.original_starts_at).toISOString(),
            booked_ends_at: new Date(proposal.original_ends_at).toISOString(),
            starts_at: new Date(proposal.requested_starts_at).toISOString(),
            ends_at: new Date(proposal.requested_ends_at).toISOString(),
          },
        },
      },
    },
  };
};

/** The RESPONSE for a decided proposal, with the assertion the Worker verified as the evidence. */
export const responseFor = (proposal: ProposalRow): AuthorizeResponse | null =>
  (proposal.status === "approved" || proposal.status === "declined") && proposal.decided_at && proposal.decided_assertion
    ? {
        type: "RESPONSE",
        interaction_id: proposal.id,
        responds_to: proposal.a2h_request_message_id,
        status: "ANSWERED",
        decision: proposal.status === "approved" ? "APPROVE" : "DECLINE",
        decided_at: new Date(proposal.decided_at).toISOString(),
        evidence: { factor: PASSKEY_FACTOR, proof: proposal.decided_assertion },
      }
    : null;

/** The status of a proposal that reached its deadline. The outcome is the deadline default, an extension. */
export const expiredStatusFor = (proposal: ProposalRow): ExpiredStatus | null => {
  if (proposal.status !== "expired") return null;
  const deadline = new Date(proposal.expires_at).toISOString();
  return {
    interaction_id: proposal.id,
    state: "EXPIRED",
    created_at: new Date(proposal.created_at).toISOString(),
    updated_at: new Date(proposal.decided_at ?? proposal.expires_at).toISOString(),
    error: { code: "ERR.EXPIRED", message: "The deadline passed before anyone decided.", timestamp: deadline },
    extensions: { outcome: { decision: "DECLINE", source: "deadline_default", reason: DEADLINE_DEFAULT_REASON } },
  };
};
