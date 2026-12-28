// Passkey sign-off on the Worker's side. Every step runs on the signed-in
// person's own Supabase client, so row-level security and the audited
// functions in supabase/migrations/20261211300002_approvals.sql decide what
// is allowed. This module adds what the database can't do: it checks the
// WebAuthn signature (webauthn.ts) and, only when that passes, signs the
// attestation the database checks before it records anything.
//
//   beginDecision   passkey_decision_begin issues a single-use challenge
//                   bound to the proposal, the decision, the business, and
//                   the person, and the page hands the browser its options.
//   finishDecision  rebuilds the expected challenge from the nonce and the
//                   values in the URL and the session, verifies the
//                   assertion against the caller's own stored passkey, then
//                   calls proposal_decide_signed with the attestation.

import type { SupabaseClient } from "@supabase/supabase-js";

import {
  attestDecision,
  attestRegistration,
  COSE_ES256,
  COSE_RS256,
  deriveChallenge,
  userHandleOf,
  verifyAssertion,
  verifyRegistration,
  VERIFIER_KEY_MINIMUM,
  type AssertionResponse,
  type CoseAlgorithm,
  type PublicKeyJwk,
  type RegistrationResponse,
  type RelyingParty,
  type VerificationFailure,
} from "./webauthn";

/** How long the browser may take over one ceremony, in milliseconds. */
export const CEREMONY_TIMEOUT_MS = 120_000;

export type Decision = "approve" | "decline";

export type SignoffConfig =
  | { readonly ready: true; readonly relyingParty: RelyingParty; readonly verifierKey: string }
  | { readonly ready: false; readonly problem: "verifier_key_missing" | "app_origin_missing" };

/**
 * Reads the configuration. The relying party comes from APP_ORIGIN and never
 * from the request, so a Host header can't choose it. Without a key or an
 * origin, sign-off is off and the pages say so.
 */
export const signoffConfigOf = (environment: { PASSKEY_VERIFIER_KEY?: string; APP_ORIGIN?: string }): SignoffConfig => {
  const key = environment.PASSKEY_VERIFIER_KEY ?? "";
  if (key.length < VERIFIER_KEY_MINIMUM) return { ready: false, problem: "verifier_key_missing" };
  let url: URL;
  try {
    url = new URL(environment.APP_ORIGIN?.trim() ?? "");
  } catch {
    return { ready: false, problem: "app_origin_missing" };
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return { ready: false, problem: "app_origin_missing" };
  return { ready: true, relyingParty: { id: url.hostname, origin: url.origin }, verifierKey: key };
};

export type DatabaseError = { code?: string; message: string; hint?: string | null };

export type SignoffProblem =
  | { kind: "not_configured"; problem: "verifier_key_missing" | "app_origin_missing" }
  | { kind: "verification"; reason: VerificationFailure }
  | { kind: "unknown_passkey" }
  | { kind: "database"; error: DatabaseError };

export type SignoffResult<Value> = { ok: true; value: Value } | { ok: false; problem: SignoffProblem };

const stop = <Value>(problem: SignoffProblem): SignoffResult<Value> => ({ ok: false, problem });

/**
 * A key that differs between the Worker and the database fails every
 * sign-off after the passkey itself checked out. One log line, by reason
 * code and never with a secret, lets an operator find it.
 */
const noteOperatorProblem = (error: DatabaseError, step: "register" | "decide"): void => {
  const code = error.code === "55000" ? "verifier_key_missing_in_database" : error.hint === "attestation_mismatch" ? "verifier_key_mismatch" : null;
  if (code) console.error(JSON.stringify({ event: "passkey.signoff_problem", code, step }));
};

export type Caller = { userId: string; businessId: string };

type IssuedChallenge = { challenge_id: string; challenge: string; nonce: string; business_id: string; user_id: string; expires_at: string; credential_ids: string[] };

/** The database and this Worker derive the challenge separately. A mismatch means they drifted, so nothing proceeds. */
const matchesBinding = async (issued: IssuedChallenge, caller: Caller, purpose: "register" | "decide", proposalId: string | null, decision: Decision | null) =>
  issued.user_id === caller.userId &&
  issued.business_id === caller.businessId &&
  issued.challenge === (await deriveChallenge({ purpose, nonce: issued.nonce, userId: caller.userId, businessId: caller.businessId, proposalId, decision }));

const DRIFTED: SignoffProblem = { kind: "database", error: { message: "the challenge the database issued does not match its binding" } };

// ------------------------------------------------------------ decisions

/** What the sign-off page hands navigator.credentials.get, and what its form posts back. */
export type DecisionCeremony = { challengeId: string; nonce: string; challenge: string; rpId: string; credentialIds: string[]; timeoutMs: number; expiresAt: string };

export const beginDecision = async (
  database: SupabaseClient,
  config: SignoffConfig,
  caller: Caller,
  proposalId: string,
  decision: Decision,
): Promise<SignoffResult<DecisionCeremony>> => {
  if (!config.ready) return stop({ kind: "not_configured", problem: config.problem });
  const { data, error } = await database.rpc("passkey_decision_begin", { p_proposal: proposalId, p_decision: decision });
  if (error) return stop({ kind: "database", error });
  const issued = data as IssuedChallenge;
  if (!(await matchesBinding(issued, caller, "decide", proposalId, decision))) return stop(DRIFTED);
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
    },
  };
};

