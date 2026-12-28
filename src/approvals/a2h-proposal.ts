// The mapping between a proposal and A2H (agent-to-human) protocol
// messages. A proposal the assistant files becomes an AUTHORIZE request to
// one supervisor, a passkey decision becomes the RESPONSE, and a proposal
// that reaches its deadline becomes an EXPIRED status whose outcome is the
// deadline default. Every A2H field name and enum value here comes from
// types.ts, which follows the spec files a2h_framework.md and
// a2h-protocol.yaml. Where the spec is silent, the value sits under
// `extensions` and docs/approvals.md says so.
//
// a2hMessagesFor rebuilds a decided proposal's request and its RESPONSE or
// EXPIRED status from what the database stored (proposal_a2h_record): the
// request's message id, the verified passkey assertion, and the proposal
// itself. The console shows them to admins and supervisors.
//
// This module is pure. It reads no clock and sends nothing.

import { validateRequest } from "./lifecycle";
import {
  A2H_VERSION,
  PASSKEY_FACTOR,
  TTL_SECONDS_MAXIMUM,
  TTL_SECONDS_MINIMUM,
  type AuthorizeRequest,
  type Decision,
  type InteractionStatus,
  type PasskeyAssertionProof,
  type Response,
  type Result,
  type SupportingFact,
} from "./types";

/** The agent that files proposals. A2H wants a stable id per agent. */
export const APPROVAL_AGENT_ID = "visitline.scheduling-assistant";

/** The reason shown with the deadline default, and stored with the outcome. */
export const DEADLINE_DEFAULT_REASON =
  "Nobody decided before the deadline, so the request is declined and the inspection stays as booked.";

export type ProposalForA2h = {
  id: string;
  firm_id: string;
  change: "move" | "cancel";
  requested_starts_at: string | null;
  rules: readonly string[];
  evidence: Readonly<Record<string, unknown>>;
  recommendation: "approve" | "decline";
  expires_at: string;
  default_outcome: "approve" | "decline";
  decided_at?: string | null;
};

export type FirmForA2h = { id: string; name: string; timeZone: string };

const RULE_TEXT: Readonly<Record<string, string>> = {
  past_deadline: "The new time is after the inspection deadline",
  weekend: "The new time is on a weekend",
  outside_business_hours: "The new time is outside business hours",
  different_adjuster: "The request moves the visit to another adjuster",
  out_of_territory: "The new adjuster does not cover the policyholder's area",
  cancellation: "The request cancels the inspection",
};

const ruleText = (rule: string): string => RULE_TEXT[rule] ?? rule.replace(/_/g, " ");

const toDecision = (decision: "approve" | "decline"): Decision => (decision === "approve" ? "APPROVE" : "DECLINE");

const whenText = (iso: string, timeZone: string): string =>
  new Intl.DateTimeFormat("en-US", {
    timeZone,
    month: "long",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  })
    .format(new Date(iso))
    .replace(" AM", "am")
    .replace(" PM", "pm")
    .replace(" at ", ", ");

/** The link a supervisor opens. It names the proposal and nothing else: no token, no personal data. */
export const approvalUrlFor = (appOrigin: string, proposalId: string): string =>
  `${new URL(appOrigin).origin}/console/approvals/${encodeURIComponent(proposalId)}`;

/**
 * The text a supervisor receives. It names the firm and the deadline, never
 * the policyholder, the claim, or the requested time, because a text can be
 * read on a locked screen.
 */
export const approvalTextBody = (input: { firmName: string; expiresAt: string; timeZone: string; url: string }): string =>
  `Visitline: a scheduling request at ${input.firmName} needs a supervisor's decision by ${whenText(input.expiresAt, input.timeZone)}. ` +
  `Sign in and confirm with your passkey: ${input.url}`;

/** String evidence values become A2H supporting facts. Structured values are left out. */
const supportingFacts = (evidence: Readonly<Record<string, unknown>>): SupportingFact[] =>
  Object.entries(evidence)
    .filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[1].trim() !== "")
    .map(([label, value]) => ({ label, value: value.slice(0, 500) }));

/**
 * The AUTHORIZE request for one supervisor. `messageId` is the stored
 * UUIDv7 a RESPONSE names. `now` is when it's sent, and the TTL is the
 * time left until the proposal's deadline, clamped to the spec's 30 to
 * 86,400 seconds. A recipient with a phone gets the request as a text, and
 * the proposal's own deadline goes in `channel.expires_at`, which
 * lifecycle.ts honors when it comes first. A recipient with no phone reads
 * the request on the sign-off page, so it names no channel.
 */
