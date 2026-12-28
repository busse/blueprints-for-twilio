import { describe, expect, it } from "vitest";

import {
  APPROVAL_AGENT_ID,
  approvalRequestFor,
  approvalTextBody,
  approvalUrlFor,
  DEADLINE_DEFAULT_REASON,
  expiredStatusFor,
  signedResponseFor,
  a2hMessagesFor,
  type A2hRecord,
  type ProposalForA2h,
} from "../../src/approvals/a2h-proposal";
import { createInteraction, markSent, markWaitingInput, applyResponse } from "../../src/approvals/lifecycle";
import { isUuidV7, PASSKEY_FACTOR, uuidV7 } from "../../src/approvals/types";

const NOW = new Date("2026-12-14T15:00:00.000Z");

const PROPOSAL: ProposalForA2h = {
  id: "00000000-0000-4000-8000-000000000141",
  firm_id: "00000000-0000-4000-8000-000000000001",
  change: "move",
  requested_starts_at: "2026-12-19T15:00:00.000Z",
  rules: ["weekend"],
  evidence: { channel: "sms", request: "Can we do Saturday morning?", details: { nested: true } },
  recommendation: "approve",
  expires_at: "2026-12-14T16:00:00.000Z",
  default_outcome: "decline",
};

const FIRM = { id: PROPOSAL.firm_id, name: "Harbor Ridge Adjusting", timeZone: "America/New_York" };

const RECIPIENT = { userId: "00000000-0000-4000-8000-0000000000a1", phone: "+15555550142" };

const request = () =>
  approvalRequestFor({
    proposal: PROPOSAL,
    firm: FIRM,
    recipient: RECIPIENT,
    appOrigin: "https://visitline.example",
    messageId: "00000000-0000-7000-8000-000000000001",
    now: NOW,
  });

describe("the approval request as an A2H AUTHORIZE", () => {
  it("carries the intent, evidence, deadline, default, and required passkey", () => {
    const result = request();
    if (!result.ok) throw new Error(result.error.message);
    const value = result.value;
    expect(value.type).toBe("AUTHORIZE");
    expect(value.a2h_version).toBe("1.0");
    expect(value.interaction_id).toBe(PROPOSAL.id);
    expect(value.agent_id).toBe(APPROVAL_AGENT_ID);
    expect(value.principal_id).toBe(RECIPIENT.userId);
    expect(value.channel).toEqual({ type: "sms", address: "tel:+15555550142", expires_at: PROPOSAL.expires_at });
    expect(value.ttl_sec).toBe(3600);
    expect(value.assurance).toEqual({ level: "HIGH", required_factors: [PASSKEY_FACTOR] });
    expect(value.explanation_bundle?.why).toBe("The new time is on a weekend.");
    expect(value.params.extensions.deadline_default).toEqual({ decision: "DECLINE", reason: DEADLINE_DEFAULT_REASON });
    expect(value.params.extensions.proposal.supporting_evidence).toEqual([
      { label: "channel", value: "sms" },
      { label: "request", value: "Can we do Saturday morning?" },
    ]);
    expect(value.params.extensions.proposal.recommendation.decision).toBe("APPROVE");
  });

  it("keeps personal data and secrets out of the text and the link", () => {
    const result = request();
    if (!result.ok) throw new Error(result.error.message);
    const body = result.value.render.body;
    expect(body).toContain("https://visitline.example/console/approvals/00000000-0000-4000-8000-000000000141");
    expect(body).toContain("Harbor Ridge Adjusting");
    expect(body).toContain("December 14, 11:00am");
    expect(body).not.toContain("Saturday");
    expect(body).not.toContain("555");
    expect(body).not.toMatch(/token|ticket|\?/i);
  });

  it("sends nothing when the deadline is less than 30 seconds away, or past", () => {
    for (const expiresAt of ["2026-12-14T15:00:20.000Z", "2026-12-14T14:00:00.000Z"]) {
      const result = approvalRequestFor({
        proposal: { ...PROPOSAL, expires_at: expiresAt },
        firm: FIRM,
        recipient: RECIPIENT,
        appOrigin: "https://visitline.example",
        messageId: "m",
        now: NOW,
      });
      expect(result.ok).toBe(false);
    }
  });

  it("caps the TTL at the spec's maximum and keeps the real deadline in channel.expires_at", () => {
    const result = approvalRequestFor({
      proposal: { ...PROPOSAL, expires_at: "2026-12-16T15:00:00.000Z" },
      firm: FIRM,
      recipient: RECIPIENT,
      appOrigin: "https://visitline.example",
      messageId: "m",
      now: NOW,
    });
    if (!result.ok) throw new Error(result.error.message);
    expect(result.value.ttl_sec).toBe(86_400);
    expect(result.value.channel?.expires_at).toBe("2026-12-16T15:00:00.000Z");
  });

  it("refuses a proposal whose default would approve", () => {
    const result = approvalRequestFor({
      proposal: { ...PROPOSAL, default_outcome: "approve" },
      firm: FIRM,
      recipient: RECIPIENT,
      appOrigin: "https://visitline.example",
      messageId: "m",
      now: NOW,
    });
    expect(result.ok).toBe(false);
  });

  it("builds the link from the origin alone", () => {
    expect(approvalUrlFor("https://visitline.example/some/path?x=1", "abc")).toBe("https://visitline.example/console/approvals/abc");
    expect(approvalTextBody({ firmName: "F", expiresAt: PROPOSAL.expires_at, timeZone: "UTC", url: "u" })).toContain("December 14, 4:00pm");
  });
});

