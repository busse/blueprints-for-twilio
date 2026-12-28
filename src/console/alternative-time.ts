// Approving a different time: a supervisor or an admin answers a request
// to move an inspection by approving another open time in its place.
//
// The open times come from the same generator the assistant uses when a
// policyholder asks to move (candidateSlots in src/agent/slots.ts): the
// inspection's own adjuster and length, a firm-local business day inside
// business hours, before the inspection deadline, at least 2 hours ahead,
// and clear of the adjuster's other visits. The database then has the
// last word on each one through proposal_alternative_check, which applies
// the same fixed limits the decision does (policy, guidance, overlap, and
// the firm's visits per adjuster per day).
//
// Sign-off follows the passkey flow in src/approvals/signoff.ts step for
// step, with the time bound in:
//   beginAlternative   passkey_alternative_begin checks the time and
//                      issues a single-use challenge bound to the proposal,
//                      the person, the firm, and the exact start and end.
//   finishAlternative  rebuilds the challenge from the nonce and the time,
//                      verifies the assertion against the caller's own
//                      stored passkey, then signs an attestation over the
//                      same values and calls
//                      proposal_approve_alternative_signed, which checks it
//                      and takes the time from its own challenge row.
// The SQL half is supabase/migrations/20261216120001_approve_a_different_time.sql.

import type { SupabaseClient } from "@supabase/supabase-js";

import type { ConversationContext } from "../agent/ports";
import { candidateSlots } from "../agent/slots";
import {
  CEREMONY_TIMEOUT_MS,
  logOperatorProblem,
  readSignedDecisionForm,
  type Caller,
  type DatabaseError,
  type DecisionCeremony,
  type SignedDecisionForm,
  type SignoffConfig,
  type SignoffResult,
} from "../approvals/signoff";
import {
  assertionTextOf,
  COSE_ES256,
  COSE_RS256,
  toBase64Url,
  verifyAssertion,
  type CoseAlgorithm,
  type PublicKeyJwk,
} from "../approvals/webauthn";
import type { AppointmentRow, FirmPolicyRow, ProposalRow } from "./rows";

/** One time a supervisor may approve in place of the requested one. */
export type AlternativeTime = { startsAt: string; endsAt: string };

/** How many open times the page offers at most. */
export const ALTERNATIVE_TIMES_SHOWN = 6;

/** How many candidates are sent to the database to check. Its own cap is 24. */
const CANDIDATES_TO_CHECK = 12;

/** How far ahead the adjuster's visits are read, a day past the generator's 30-day horizon. */
const BUSY_HORIZON_MS = 31 * 86_400_000;

const ACTIVE_STATUSES = ["scheduled", "confirmed"];

type ReadResult = { data: unknown; error: { message: string } | null };

const rowsOf = async <Row>(what: string, query: PromiseLike<ReadResult>): Promise<Row[]> => {
  const { data, error } = await query;
  if (error) throw new Error(`read ${what}: ${error.message}`);
  return (data ?? []) as Row[];
};

/** The firm's policy as the slot generator reads it. */
const schedulingPolicyOf = (policy: FirmPolicyRow, timeZone: string) => ({
  timeZone,
  businessHoursStart: policy.business_hours_start,
  businessHoursEnd: policy.business_hours_end,
  weekendsAllowed: policy.weekends_allowed,
  adjusterChangeAllowed: policy.adjuster_change_allowed,
});

/**
 * The open times this proposal could be answered with, soonest first. Every
 * read runs on the reader's own session, so row-level security scopes it to
 * the firm, and the database checks each candidate before it's offered.
 * Empty for a cancellation, an inspection that is no longer active, or a
 * firm with no policy row.
 */