const BASE64URL_FIELD = /^[A-Za-z0-9_-]{1,2800}$/;
const UUID_FIELD = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type SignedDecisionForm = { challengeId: string; nonce: string; assertion: AssertionResponse };

/** The fields the passkey script posts after navigator.credentials.get, or null when any is malformed. */
export const readSignedDecisionForm = (form: FormData): SignedDecisionForm | null => {
  const field = (name: string): string => String(form.get(name) ?? "").trim();
  const userHandle = field("user_handle");
  const result = {
    challengeId: field("challenge_id"),
    nonce: field("nonce"),
    assertion: {
      credentialId: field("credential_id"),
      clientDataJSON: field("client_data"),
      authenticatorData: field("authenticator_data"),
      signature: field("signature"),
      userHandle: userHandle === "" ? null : userHandle,
    },
  };
  if (!UUID_FIELD.test(result.challengeId) || !BASE64URL_FIELD.test(result.nonce)) return null;
  const { credentialId, clientDataJSON, authenticatorData, signature } = result.assertion;
  if (![credentialId, clientDataJSON, authenticatorData, signature].every((value) => BASE64URL_FIELD.test(value))) return null;
  if (result.assertion.userHandle !== null && !BASE64URL_FIELD.test(result.assertion.userHandle)) return null;
  return result;
};

type StoredRow = { credential_id: string; public_key: PublicKeyJwk; algorithm: number; sign_count: number };

export const finishDecision = async (
  database: SupabaseClient,
  config: SignoffConfig,
  caller: Caller,
  proposalId: string,
  decision: Decision,
  form: SignedDecisionForm,
): Promise<SignoffResult<{ credentialId: string }>> => {
  if (!config.ready) return stop({ kind: "not_configured", problem: config.problem });
  // The proposal and the decision come from the URL, and the person and the
  // business from the session. An assertion signed for anything else fails
  // the challenge check below.
  const challenge = await deriveChallenge({ purpose: "decide", nonce: form.nonce, userId: caller.userId, businessId: caller.businessId, proposalId, decision });
  const { data, error } = await database
    .from("passkey_credentials")
    .select("credential_id, public_key, algorithm, sign_count")
    .eq("credential_id", form.assertion.credentialId)
    .eq("user_id", caller.userId)
    .eq("business_id", caller.businessId)
    .is("removed_at", null)
    .limit(1);
  if (error) return stop({ kind: "database", error });
  const stored = (data ?? [])[0] as StoredRow | undefined;
  if (!stored || (stored.algorithm !== COSE_ES256 && stored.algorithm !== COSE_RS256)) return stop({ kind: "unknown_passkey" });

  const verified = await verifyAssertion(
    form.assertion,
    { credentialId: stored.credential_id, publicKey: stored.public_key, algorithm: stored.algorithm as CoseAlgorithm, signCount: Number(stored.sign_count) },
    { challenge, relyingParty: config.relyingParty, userId: caller.userId, businessId: caller.businessId },
  );
  if (!verified.ok) return stop({ kind: "verification", reason: verified.reason });

  // The verified assertion becomes the A2H RESPONSE's evidence. The
  // attestation covers this exact text, so the database stores what was
  // checked here.
  const { credentialId, clientDataJSON, authenticatorData, signature, userHandle } = form.assertion;
  const assertionText = JSON.stringify({ credentialId, clientDataJSON, authenticatorData, signature, userHandle });
  const attestation = await attestDecision(config.verifierKey, {
    challengeId: form.challengeId,
    challenge,
    userId: caller.userId,
    businessId: caller.businessId,
    proposalId,
    decision,
    credentialId: stored.credential_id,
    signCount: verified.value.signCount,
    assertionText,
  });
  const decided = await database.rpc("proposal_decide_signed", {
    p_challenge_id: form.challengeId,
    p_challenge: challenge,
    p_credential_id: stored.credential_id,
    p_sign_count: verified.value.signCount,
    p_assertion: assertionText,
    p_attestation: attestation,
  });
  if (decided.error) {
    noteOperatorProblem(decided.error, "decide");
    return stop({ kind: "database", error: decided.error });
  }
  return { ok: true, value: { credentialId: stored.credential_id } };
};

