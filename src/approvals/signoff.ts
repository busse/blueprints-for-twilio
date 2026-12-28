// Passkey sign-off on the Worker's side. Each step runs on the signed-in
// person's own Supabase client, so row-level security and the audited
// functions in 20261211200001_approval_signoff.sql decide what's allowed.
// This module adds what the database can't do: it checks the WebAuthn
// signature (webauthn.ts) and, only when that passes, signs an
// attestation the database checks before it records anything.
//
// The flow for a decision:
//   beginDecision   passkey_decision_begin issues a single-use challenge
//                   bound to the proposal, the decision, the firm, and the
//                   user, and the page hands the browser its options.
//   finishDecision  rebuilds the expected challenge from the nonce and the
//                   values from the URL and the session, verifies the
//                   assertion against the caller's own stored passkey,
//                   then calls proposal_decide_signed with the challenge,
//                   the assertion, and an attestation over both
//                   (20261214100001_reminder_visit_a2h_evidence_stuck_sends.sql).

import type { SupabaseClient } from "@supabase/supabase-js";

import {
  assertionTextOf,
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

/** The relying party name a passkey prompt shows. */
export const RELYING_PARTY_NAME = "Visitline";

export type SignoffEnvironment = {
  /** The shared HMAC key. Without it, passkey sign-off is off and the page says so. */
  PASSKEY_VERIFIER_KEY?: string;
  /**
   * The app's public origin, such as https://visitline.example. Required:
   * the relying party is never taken from the request, so passkey sign-off
   * is off without it.
   */
  APP_ORIGIN?: string;
};

/** Why passkey sign-off is off on this server. */
export type SignoffConfigProblem = "verifier_key_missing" | "app_origin_missing";

export type SignoffConfig =
  | { readonly ready: true; readonly relyingParty: RelyingParty; readonly verifierKey: string }
  | { readonly ready: false; readonly problem: SignoffConfigProblem };

/** Reads the configuration. Nothing here looks at the request, so a Host header can't choose the relying party. */
export const signoffConfigOf = (environment: SignoffEnvironment | undefined): SignoffConfig => {
  const key = environment?.PASSKEY_VERIFIER_KEY ?? "";
  if (key.length < VERIFIER_KEY_MINIMUM) return { ready: false, problem: "verifier_key_missing" };
  const configured = environment?.APP_ORIGIN?.trim() ?? "";
  let url: URL;
  try {
    url = new URL(configured);
  } catch {
    return { ready: false, problem: "app_origin_missing" };
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return { ready: false, problem: "app_origin_missing" };
  return { ready: true, relyingParty: { id: url.hostname, origin: url.origin }, verifierKey: key };
};

/** Logs a sign-off problem an operator must fix, by reason code, never with a secret. */
export const logOperatorProblem = (code: string, step: "register" | "decide"): void => {
  console.error(JSON.stringify({ event: "passkey.signoff_problem", code, step }));
};

const OPERATOR_CODES: Readonly<Record<string, string>> = {
  attestation_mismatch: "verifier_key_mismatch",
};

/** Turns a database refusal into the operator's log line when it points at configuration. */
const noteDatabaseProblem = (error: DatabaseError, step: "register" | "decide"): void => {
  if (error.code === "55000") logOperatorProblem("verifier_key_missing_in_database", step);
  else if (error.hint && OPERATOR_CODES[error.hint]) logOperatorProblem(OPERATOR_CODES[error.hint]!, step);
};

/** Which decision path the firm uses. "session" exists only when the service operator turned it on. */
export type SignoffMode = "passkey" | "session";

export const loadSignoffMode = async (database: SupabaseClient): Promise<SignoffMode> => {
  const { data, error } = await database.from("approval_settings").select("session_signoff_allowed").limit(1);
  if (error) throw new Error(`approval_settings could not be read: ${error.message}`);
  const row = (data ?? [])[0] as { session_signoff_allowed: boolean } | undefined;
  return row?.session_signoff_allowed === true ? "session" : "passkey";
};

export type OwnPasskey = {
  id: string;
  user_id: string;
  credential_id: string;
  label: string;
  created_at: string;
  last_used_at: string | null;
};

const PASSKEY_COLUMNS = "id, user_id, credential_id, label, created_at, last_used_at";

/**
 * Passkeys that haven't been removed, as row-level security returns them:
 * the reader's own, plus everyone's in the firm for an admin.
 */
const loadActivePasskeys = async (database: SupabaseClient): Promise<OwnPasskey[]> => {
  const { data, error } = await database
    .from("passkey_credentials")
    .select(PASSKEY_COLUMNS)
    .is("removed_at", null)
    .order("created_at", { ascending: true });
  if (error) throw new Error(`passkey_credentials could not be read: ${error.message}`);
  return (data ?? []) as OwnPasskey[];
};

/** The caller's own passkeys that haven't been removed. */
export const loadOwnPasskeys = async (database: SupabaseClient, userId: string): Promise<OwnPasskey[]> =>
  (await loadActivePasskeys(database)).filter((passkey) => passkey.user_id === userId);

/** Other people's passkeys in the firm. Row-level security returns them to admins only. */
export const loadColleaguePasskeys = async (database: SupabaseClient, userId: string): Promise<OwnPasskey[]> =>
  (await loadActivePasskeys(database)).filter((passkey) => passkey.user_id !== userId);

/** Removes a passkey through the audited function. The database decides who may. */
export const removePasskey = async (database: SupabaseClient, passkeyId: string): Promise<SignoffResult<null>> => {
  const { error } = await database.rpc("passkey_credential_remove", { p_credential: passkeyId });
  return error ? stop({ kind: "database", error }) : { ok: true, value: null };
};

export type TextSetting = { phone: string | null; texts_enabled: boolean };

export const loadOwnTextSetting = async (database: SupabaseClient): Promise<TextSetting | null> => {
  const { data, error } = await database.from("approval_text_settings").select("phone, texts_enabled").limit(1);
  if (error) throw new Error(`approval_text_settings could not be read: ${error.message}`);
  return ((data ?? [])[0] as TextSetting | undefined) ?? null;
};

// ------------------------------------------------------------ outcomes

export type DatabaseError = { code?: string; message: string; hint?: string | null };

/** Why a step stopped. The console turns each one into a message. */
export type SignoffProblem =
  | { kind: "not_configured"; problem: SignoffConfigProblem }
  | { kind: "malformed" }
  | { kind: "verification"; reason: VerificationFailure }
  | { kind: "unknown_passkey" }
  | { kind: "database"; error: DatabaseError };

export type SignoffResult<Value> = { ok: true; value: Value } | { ok: false; problem: SignoffProblem };

const stop = <Value>(problem: SignoffProblem): SignoffResult<Value> => ({ ok: false, problem });

/** The options a page hands navigator.credentials.get, plus what the form posts back. */
export type DecisionCeremony = {
  challengeId: string;
  nonce: string;
  challenge: string;
  rpId: string;
  credentialIds: string[];
  timeoutMs: number;
  expiresAt: string;
};

export type Caller = { userId: string; firmId: string };

type IssuedChallenge = {
  challenge_id: string;
  challenge: string;
  nonce: string;
  firm_id: string;
  user_id: string;
  expires_at: string;
  credential_ids: string[];
};

/**
 * Checks the challenge the database issued against the TypeScript twin.
 * A mismatch means the two derivations drifted, so nothing proceeds.
 */
const checkIssued = async (
  issued: IssuedChallenge,
  binding: { purpose: "register" | "decide"; caller: Caller; proposalId: string | null; decision: "approve" | "decline" | null },
): Promise<boolean> =>
  issued.user_id === binding.caller.userId &&
  issued.firm_id === binding.caller.firmId &&
  issued.challenge ===
    (await deriveChallenge({
      purpose: binding.purpose,
      nonce: issued.nonce,
      userId: binding.caller.userId,
      firmId: binding.caller.firmId,
      proposalId: binding.proposalId,
      decision: binding.decision,
    }));

// ------------------------------------------------------------ decisions

export const beginDecision = async (
  database: SupabaseClient,
  config: SignoffConfig,
  caller: Caller,
  proposalId: string,
  decision: "approve" | "decline",
): Promise<SignoffResult<DecisionCeremony>> => {
  if (!config.ready) return stop({ kind: "not_configured", problem: config.problem });
  const { data, error } = await database.rpc("passkey_decision_begin", { p_proposal_id: proposalId, p_decision: decision });
  if (error) return stop({ kind: "database", error });
  const issued = data as IssuedChallenge;
  if (!(await checkIssued(issued, { purpose: "decide", caller, proposalId, decision }))) {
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
    },
  };
};

const BASE64URL_FIELD = /^[A-Za-z0-9_-]{1,2800}$/;
const UUID_FIELD = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The form fields the passkey script posts after navigator.credentials.get. */
export type SignedDecisionForm = {
  challengeId: string;
  nonce: string;
  assertion: AssertionResponse;
};

export const readSignedDecisionForm = (form: FormData): SignedDecisionForm | null => {
  const field = (name: string): string => String(form.get(name) ?? "").trim();
  const challengeId = field("challenge_id");
  const nonce = field("nonce");
  const userHandle = field("user_handle");
  const assertion = {
    credentialId: field("credential_id"),
    clientDataJSON: field("client_data"),
    authenticatorData: field("authenticator_data"),
    signature: field("signature"),
    userHandle: userHandle === "" ? null : userHandle,
  };
  if (!UUID_FIELD.test(challengeId) || !BASE64URL_FIELD.test(nonce)) return null;
  for (const value of [assertion.credentialId, assertion.clientDataJSON, assertion.authenticatorData, assertion.signature]) {
    if (!BASE64URL_FIELD.test(value)) return null;
  }
  if (assertion.userHandle !== null && !BASE64URL_FIELD.test(assertion.userHandle)) return null;
  return { challengeId, nonce, assertion };
};

/** Whether a posted decision carries a passkey assertion at all. */
export const carriesAssertion = (form: FormData): boolean => form.has("challenge_id") || form.has("signature");

type StoredRow = { credential_id: string; public_key: PublicKeyJwk; algorithm: number; sign_count: number };

export const finishDecision = async (
  database: SupabaseClient,
  config: SignoffConfig,
  caller: Caller,
  proposalId: string,
  decision: "approve" | "decline",
  form: SignedDecisionForm,
): Promise<SignoffResult<{ credentialId: string; signCount: number }>> => {
  if (!config.ready) return stop({ kind: "not_configured", problem: config.problem });
  const challenge = await deriveChallenge({
    purpose: "decide",
    nonce: form.nonce,
    userId: caller.userId,
    firmId: caller.firmId,
    proposalId,
    decision,
  });

  const { data, error } = await database
    .from("passkey_credentials")
    .select("credential_id, public_key, algorithm, sign_count")
    .eq("credential_id", form.assertion.credentialId)
    .eq("user_id", caller.userId)
    .is("removed_at", null)
    .limit(1);
  if (error) return stop({ kind: "database", error });
  const stored = (data ?? [])[0] as StoredRow | undefined;
  if (!stored || (stored.algorithm !== COSE_ES256 && stored.algorithm !== COSE_RS256)) return stop({ kind: "unknown_passkey" });

  const verified = await verifyAssertion(
    form.assertion,
    {
      credentialId: stored.credential_id,
      publicKey: stored.public_key,
      algorithm: stored.algorithm as CoseAlgorithm,
      signCount: Number(stored.sign_count),
    },
    { challenge, relyingParty: config.relyingParty, userId: caller.userId },
  );
  if (!verified.ok) return stop({ kind: "verification", reason: verified.reason });

  // The verified assertion becomes the A2H RESPONSE's evidence. The
  // attestation covers this exact text, so the database stores what was
  // checked here. The challenge goes too: the database compares it with the
  // challenge row's own before the attestation, so a form that mixed one
  // sign-off's challenge id with another's nonce is refused as
  // assertion_invalid and never logged as a key mismatch.
  const assertionText = assertionTextOf(form.assertion);
  const attestation = await attestDecision(config.verifierKey, {
    challengeId: form.challengeId,
    challenge,
    userId: caller.userId,
    firmId: caller.firmId,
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
    noteDatabaseProblem(decided.error, "decide");
    return stop({ kind: "database", error: decided.error });
  }
  return { ok: true, value: { credentialId: stored.credential_id, signCount: verified.value.signCount } };
};

// ------------------------------------------------------------ registration

export type RegistrationCeremony = {
  challengeId: string;
  nonce: string;
  challenge: string;
  rpId: string;
  rpName: string;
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
  const { data, error } = await database.rpc("passkey_registration_begin", { p_firm_id: caller.firmId });
  if (error) return stop({ kind: "database", error });
  const issued = data as IssuedChallenge;
  if (!(await checkIssued(issued, { purpose: "register", caller, proposalId: null, decision: null }))) {
    return stop({ kind: "database", error: { message: "the challenge the database issued does not match its binding" } });
  }
  return {
    ok: true,
    value: {
      challengeId: issued.challenge_id,
      nonce: issued.nonce,
      challenge: issued.challenge,
      rpId: config.relyingParty.id,
      rpName: RELYING_PARTY_NAME,
      userHandle: userHandleOf(caller.userId),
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
  const challengeId = field("challenge_id");
  const nonce = field("nonce");
  const label = field("label").replace(/\s+/g, " ").slice(0, 60);
  const response = {
    credentialId: field("credential_id"),
    clientDataJSON: field("client_data"),
    attestationObject: field("attestation_object"),
  };
  if (!UUID_FIELD.test(challengeId) || !BASE64URL_FIELD.test(nonce)) return null;
  for (const value of Object.values(response)) if (!BASE64URL_FIELD.test(value)) return null;
  return { challengeId, nonce, label: label || "Passkey", response };
};

export const finishRegistration = async (
  database: SupabaseClient,
  config: SignoffConfig,
  caller: Caller,
  form: RegistrationForm,
): Promise<SignoffResult<{ credentialId: string }>> => {
  if (!config.ready) return stop({ kind: "not_configured", problem: config.problem });
  const challenge = await deriveChallenge({
    purpose: "register",
    nonce: form.nonce,
    userId: caller.userId,
    firmId: caller.firmId,
    proposalId: null,
    decision: null,
  });
  const verified = await verifyRegistration(form.response, { challenge, relyingParty: config.relyingParty });
  if (!verified.ok) return stop({ kind: "verification", reason: verified.reason });
  const credential = verified.value;
  // The exact text the attestation covers and the database stores.
  const publicKeyText = JSON.stringify(credential.publicKey);
  const attestation = await attestRegistration(config.verifierKey, {
    challengeId: form.challengeId,
    challenge,
    userId: caller.userId,
    firmId: caller.firmId,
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
    noteDatabaseProblem(error, "register");
    return stop({ kind: "database", error });
  }
  return { ok: true, value: { credentialId: credential.credentialId } };
};

// ------------------------------------------------------------ text setting

export const saveTextSetting = async (
  database: SupabaseClient,
  profile: { firm: { id: string } },
  setting: { phone: string; enabled: boolean },
): Promise<SignoffResult<null>> => {
  const { error } = await database.rpc("approval_text_setting_save", {
    p_firm_id: profile.firm.id,
    p_phone: setting.phone,
    p_enabled: setting.enabled,
  });
  return error ? stop({ kind: "database", error }) : { ok: true, value: null };
};
