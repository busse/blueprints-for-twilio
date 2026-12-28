// The evidence record kept for each AUTHORIZE decision, its canonical
// serialization, and its SHA-256 digest.
//
// The top-level fields `interaction_id`, `timestamp` and `evidence` come
// from the spec's audit bundle (a2h_framework.md section 1.11.8). The
// bundle's `request_jws` and `response_jws` are left out because nothing
// signs yet. Everything else is this project's extension and sits under
// `extensions`.
//
// This module does not verify passkey assertions and does not sign. It
// keeps every field a later verifier needs.

import type { Interaction } from "./lifecycle";
import type {
  AuthorizeRequest,
  DeadlineDefault,
  Decision,
  Evidence,
  OutcomeSource,
  PasskeyVerificationContext,
  Proposal,
  RenderContent,
  Result,
} from "./types";

export const EVIDENCE_RECORD_VERSION = 1;

/** Extension. What the approval page showed the human, taken from the request. */
export type ShownContent = {
  readonly render: RenderContent;
  readonly explanation_bundle?: { readonly why?: string };
  readonly proposal: Proposal;
  readonly deadline_default: DeadlineDefault;
  /** ISO 8601. The deadline the page showed. */
  readonly expires_at: string;
};

/** Extension. Everything in the evidence record that the spec's audit bundle lacks. */
export type EvidenceRecordExtensions = {
  readonly record_version: typeof EVIDENCE_RECORD_VERSION;
  /** The request's `message_id`. */
  readonly responds_to: string;
  readonly agent_id: string;
  /** The principal the request was addressed to. */
  readonly principal_id: string;
  /** The principal who answered. Null when the deadline default applied. */
  readonly decided_by: string | null;
  /** The factor used to authenticate. Null when the deadline default applied. */
  readonly authentication_factor: string | null;
  readonly decision: Decision;
  readonly source: OutcomeSource;
  /** The default's reason. Present only when the default applied. */
  readonly default_reason?: string;
  /** Present only when a person answered with a passkey. */
  readonly passkey_verification?: PasskeyVerificationContext;
  readonly shown: ShownContent;
};

export type DecisionEvidenceRecord = {
  readonly interaction_id: string;
  /** ISO 8601. When the decision took effect. For a default, the deadline. */
  readonly timestamp: string;
  /** The human's authentication proof. Absent when the deadline default applied. */
  readonly evidence?: Evidence;
  readonly extensions: EvidenceRecordExtensions;
};

/**
 * Builds the evidence record for an AUTHORIZE interaction that has an
 * effective decision, whether a person answered or the deadline passed.
 */
export const buildEvidenceRecord = (
  interaction: Interaction<AuthorizeRequest>,
): Result<DecisionEvidenceRecord> => {
  const outcome = interaction.extensions.outcome;
  const expiresAt = interaction.extensions.expires_at;
  if (outcome === null || expiresAt === null) {
    return {
      ok: false,
      error: { code: "ERR.CONFLICT", message: `Interaction is ${interaction.state} with no decision` },
    };
  }
  const { request } = interaction;
  const evidence = interaction.response?.evidence;

  const shown: ShownContent = {
    render: request.render,
    ...(request.explanation_bundle !== undefined
      ? { explanation_bundle: request.explanation_bundle }
      : {}),
    proposal: request.params.extensions.proposal,
    deadline_default: request.params.extensions.deadline_default,
    expires_at: expiresAt,
  };

  const extensions: EvidenceRecordExtensions = {
    record_version: EVIDENCE_RECORD_VERSION,
    responds_to: request.message_id,
    agent_id: request.agent_id,
    principal_id: request.principal_id,
    decided_by: outcome.decided_by,
    authentication_factor: evidence?.factor ?? null,
    decision: outcome.decision,
    source: outcome.source,
    ...(outcome.reason !== undefined ? { default_reason: outcome.reason } : {}),
    ...(outcome.passkey_verification !== undefined
      ? { passkey_verification: outcome.passkey_verification }
      : {}),
    shown,
  };

  return {
    ok: true,
    value: {
      interaction_id: interaction.interaction_id,
      timestamp: outcome.decided_at,
      ...(evidence !== undefined ? { evidence } : {}),
      extensions,
    },
  };
};

/**
 * Serializes a JSON value with object keys sorted by UTF-16 code units and
 * no whitespace, following the JSON Canonicalization Scheme (RFC 8785) that
 * A2H names for signing. Strings and numbers use the JSON.stringify forms
 * that RFC 8785 adopts. Throws on values JSON cannot hold (undefined,
 * functions, symbols, bigints, and non-finite numbers) so nothing is
 * dropped without notice.
 */
export const canonicalJson = (value: unknown): string => {
  if (value === null) return "null";
  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false";
    case "string":
      return JSON.stringify(value);
    case "number":
      if (!Number.isFinite(value)) throw new TypeError("Cannot canonicalize a non-finite number");
      return JSON.stringify(value);
    case "object": {
      if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
      const prototype: unknown = Object.getPrototypeOf(value);
      if (prototype !== Object.prototype && prototype !== null) {
        throw new TypeError("Cannot canonicalize an object that is not a plain object");
      }
      const entries = Object.entries(value as Record<string, unknown>);
      const undefinedKey = entries.find(([, entryValue]) => entryValue === undefined)?.[0];
      if (undefinedKey !== undefined) {
        throw new TypeError(`Cannot canonicalize undefined at key "${undefinedKey}"`);
      }
      const members = entries
        .map(([key]) => key)
        .sort()
        .map((key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`);
      return `{${members.join(",")}}`;
    }
    default:
      throw new TypeError(`Cannot canonicalize a value of type ${typeof value}`);
  }
};

const toHex = (bytes: ArrayBuffer): string =>
  Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");

/** SHA-256 of the canonical JSON as UTF-8, in lowercase hex, using the Web Crypto API. */
export const digestCanonicalJson = async (value: unknown): Promise<string> => {
  const bytes = new TextEncoder().encode(canonicalJson(value));
  return toHex(await crypto.subtle.digest("SHA-256", bytes));
};

/** SHA-256 of an evidence record's canonical form, in lowercase hex. */
export const digestEvidenceRecord = (record: DecisionEvidenceRecord): Promise<string> =>
  digestCanonicalJson(record);