export const approvalRequestFor = (input: {
  proposal: ProposalForA2h;
  firm: FirmForA2h;
  recipient: { userId: string; phone: string | null };
  appOrigin: string;
  messageId: string;
  now: Date;
}): Result<AuthorizeRequest> => {
  const { proposal, firm } = input;
  const secondsLeft = Math.floor((Date.parse(proposal.expires_at) - input.now.getTime()) / 1000);
  if (secondsLeft < TTL_SECONDS_MINIMUM) {
    return { ok: false, error: { code: "ERR.EXPIRED", message: "the proposal's deadline is less than 30 seconds away" } };
  }
  if (proposal.default_outcome !== "decline") {
    return { ok: false, error: { code: "ERR.INVALID_REQUEST", message: "a proposal's default can only be decline" } };
  }
  const url = approvalUrlFor(input.appOrigin, proposal.id);
  const body = approvalTextBody({ firmName: firm.name, expiresAt: proposal.expires_at, timeZone: firm.timeZone, url });
  const rules = proposal.rules.map(ruleText);
  return validateRequest<AuthorizeRequest>({
    a2h_version: A2H_VERSION,
    interaction_id: proposal.id,
    type: "AUTHORIZE",
    message_id: input.messageId,
    agent_id: APPROVAL_AGENT_ID,
    principal_id: input.recipient.userId,
    ...(input.recipient.phone === null
      ? {}
      : { channel: { type: "sms" as const, address: `tel:${input.recipient.phone}`, expires_at: new Date(proposal.expires_at).toISOString() } }),
    created_at: input.now.toISOString(),
    render: { title: "Decision needed", body },
    ttl_sec: Math.min(secondsLeft, TTL_SECONDS_MAXIMUM),
    assurance: { level: "HIGH", required_factors: [PASSKEY_FACTOR] },
    explanation_bundle: { why: `${rules.join(". ")}.` },
    params: {
      extensions: {
        deadline_default: { decision: "DECLINE", reason: DEADLINE_DEFAULT_REASON },
        proposal: {
          policy_rule: { rule_id: proposal.rules.join(","), description: rules.join(". ") },
          supporting_evidence: supportingFacts(proposal.evidence),
          recommendation: {
            decision: toDecision(proposal.recommendation),
            rationale:
              proposal.recommendation === "approve"
                ? "The assistant recommends approving the request."
                : "The assistant recommends declining the request.",
          },
        },
      },
    },
  });
};

/** The RESPONSE for a decision a supervisor signed with a passkey. */
export const signedResponseFor = (input: {
  proposalId: string;
  requestMessageId: string;
  decision: "approve" | "decline";
  decidedAt: string;
  assertion: PasskeyAssertionProof;
}): Response => ({
  type: "RESPONSE",
  interaction_id: input.proposalId,
  responds_to: input.requestMessageId,
  status: "ANSWERED",
  decision: toDecision(input.decision),
  decided_at: input.decidedAt,
  evidence: { factor: PASSKEY_FACTOR, proof: input.assertion },
});

/** The status of a proposal that reached its deadline with no decision. */
export const expiredStatusFor = (input: { proposal: ProposalForA2h; requestCreatedAt: string }): InteractionStatus => {
  const decidedAt = new Date(input.proposal.expires_at).toISOString();
  return {
    interaction_id: input.proposal.id,
    state: "EXPIRED",
    created_at: input.requestCreatedAt,
    updated_at: input.proposal.decided_at ? new Date(input.proposal.decided_at).toISOString() : decidedAt,
    error: { code: "ERR.EXPIRED", message: "The deadline passed before anyone decided.", timestamp: decidedAt },
    extensions: {
      expires_at: decidedAt,
      outcome: { decision: "DECLINE", source: "deadline_default", decided_at: decidedAt, decided_by: null, reason: DEADLINE_DEFAULT_REASON },
    },
  };
};

/** What proposal_a2h_record returns: the stored values a proposal's A2H messages are built from. */
export type A2hRecord = ProposalForA2h & {
  firm_name: string;
  time_zone: string;
  status: "pending" | "approved" | "declined" | "expired";
  created_at: string;
  decided_by: string | null;
  decided_with: "session" | "passkey" | "recorded" | null;
  a2h_request_message_id: string;
  decided_assertion: PasskeyAssertionProof | null;
  credential: { credential_id: string; public_key: Readonly<Record<string, unknown>>; algorithm: number } | null;
};

export type A2hMessages = {
  /** The AUTHORIZE request the decider answered. Null for a proposal nobody decided. */
  request: AuthorizeRequest | null;
  /** The RESPONSE, with the stored assertion as its evidence. Null without a passkey decision. */
  response: Response | null;
  /** The EXPIRED status of a proposal that reached its deadline. */
  status: InteractionStatus | null;
};

/**
 * A decided proposal's A2H messages, built from stored data only. The
 * request is the one on the sign-off page, sent when the proposal was
 * filed, to the person who decided, under the stored message id. The
 * RESPONSE names that id and carries the verified assertion the database
 * kept, so anyone with the passkey's public key can check it again. A
 * decision recorded without a passkey (the seed's history, or the
 * session-only path) has no evidence, so it has no RESPONSE.
 */
export const a2hMessagesFor = (record: A2hRecord, appOrigin: string): A2hMessages => {
  const firm = { id: record.firm_id, name: record.firm_name, timeZone: record.time_zone };
  const built =
    record.decided_by === null
      ? null
      : approvalRequestFor({
          proposal: record,
          firm,
          recipient: { userId: record.decided_by, phone: null },
          appOrigin,
          messageId: record.a2h_request_message_id,
          now: new Date(record.created_at),
        });
  const request = built?.ok ? built.value : null;
  const decided = record.status === "approved" || record.status === "declined";
  const response =
    decided && record.decided_with === "passkey" && record.decided_assertion && record.decided_at
      ? signedResponseFor({
          proposalId: record.id,
          requestMessageId: record.a2h_request_message_id,
          decision: record.status === "approved" ? "approve" : "decline",
          decidedAt: new Date(record.decided_at).toISOString(),
          assertion: record.decided_assertion,
        })
      : null;
  const status =
    record.status === "expired" ? expiredStatusFor({ proposal: record, requestCreatedAt: new Date(record.created_at).toISOString() }) : null;
  return { request, response, status };
};

/** A message as indented JSON, as the console shows it. The page escapes it as text. */
export const a2hJsonText = (message: unknown): string => JSON.stringify(message, null, 2);