export const loadAlternativeTimes = async (
  database: SupabaseClient,
  input: { proposal: ProposalRow; appointment: AppointmentRow; policy: FirmPolicyRow | null; timeZone: string; now: Date },
): Promise<AlternativeTime[]> => {
  const { proposal, appointment, policy, timeZone, now } = input;
  if (proposal.change !== "move" || !policy || !ACTIVE_STATUSES.includes(appointment.status)) return [];

  const [claims, coverage, visits] = await Promise.all([
    rowsOf<{ policyholder_id: string }>("claims", database.from("claims").select("policyholder_id").eq("id", appointment.claim_id)),
    rowsOf<{ territory_id: string }>(
      "territory_adjusters",
      database.from("territory_adjusters").select("territory_id").eq("adjuster_id", appointment.adjuster_id),
    ),
    rowsOf<{ id: string; starts_at: string; ends_at: string }>(
      "appointments",
      database
        .from("appointments")
        .select("id, starts_at, ends_at")
        .eq("adjuster_id", appointment.adjuster_id)
        .in("status", ACTIVE_STATUSES)
        .gte("ends_at", now.toISOString())
        .lt("starts_at", new Date(now.getTime() + BUSY_HORIZON_MS).toISOString()),
    ),
  ]);
  const holderId = claims[0]?.policyholder_id;
  if (!holderId) return [];
  const [holders, territories] = await Promise.all([
    rowsOf<{ postal_code: string }>("policyholders", database.from("policyholders").select("postal_code").eq("id", holderId)),
    coverage.length === 0
      ? Promise.resolve([] as { postal_codes: string[] }[])
      : rowsOf<{ postal_codes: string[] }>(
          "territories",
          database.from("territories").select("postal_codes").in("id", [...new Set(coverage.map((row) => row.territory_id))]),
        ),
  ]);
  const postalCode = holders[0]?.postal_code;
  if (!postalCode) return [];

  // The generator reads only the firm's zone, the policyholder's postal
  // code, and the appointment. The other fields are placeholders.
  const context: ConversationContext = {
    firm: { id: appointment.firm_id, name: "", timeZone },
    policyholder: { id: holderId, postalCode, messagingConsent: false, preferredLanguage: null },
    claim: { id: appointment.claim_id, claimNumber: "" },
    appointment: {
      id: appointment.id,
      kind: appointment.kind,
      status: appointment.status,
      startsAt: new Date(appointment.starts_at).toISOString(),
      endsAt: new Date(appointment.ends_at).toISOString(),
      adjusterId: appointment.adjuster_id,
      adjusterName: "",
      inspectionDeadline: appointment.inspection_deadline ? new Date(appointment.inspection_deadline).toISOString() : null,
    },
  };
  const candidates = candidateSlots({
    context,
    policy: schedulingPolicyOf(policy, timeZone),
    adjusterPostalCodes: territories.flatMap((row) => row.postal_codes),
    busy: visits
      .filter((visit) => visit.id !== appointment.id)
      .map((visit) => ({ startsAt: visit.starts_at, endsAt: visit.ends_at })),
    request: { earliestDate: null, partOfDay: "any", limit: CANDIDATES_TO_CHECK },
    now,
    limit: CANDIDATES_TO_CHECK,
  });
  if (candidates.length === 0) return [];

  // The database has the last word. Offer only what it would approve.
  const { data, error } = await database.rpc("proposal_alternative_check", {
    p_proposal_id: proposal.id,
    p_starts_at: candidates.map((candidate) => candidate.startsAt),
  });
  if (error) throw new Error(`read proposal_alternative_check: ${error.message}`);
  return ((data ?? []) as { starts_at: string; ends_at: string; refusal: string | null }[])
    .filter((row) => row.refusal === null)
    .slice(0, ALTERNATIVE_TIMES_SHOWN)
    .map((row) => ({ startsAt: new Date(row.starts_at).toISOString(), endsAt: new Date(row.ends_at).toISOString() }));
};

// ------------------------------------------------------------ the form

const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** An instant exactly as Date.toISOString writes it, or null. */
export const readInstant = (value: unknown): string | null => {
  const text = typeof value === "string" ? value.trim() : "";
  if (!ISO_INSTANT.test(text)) return null;
  const parsed = new Date(text);
  return Number.isNaN(parsed.getTime()) || parsed.toISOString() !== text ? null : text;
};

/** The chosen start on the open-times form. */
export const readChosenStart = (form: FormData): string | null => readInstant(form.get("starts_at"));

/** What the passkey script posts back for a different time: the signed form plus the time it was issued for. */
export type SignedAlternativeForm = { signed: SignedDecisionForm; startsAt: string; endsAt: string };

