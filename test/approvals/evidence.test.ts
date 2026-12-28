import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";

import {
  buildEvidenceRecord,
  canonicalJson,
  digestCanonicalJson,
  digestEvidenceRecord,
} from "../../src/approvals/evidence";
import { applyExpiry, applyResponse, createAuthorization } from "../../src/approvals/lifecycle";
import {
  REQUESTED_AT,
  passkeyEvidence,
  passkeyVerification,
  secondsAfter,
  supervisorAnswer,
  weekendVisitRequest,
} from "./fixtures";

const INTERACTION_ID = "0193b8a0-2222-7000-8000-000000000001";
const ANSWERED_AT = secondsAfter(REQUESTED_AT, 300);

const waiting = () => {
  const result = createAuthorization(weekendVisitRequest(), INTERACTION_ID, REQUESTED_AT);
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
};

const humanRecord = () => {
  const answered = applyResponse(waiting(), supervisorAnswer(INTERACTION_ID), ANSWERED_AT);
  if (!answered.ok) throw new Error(answered.error.message);
  const record = buildEvidenceRecord(answered.value);
  if (!record.ok) throw new Error(record.error.message);
  return record.value;
};

const defaultRecord = () => {
  const expired = applyExpiry(waiting(), secondsAfter(REQUESTED_AT, 4000));
  if (!expired.ok) throw new Error(expired.error.message);
  const record = buildEvidenceRecord(expired.value);
  if (!record.ok) throw new Error(record.error.message);
  return record.value;
};

/** Rebuilds a value with every object's keys in reverse insertion order. */
const reverseKeys = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(reverseKeys);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .reverse()
        .map(([key, entry]) => [key, reverseKeys(entry)]),
    );
  }
  return value;
};

describe("evidence record", () => {
  it("records who decided, what they saw, when, how they authenticated and the outcome", () => {
    const record = humanRecord();
    const request = weekendVisitRequest();
    expect(record.interaction_id).toBe(INTERACTION_ID);
    expect(record.timestamp).toBe(ANSWERED_AT.toISOString());
    expect(record.evidence).toEqual(passkeyEvidence);
    expect(record.extensions).toEqual({
      record_version: 1,
      responds_to: request.message_id,
      agent_id: request.agent_id,
      principal_id: request.principal_id,
      decided_by: request.principal_id,
      authentication_factor: "passkey.webauthn.v1",
      decision: "APPROVE",
      source: "human",
      passkey_verification: passkeyVerification,
      shown: {
        render: request.render,
        explanation_bundle: request.explanation_bundle,
        proposal: request.params.extensions.proposal,
        deadline_default: request.params.extensions.deadline_default,
        expires_at: secondsAfter(REQUESTED_AT, 3600).toISOString(),
      },
    });
  });

  it("keeps every WebAuthn assertion field", () => {
    expect(Object.keys(humanRecord().evidence!.proof).sort()).toEqual([
      "authenticatorData",
      "clientDataJSON",
      "credentialId",
      "signature",
      "userHandle",
    ]);
  });

  it("marks a default outcome as coming from the deadline, with no person and no evidence", () => {
    const record = defaultRecord();
    expect(record.evidence).toBeUndefined();
    expect("evidence" in record).toBe(false);
    expect(record.timestamp).toBe(secondsAfter(REQUESTED_AT, 3600).toISOString());
    expect(record.extensions).toMatchObject({
      decided_by: null,
      authentication_factor: null,
      decision: "DECLINE",
      source: "deadline_default",
      default_reason: weekendVisitRequest().params.extensions.deadline_default.reason,
    });
  });

  it("refuses an interaction that has no decision yet", () => {
    const result = buildEvidenceRecord(waiting());
    expect(result.ok).toBe(false);
  });
});

describe("canonical serialization", () => {
  it("sorts keys and drops whitespace", () => {
    expect(canonicalJson({ b: 1, a: [true, null, "x"], c: { z: 0, y: -1.5 } })).toBe(
      '{"a":[true,null,"x"],"b":1,"c":{"y":-1.5,"z":0}}',
    );
  });

  it("gives the same text for the same record built in a different key order", () => {
    const record = humanRecord();
    expect(canonicalJson(reverseKeys(record))).toBe(canonicalJson(record));
    expect(JSON.stringify(reverseKeys(record))).not.toBe(JSON.stringify(record));
  });

  it("orders keys by UTF-16 code units", () => {
    expect(canonicalJson({ b: 1, B: 2, "é": 3, a: 4 })).toBe('{"B":2,"a":4,"b":1,"é":3}');
  });

  it("keeps array order", () => {
    expect(canonicalJson([3, 1, 2])).toBe("[3,1,2]");
  });

  it.each([
    ["undefined", { field: undefined }],
    ["a non-finite number", { field: Number.POSITIVE_INFINITY }],
    ["a function", { field: () => 1 }],
    ["a date object", { field: new Date(0) }],
  ])("throws on %s", (_label, value) => {
    expect(() => canonicalJson(value)).toThrow(TypeError);
  });
});

describe("digest", () => {
  it("is the SHA-256 of the canonical text", async () => {
    const record = humanRecord();
    const expected = createHash("sha256").update(canonicalJson(record), "utf8").digest("hex");
    expect(await digestEvidenceRecord(record)).toBe(expected);
  });

  it("matches a known SHA-256 vector", async () => {
    expect(await digestCanonicalJson("abc")).toBe(
      createHash("sha256").update('"abc"', "utf8").digest("hex"),
    );
    expect(await digestCanonicalJson({})).toBe(
      "44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a",
    );
  });

  it("is stable across key order and across calls", async () => {
    const record = humanRecord();
    const first = await digestEvidenceRecord(record);
    expect(await digestEvidenceRecord(humanRecord())).toBe(first);
    expect(await digestCanonicalJson(reverseKeys(record))).toBe(first);
  });

  it("changes when any field changes", async () => {
    const record = humanRecord();
    const changed = {
      ...record,
      extensions: { ...record.extensions, decision: "DECLINE" as const },
    };
    expect(await digestEvidenceRecord(changed)).not.toBe(await digestEvidenceRecord(record));
  });
});