describe("the authenticated response and expiry", () => {
  const assertion = {
    credentialId: "cred",
    clientDataJSON: "cdj",
    authenticatorData: "ad",
    signature: "sig",
    userHandle: null,
  };

  it("is a RESPONSE with passkey evidence that the lifecycle accepts", () => {
    const result = request();
    if (!result.ok) throw new Error(result.error.message);
    const response = signedResponseFor({
      proposalId: PROPOSAL.id,
      requestMessageId: result.value.message_id,
      decision: "approve",
      decidedAt: "2026-12-14T15:10:00.000Z",
      assertion,
    });
    expect(response).toMatchObject({ type: "RESPONSE", status: "ANSWERED", decision: "APPROVE", evidence: { factor: PASSKEY_FACTOR } });

    const created = createInteraction(result.value, PROPOSAL.id, NOW);
    if (!created.ok) throw new Error(created.error.message);
    const sent = markSent(created.value, NOW);
    if (!sent.ok) throw new Error(sent.error.message);
    const waiting = markWaitingInput(sent.value, NOW);
    if (!waiting.ok) throw new Error(waiting.error.message);
    const answered = applyResponse(
      waiting.value,
      {
        interaction_id: PROPOSAL.id,
        responds_to: result.value.message_id,
        principal_id: RECIPIENT.userId,
        decision: "APPROVE",
        evidence: response.evidence!,
        extensions: {
          passkey_verification: {
            challenge_nonce: "n",
            credential_public_key: "k",
            relying_party_id: "visitline.example",
            expected_origin: "https://visitline.example",
          },
        },
      },
      new Date("2026-12-14T15:10:00.000Z"),
    );
    expect(answered.ok).toBe(true);
  });

  it("an expired proposal reports EXPIRED with the decline default and no decider", () => {
    const status = expiredStatusFor({ proposal: { ...PROPOSAL, decided_at: "2026-12-14T16:00:30.000Z" }, requestCreatedAt: NOW.toISOString() });
    expect(status.state).toBe("EXPIRED");
    expect(status.error?.code).toBe("ERR.EXPIRED");
    expect(status.extensions.outcome).toEqual({
      decision: "DECLINE",
      source: "deadline_default",
      decided_at: "2026-12-14T16:00:00.000Z",
      decided_by: null,
      reason: DEADLINE_DEFAULT_REASON,
    });
  });
});

describe("a decided proposal's A2H messages, from stored data", () => {
  const ASSERTION = { credentialId: "Y3JlZA", clientDataJSON: "e30", authenticatorData: "AA", signature: "AA", userHandle: null };
  const record = (overrides: Partial<A2hRecord> = {}): A2hRecord => ({
    ...PROPOSAL,
    firm_name: FIRM.name,
    time_zone: FIRM.timeZone,
    status: "declined",
    created_at: "2026-12-14T14:00:00.000Z",
    decided_at: "2026-12-14T14:30:00.000Z",
    decided_by: RECIPIENT.userId,
    decided_with: "passkey",
    a2h_request_message_id: "0193c3a0-0000-7000-8000-000000000001",
    decided_assertion: ASSERTION,
    credential: { credential_id: "Y3JlZA", public_key: { kty: "EC" }, algorithm: -7 },
    ...overrides,
  });

  it("answers the stored request with the stored assertion as evidence", () => {
    const messages = a2hMessagesFor(record(), "https://visitline.example");
    expect(messages.request).toMatchObject({
      type: "AUTHORIZE",
      interaction_id: PROPOSAL.id,
      message_id: "0193c3a0-0000-7000-8000-000000000001",
      principal_id: RECIPIENT.userId,
      created_at: "2026-12-14T14:00:00.000Z",
    });
    expect(messages.request).not.toHaveProperty("channel");
    expect(messages.response).toEqual({
      type: "RESPONSE",
      interaction_id: PROPOSAL.id,
      responds_to: "0193c3a0-0000-7000-8000-000000000001",
      status: "ANSWERED",
      decision: "DECLINE",
      decided_at: "2026-12-14T14:30:00.000Z",
      evidence: { factor: PASSKEY_FACTOR, proof: ASSERTION },
    });
    expect(messages.status).toBeNull();
  });

  it("has no RESPONSE for a decision with no passkey, and an EXPIRED status for one nobody decided", () => {
    expect(a2hMessagesFor(record({ decided_with: "recorded", decided_assertion: null }), "https://visitline.example").response).toBeNull();
    const expired = a2hMessagesFor(record({ status: "expired", decided_by: null, decided_with: null, decided_assertion: null }), "https://visitline.example");
    expect(expired.request).toBeNull();
    expect(expired.response).toBeNull();
    expect(expired.status).toMatchObject({ state: "EXPIRED", interaction_id: PROPOSAL.id });
  });
});

describe("UUIDv7 ids", () => {
  it("carry the time first, then version 7 and the variant", () => {
    const at = Date.parse("2026-12-14T15:00:00.000Z");
    const id = uuidV7(at);
    expect(isUuidV7(id)).toBe(true);
    expect(Number.parseInt(id.replace(/-/g, "").slice(0, 12), 16)).toBe(at);
    expect(isUuidV7("00000000-0000-4000-8000-000000000141")).toBe(false);
    expect(new Set(Array.from({ length: 50 }, () => uuidV7(at))).size).toBe(50);
  });
});
