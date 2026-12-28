// Synthetic requests and answers for the approval tests. Every name,
// number and address is fictional.

import type {
  AuthorizeRequest,
  CollectRequest,
  HumanAnswer,
  InformRequest,
  PasskeyEvidence,
  PasskeyVerificationContext,
} from "../../src/approvals/types";

export const AGENT_ID = "did:web:scheduler.agent.example";
export const SUPERVISOR_ID = "usr_supervisor_0001";
export const OTHER_PRINCIPAL_ID = "usr_scheduler_0002";
export const SUPERVISOR_PHONE = "tel:+15555550123";

export const REQUESTED_AT = new Date("2026-12-11T15:00:00.000Z");

export const secondsAfter = (start: Date, seconds: number): Date =>
  new Date(start.getTime() + seconds * 1000);

export const weekendVisitRequest = (
  overrides: Partial<AuthorizeRequest> = {},
): AuthorizeRequest => ({
  a2h_version: "1.0",
  type: "AUTHORIZE",
  message_id: "0193b8a0-0000-7000-8000-000000000001",
  agent_id: AGENT_ID,
  principal_id: SUPERVISOR_ID,
  channel: { type: "sms", address: SUPERVISOR_PHONE },
  created_at: REQUESTED_AT.toISOString(),
  render: {
    title: "Weekend inspection request",
    body: "Move the roof inspection for claim CL-0042 from Friday, December 11 to Saturday, December 12 at 10:00am?",
  },
  ttl_sec: 3600,
  assurance: { level: "HIGH", required_factors: ["passkey.webauthn.v1"] },
  explanation_bundle: { why: "Firm policy allows inspections on weekdays only." },
  params: {
    extensions: {
      deadline_default: {
        decision: "DECLINE",
        reason: "No supervisor answered before the deadline, so the visit stays on Friday.",
      },
      proposal: {
        policy_rule: {
          rule_id: "inspections.weekdays_only",
          description: "Inspections are scheduled Monday to Friday.",
        },
        supporting_evidence: [
          { label: "Requested by", value: "Policyholder Avery Quill" },
          { label: "Reason given", value: "Works weekdays out of town" },
          { label: "Adjuster availability", value: "Dana Fernwood is on call Saturday" },
        ],
        recommendation: {
          decision: "APPROVE",
          rationale: "An adjuster is available and the policyholder cannot attend on weekdays.",
        },
      },
    },
  },
  ...overrides,
});

export const collectRequest = (overrides: Partial<CollectRequest> = {}): CollectRequest => ({
  a2h_version: "1.0",
  type: "COLLECT",
  message_id: "0193b8a0-0000-7000-8000-000000000002",
  agent_id: AGENT_ID,
  principal_id: SUPERVISOR_ID,
  render: { body: "Which adjuster should take the Saturday visit?" },
  ttl_sec: 900,
  components: [
    {
      type: "SELECT",
      name: "adjuster",
      label: "Adjuster",
      required: true,
      options: [
        { value: "dana", label: "Dana Fernwood" },
        { value: "remy", label: "Remy Talbot" },
      ],
    },
    { type: "TEXTAREA", name: "note", label: "Note" },
  ],
  ...overrides,
});

export const informRequest = (overrides: Partial<InformRequest> = {}): InformRequest => ({
  a2h_version: "1.0",
  type: "INFORM",
  message_id: "0193b8a0-0000-7000-8000-000000000003",
  agent_id: AGENT_ID,
  principal_id: SUPERVISOR_ID,
  render: { body: "The roof inspection for claim CL-0042 is confirmed for Saturday at 10:00am." },
  params: { topic: "receipt" },
  ...overrides,
});

export const passkeyEvidence: PasskeyEvidence = {
  factor: "passkey.webauthn.v1",
  proof: {
    credentialId: "Y3JlZGVudGlhbC1pZA",
    clientDataJSON: "eyJ0eXBlIjoid2ViYXV0aG4uZ2V0In0",
    authenticatorData: "YXV0aGVudGljYXRvci1kYXRh",
    signature: "c2lnbmF0dXJl",
    userHandle: "dXNyX3N1cGVydmlzb3JfMDAwMQ",
  },
};

export const passkeyVerification: PasskeyVerificationContext = {
  challenge_nonce: "bm9uY2UtMDAwMQ",
  credential_public_key: "cHVibGljLWtleQ",
  relying_party_id: "approvals.example",
  expected_origin: "https://approvals.example",
};

export const supervisorAnswer = (
  interactionId: string,
  overrides: Partial<HumanAnswer> = {},
): HumanAnswer => ({
  interaction_id: interactionId,
  responds_to: weekendVisitRequest().message_id,
  principal_id: SUPERVISOR_ID,
  decision: "APPROVE",
  evidence: passkeyEvidence,
  extensions: { passkey_verification: passkeyVerification },
  ...overrides,
});
