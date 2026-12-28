// Rules in the passkey migrations that a stack run can't show by itself:
// the attestation is compared as fixed-length digests, so the comparison
// doesn't stop at the first differing character. The stack suite
// (test/stack/approvals.test.ts and the isolation suite) checks the
// private tables, the challenge cap, and the mismatch hint by behavior.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const fixes = readFileSync(join(root, "supabase/migrations/20261211200002_approval_signoff_fixes.sql"), "utf8");

/** The body of the last definition of a function in the migration. */
const lastBody = (name: string): string => {
  const parts = fixes.split(new RegExp(`create or replace function public\\.${name}\\(`));
  const body = parts.at(-1) ?? "";
  return body.slice(0, body.indexOf("end $$;"));
};

describe("the review's database rules", () => {
  it("compares the attestation as SHA-256 digests of both sides", () => {
    const body = lastBody("passkey_attestation_valid");
    expect(body).toMatch(/extensions\.digest\(convert_to\(expected, 'UTF8'\), 'sha256'\)\s*=\s*extensions\.digest\(convert_to\(lower\(coalesce\(p_attestation, ''\)\), 'UTF8'\), 'sha256'\)/);
    expect(body).not.toMatch(/'hex'\) = lower\(p_attestation\)/);
  });

  it("revokes SELECT on the private tables from the API roles", () => {
    expect(fixes).toContain(
      "revoke select on table public.passkey_verifier, public.passkey_challenges, public.approval_texts from anon, authenticated;",
    );
  });

  it("caps open challenges and clears the caller's spent ones when issuing", () => {
    const body = lastBody("passkey_challenge_issue");
    expect(body).toContain("open_limit constant integer := 5;");
    expect(body).toMatch(/delete from passkey_challenges where user_id = auth\.uid\(\) and \(expires_at <= now\(\) or used_at is not null\)/);
    expect(body).toContain("errcode = 'VL007'");
  });

  it("gives a key mismatch its own hint", () => {
    expect(lastBody("proposal_decide_signed")).toContain("hint = 'attestation_mismatch'");
    expect(lastBody("passkey_registration_finish")).toContain("hint = 'attestation_mismatch'");
  });

  it("never lets a removed passkey decide", () => {
    expect(lastBody("proposal_decide_signed")).toMatch(/and removed_at is null/);
    expect(lastBody("proposal_decide_core")).toMatch(/and removed_at is null/);
    expect(lastBody("passkey_decision_begin")).toMatch(/and removed_at is null/);
  });
});

describe("the signed decision after the blueprint fixes", () => {
  const latest = readFileSync(join(root, "supabase/migrations/20261214100001_reminder_visit_a2h_evidence_stuck_sends.sql"), "utf8");
  const parts = latest.split("create or replace function public.proposal_decide_signed(");
  const last = parts.at(-1) ?? "";
  const body = last.slice(0, last.indexOf("end $$;"));

  it("checks the challenge value before the attestation, so a tampered form is never a key mismatch", () => {
    const challengeCheck = body.indexOf("p_challenge is distinct from issued.challenge");
    const attestationCheck = body.indexOf("passkey_attestation_valid(");
    expect(challengeCheck).toBeGreaterThan(0);
    expect(challengeCheck).toBeLessThan(attestationCheck);
    expect(body.slice(challengeCheck, attestationCheck)).toContain("hint = 'assertion_invalid'");
  });

  it("covers the assertion with the attestation and stores it in the deciding update", () => {
    expect(body).toContain("'visitline.passkey.decide.v2'");
    expect(body).toContain("p_sign_count::text, coalesce(p_assertion, '')");
    expect(body).toContain("proposal_decide_core(issued.proposal_id, issued.decision, credential.id, auth.uid(), 'passkey', assertion)");
    expect(latest).toContain("drop function public.proposal_decide_signed(uuid, text, bigint, text);");
  });
});