// ------------------------------------------------------------ registration

export type RegistrationCeremony = {
  challengeId: string;
  nonce: string;
  challenge: string;
  rpId: string;
  userHandle: string;
  userName: string;
  userDisplayName: string;
  excludeCredentialIds: string[];
  timeoutMs: number;
};

export const beginRegistration = async (
  database: SupabaseClient,
  config: SignoffConfig,
  caller: Caller & { userName: string; displayName: string },
): Promise<SignoffResult<RegistrationCeremony>> => {
  if (!config.ready) return stop({ kind: "not_configured", problem: config.problem });
  const { data, error } = await database.rpc("passkey_registration_begin", { p_business: caller.businessId });
  if (error) return stop({ kind: "database", error });
  const issued = data as IssuedChallenge;
  if (!(await matchesBinding(issued, caller, "register", null, null))) return stop(DRIFTED);
  return {
    ok: true,
    value: {
      challengeId: issued.challenge_id,
      nonce: issued.nonce,
      challenge: issued.challenge,
      rpId: config.relyingParty.id,
      userHandle: userHandleOf(caller.userId, caller.businessId),
      userName: caller.userName,
      userDisplayName: caller.displayName,
      excludeCredentialIds: issued.credential_ids,
      timeoutMs: CEREMONY_TIMEOUT_MS,
    },
  };
};

export type RegistrationForm = { challengeId: string; nonce: string; label: string; response: RegistrationResponse };

export const readRegistrationForm = (form: FormData): RegistrationForm | null => {
  const field = (name: string): string => String(form.get(name) ?? "").trim();
  const response = { credentialId: field("credential_id"), clientDataJSON: field("client_data"), attestationObject: field("attestation_object") };
  const result = { challengeId: field("challenge_id"), nonce: field("nonce"), label: field("label").replace(/\s+/g, " ").slice(0, 60) || "Passkey", response };
  if (!UUID_FIELD.test(result.challengeId) || !BASE64URL_FIELD.test(result.nonce)) return null;
  return Object.values(response).every((value) => BASE64URL_FIELD.test(value)) ? result : null;
};

export const finishRegistration = async (
  database: SupabaseClient,
  config: SignoffConfig,
  caller: Caller,
  form: RegistrationForm,
): Promise<SignoffResult<{ credentialId: string }>> => {
  if (!config.ready) return stop({ kind: "not_configured", problem: config.problem });
  const challenge = await deriveChallenge({ purpose: "register", nonce: form.nonce, userId: caller.userId, businessId: caller.businessId, proposalId: null, decision: null });
  const verified = await verifyRegistration(form.response, { challenge, relyingParty: config.relyingParty });
  if (!verified.ok) return stop({ kind: "verification", reason: verified.reason });
  const credential = verified.value;
  // The exact text the attestation covers and the database stores.
  const publicKeyText = JSON.stringify(credential.publicKey);
  const attestation = await attestRegistration(config.verifierKey, {
    challengeId: form.challengeId,
    challenge,
    userId: caller.userId,
    businessId: caller.businessId,
    credentialId: credential.credentialId,
    algorithm: credential.algorithm,
    signCount: credential.signCount,
    publicKeyText,
  });
  const { error } = await database.rpc("passkey_registration_finish", {
    p_challenge_id: form.challengeId,
    p_credential_id: credential.credentialId,
    p_public_key: publicKeyText,
    p_algorithm: credential.algorithm,
    p_sign_count: credential.signCount,
    p_label: form.label,
    p_attestation: attestation,
  });
  if (error) {
    noteOperatorProblem(error, "register");
    return stop({ kind: "database", error });
  }
  return { ok: true, value: { credentialId: credential.credentialId } };
};