export const readSignedAlternativeForm = (form: FormData): SignedAlternativeForm | null => {
  const signed = readSignedDecisionForm(form);
  const startsAt = readInstant(form.get("starts_at"));
  const endsAt = readInstant(form.get("ends_at"));
  return signed && startsAt && endsAt ? { signed, startsAt, endsAt } : null;
};

// ------------------------------------------------------------ challenge and attestation

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

const sha256 = async (bytes: Uint8Array): Promise<Uint8Array> =>
  new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as BufferSource));

const hmacHex = async (key: string, message: string): Promise<string> => {
  const imported = await crypto.subtle.importKey("raw", utf8(key) as BufferSource, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", imported, utf8(message) as BufferSource));
  return Array.from(mac, (byte) => byte.toString(16).padStart(2, "0")).join("");
};

export type AlternativeBinding = {
  readonly nonce: string;
  readonly userId: string;
  readonly firmId: string;
  readonly proposalId: string;
  readonly startsAt: string;
  readonly endsAt: string;
};

/**
 * The challenge a browser signs to approve a different time. The SQL twin
 * is passkey_alternative_challenge_for, and the two must agree. The times
 * are ISO instants in UTC with milliseconds, as iso_instant writes them.
 */
export const deriveAlternativeChallenge = async (binding: AlternativeBinding): Promise<string> =>
  toBase64Url(
    await sha256(
      utf8(
        [
          "visitline.passkey.decide_alternative.v1",
          binding.nonce,
          binding.userId,
          binding.firmId,
          binding.proposalId,
          "approve",
          binding.startsAt,
          binding.endsAt,
        ].join("|"),
      ),
    ),
  );

/** The attestation proposal_approve_alternative_signed checks. Field order matches the SQL. */
export const attestAlternative = (
  verifierKey: string,
  fields: {
    challengeId: string;
    challenge: string;
    userId: string;
    firmId: string;
    proposalId: string;
    startsAt: string;
    endsAt: string;
    credentialId: string;
    signCount: number;
    assertionText: string;
  },
): Promise<string> =>
  hmacHex(
    verifierKey,
    [
      "visitline.passkey.decide_alternative.v1",
      fields.challengeId,
      fields.challenge,
      fields.userId,
      fields.firmId,
      fields.proposalId,
      "approve",
      fields.startsAt,
      fields.endsAt,
      fields.credentialId,
      String(fields.signCount),
      fields.assertionText,
    ].join("|"),
  );

// ------------------------------------------------------------ sign-off

const stop = <Value>(problem: Extract<SignoffResult<Value>, { ok: false }>["problem"]): SignoffResult<Value> => ({
  ok: false,
  problem,
});

/** A configuration problem the database reports, logged for the operator as the decision path logs it. */
const noteDatabaseProblem = (error: DatabaseError): void => {
  if (error.code === "55000") logOperatorProblem("verifier_key_missing_in_database", "decide");
  else if (error.hint === "attestation_mismatch") logOperatorProblem("verifier_key_mismatch", "decide");
};

export type AlternativeCeremony = DecisionCeremony & { startsAt: string; endsAt: string };

type IssuedAlternative = {
  challenge_id: string;
  challenge: string;
  nonce: string;
  firm_id: string;
  user_id: string;
  proposal_id: string;
  starts_at: string;
  ends_at: string;
  expires_at: string;
  credential_ids: string[];
};

export const beginAlternative = async (
  database: SupabaseClient,
  config: SignoffConfig,
  caller: Caller,
  proposalId: string,
  startsAt: string,
): Promise<SignoffResult<AlternativeCeremony>> => {
  if (!config.ready) return stop({ kind: "not_configured", problem: config.problem });
  const { data, error } = await database.rpc("passkey_alternative_begin", { p_proposal_id: proposalId, p_starts_at: startsAt });
  if (error) return stop({ kind: "database", error });
  const issued = data as IssuedAlternative;
  // The database's challenge must match the TypeScript twin over the same
  // binding, and the time it bound must be the one chosen.
  const expected = await deriveAlternativeChallenge({
    nonce: issued.nonce,
    userId: caller.userId,
    firmId: caller.firmId,
    proposalId,
    startsAt: issued.starts_at,
    endsAt: issued.ends_at,
  });
  if (
    issued.user_id !== caller.userId ||
    issued.firm_id !== caller.firmId ||
    issued.proposal_id !== proposalId ||
    issued.starts_at !== startsAt ||
    issued.challenge !== expected
  ) {
    return stop({ kind: "database", error: { message: "the challenge the database issued does not match its binding" } });
  }
  return {
    ok: true,
    value: {
      challengeId: issued.challenge_id,
      nonce: issued.nonce,
      challenge: issued.challenge,
      rpId: config.relyingParty.id,
      credentialIds: issued.credential_ids,
      timeoutMs: CEREMONY_TIMEOUT_MS,
      expiresAt: issued.expires_at,
      startsAt: issued.starts_at,
      endsAt: issued.ends_at,
    },
  };
};

type StoredRow = { credential_id: string; public_key: PublicKeyJwk; algorithm: number; sign_count: number };

export const finishAlternative = async (
  database: SupabaseClient,
  config: SignoffConfig,
  caller: Caller,
  proposalId: string,
  form: SignedAlternativeForm,
): Promise<SignoffResult<{ credentialId: string; signCount: number }>> => {
  if (!config.ready) return stop({ kind: "not_configured", problem: config.problem });
  const { signed, startsAt, endsAt } = form;
  // The challenge is rebuilt from the posted time. A time changed on the
  // way gives a different challenge, so the passkey's signature fails here,
  // and the database compares the challenge with its own row as well.
  const challenge = await deriveAlternativeChallenge({
    nonce: signed.nonce,
    userId: caller.userId,
    firmId: caller.firmId,
    proposalId,
    startsAt,
    endsAt,
  });

  const { data, error } = await database
    .from("passkey_credentials")
    .select("credential_id, public_key, algorithm, sign_count")
    .eq("credential_id", signed.assertion.credentialId)
    .eq("user_id", caller.userId)
    .is("removed_at", null)
    .limit(1);
  if (error) return stop({ kind: "database", error });
  const stored = (data ?? [])[0] as StoredRow | undefined;
  if (!stored || (stored.algorithm !== COSE_ES256 && stored.algorithm !== COSE_RS256)) return stop({ kind: "unknown_passkey" });

  const verified = await verifyAssertion(
    signed.assertion,
    {
      credentialId: stored.credential_id,
      publicKey: stored.public_key,
      algorithm: stored.algorithm as CoseAlgorithm,
      signCount: Number(stored.sign_count),
    },
    { challenge, relyingParty: config.relyingParty, userId: caller.userId },
  );
  if (!verified.ok) return stop({ kind: "verification", reason: verified.reason });

  const assertionText = assertionTextOf(signed.assertion);
  const attestation = await attestAlternative(config.verifierKey, {
    challengeId: signed.challengeId,
    challenge,
    userId: caller.userId,
    firmId: caller.firmId,
    proposalId,
    startsAt,
    endsAt,
    credentialId: stored.credential_id,
    signCount: verified.value.signCount,
    assertionText,
  });
  const decided = await database.rpc("proposal_approve_alternative_signed", {
    p_challenge_id: signed.challengeId,
    p_challenge: challenge,
    p_credential_id: stored.credential_id,
    p_sign_count: verified.value.signCount,
    p_assertion: assertionText,
    p_attestation: attestation,
  });
  if (decided.error) {
    noteDatabaseProblem(decided.error);
    return stop({ kind: "database", error: decided.error });
  }
  return { ok: true, value: { credentialId: stored.credential_id, signCount: verified.value.signCount } };
};

/**
 * Approves a different time on the session alone. The database refuses it
 * with the hint passkey_required unless the service operator turned session
 * sign-off on for the firm.
 */
export const approveAlternativeOnSession = async (
  database: SupabaseClient,
  proposalId: string,
  startsAt: string,
): Promise<SignoffResult<null>> => {
  const { error } = await database.rpc("proposal_approve_alternative", { p_proposal_id: proposalId, p_starts_at: startsAt });
  return error ? stop({ kind: "database", error }) : { ok: true, value: null };
};
