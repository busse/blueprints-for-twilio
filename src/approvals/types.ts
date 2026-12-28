// Message types for approvals, modeled on the A2H (agent-to-human) protocol
// v1.0 (https://github.com/twilio-labs/Agent2Human). Field names and enum
// values follow the spec files a2h_framework.md and a2h-protocol.yaml.
//
// Wire field names keep the spec's snake_case spelling so a message can be
// handed to another A2H gateway unchanged. Anything this project adds lives
// in an object named `extensions`. On requests that object sits inside
// `params`, which the spec defines as open (additionalProperties: true).
// Every type and field that is an extension says so in its doc comment.

/** The protocol version these types follow. */
export const A2H_VERSION = "1.0";

/** Every message type the spec defines. This module sends three of them. */
export const INTENT_TYPES = [
  "INFORM",
  "COLLECT",
  "AUTHORIZE",
  "ESCALATE",
  "RESULT",
  "RESPONSE",
  "ERROR",
] as const;

export type IntentType = (typeof INTENT_TYPES)[number];

export const INTERACTION_STATES = [
  "PENDING",
  "SENT",
  "WAITING_INPUT",
  "ANSWERED",
  "EXPIRED",
  "CANCELLED",
  "FAILED",
] as const;

export type InteractionState = (typeof INTERACTION_STATES)[number];

export const DECISIONS = ["APPROVE", "DECLINE"] as const;

export type Decision = (typeof DECISIONS)[number];

export const ERROR_CODES = [
  "ERR.EXPIRED",
  "ERR.INVALID_REQUEST",
  "ERR.INVALID_PRINCIPAL",
  "ERR.CHANNEL_UNAVAILABLE",
  "ERR.CONFLICT",
  "ERR.REPLAY_REJECTED",
  "ERR.RATE_LIMITED",
  "ERR.DELIVERY_FAILED",
  "ERR.QUIET_HOURS",
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

/** The `ttl_sec` bounds and default from the spec's envelope schema. */
export const TTL_SECONDS_MINIMUM = 30;
export const TTL_SECONDS_MAXIMUM = 86_400;
export const TTL_SECONDS_DEFAULT = 300;

/** The text a channel shows the human. `body` is 1 to 4,096 characters. */
export type RenderContent = {
  readonly title?: string;
  readonly body: string;
  readonly footer?: string;
  readonly icon?: string;
};

/** Channel names listed in the spec. The schema types the field as a plain string. */
export type ChannelType = "sms" | "email" | "whatsapp" | "push" | "voice" | "wallet" | "chat";

/** Where a message is delivered. `address` is a URI such as `tel:` or `mailto:`. */
export type ChannelBinding = {
  readonly type: ChannelType;
  readonly address: string;
  readonly nonce?: string;
  /** ISO 8601. The spec gives no rule for how this relates to `ttl_sec`. See lifecycle.ts. */
  readonly expires_at?: string;
  readonly render?: RenderContent;
  readonly fallback?: ReadonlyArray<{ readonly type: string; readonly address: string }>;
};

export type Links = {
  readonly acp_ref?: string;
  readonly ap2_mandate?: string;
  readonly a2a_thread?: string;
  readonly mcp_session?: string;
};

/** The common envelope every A2H message is built on. */
export type Envelope<Type extends IntentType> = {
  readonly a2h_version: typeof A2H_VERSION;
  readonly a2h_min_version?: string;
  /** UUIDv7. The gateway assigns it when the sender leaves it out. */
  readonly interaction_id?: string;
  readonly type: Type;
  /** UUIDv7. The gateway uses it as the idempotency key. */
  readonly message_id: string;
  readonly responds_to?: string;
  readonly agent_id: string;
  /** A stable, non-routable id for the human. Routing goes in `channel.address`. */
  readonly principal_id: string;
  readonly channel?: ChannelBinding;
  readonly links?: Links;
  /** ISO 8601. */
  readonly created_at?: string;
  /** Detached JWS over the canonical payload. Nothing in this module signs yet. */
  readonly signature?: string;
};

// INFORM

export type InformTopic = "receipt" | "progress" | "alert" | "result" | "exception";

/** A one-way notice. Nothing waits for a reply. */
export type InformRequest = Envelope<"INFORM"> & {
  readonly render: RenderContent;
  readonly params?: { readonly topic?: InformTopic };
  readonly ttl_sec?: number;
};

// COLLECT

export type CollectComponentType =
  | "TEXT"
  | "SELECT"
  | "MULTISELECT"
  | "CHECKBOX"
  | "RADIO"
  | "TEXTAREA"
  | "NUMBER"
  | "DATE"
  | "TIME"
  | "DATETIME";

export type CollectComponent = {
  readonly type: CollectComponentType;
  /** 1 to 64 characters. The key under which the answer appears in `data`. */
  readonly name: string;
  readonly label?: string;
  readonly required?: boolean;
  readonly validation?: {
    readonly pattern?: string;
    readonly min?: number;
    readonly max?: number;
    readonly minLength?: number;
    readonly maxLength?: number;
  };
  readonly options?: ReadonlyArray<{ readonly value: string; readonly label: string }>;
};

/** A request for structured input. The answer arrives as `data` on the RESPONSE. */
export type CollectRequest = Envelope<"COLLECT"> & {
  readonly render: RenderContent;
  readonly ttl_sec: number;
  readonly components: ReadonlyArray<CollectComponent>;
};

// AUTHORIZE

export type AssuranceLevel = "LOW" | "MEDIUM" | "HIGH";

/** The factor name the spec gives WebAuthn passkeys. */
export const PASSKEY_FACTOR = "passkey.webauthn.v1";

export type AssuranceConfig = {
  readonly level: AssuranceLevel;
  /** Factor names. A RESPONSE must carry evidence for one of them. */
  readonly required_factors: ReadonlyArray<string>;
};

/**
 * Extension. The outcome that takes effect when the deadline passes with no
 * answer. A2H v1.0 lists "conditional defaults" as deferred to a later
 * layer, so this is this project's design. The only allowed decision is
 * DECLINE, and lifecycle.ts rejects anything else at runtime as well.
 */
export type DeadlineDefault = {
  readonly decision: Exclude<Decision, "APPROVE">;
  /** Shown to the human before the deadline and stored with the outcome. */
  readonly reason: string;
};

/** Extension. The policy rule that made the request need a human. */
export type PolicyRule = {
  readonly rule_id: string;
  readonly description: string;
};

/** Extension. One fact shown to the human in support of the request. */
export type SupportingFact = {
  readonly label: string;
  readonly value: string;
};

/** Extension. What the requesting agent suggests, and why. */
export type Recommendation = {
  readonly decision: Decision;
  readonly rationale: string;
};

/** Extension. The context an approval page shows next to `render` and `explanation_bundle`. */
export type Proposal = {
  readonly policy_rule: PolicyRule;
  readonly supporting_evidence: ReadonlyArray<SupportingFact>;
  readonly recommendation: Recommendation;
};

/** Extension. Everything this project adds to an AUTHORIZE request, carried in `params`. */
export type AuthorizeExtensions = {
  readonly deadline_default: DeadlineDefault;
  readonly proposal: Proposal;
};

/** A request for an approve or decline decision on one action. */
export type AuthorizeRequest = Envelope<"AUTHORIZE"> & {
  readonly render: RenderContent;
  readonly ttl_sec: number;
  readonly assurance: AssuranceConfig;
  readonly explanation_bundle?: { readonly why?: string };
  readonly params: { readonly extensions: AuthorizeExtensions };
};

/** The intents this module sends. */
export type IntentRequest = InformRequest | CollectRequest | AuthorizeRequest;

// Evidence

/**
 * A WebAuthn assertion, with the five fields the spec lists for passkey
 * evidence. All binary values are base64url. Every field must be kept so
 * the assertion can be verified later. `userHandle` is null when the
 * authenticator returned none.
 */
export type PasskeyAssertionProof = {
  readonly credentialId: string;
  readonly clientDataJSON: string;
  readonly authenticatorData: string;
  readonly signature: string;
  readonly userHandle: string | null;
};

export type PasskeyEvidence = {
  readonly factor: typeof PASSKEY_FACTOR;
  readonly proof: PasskeyAssertionProof;
};

/** Proof of how the human authenticated. Only the passkey factor is modeled so far. */
export type Evidence = PasskeyEvidence;

/**
 * Extension. Values a verifier needs besides the assertion itself. The spec
 * binds the WebAuthn challenge to the interaction (its example is
 * base64url(sha256(interaction_id + nonce))) but the RESPONSE does not
 * carry the nonce, so a later check could not rebuild the challenge
 * without it.
 */
export type PasskeyVerificationContext = {
  readonly challenge_nonce: string;
  /** The credential's COSE public key, base64url, as stored at enrolment. */
  readonly credential_public_key: string;
  readonly relying_party_id: string;
  readonly expected_origin: string;
};

// RESPONSE, errors and status

/** The human's reply, in the shape of the spec's InteractionResponse schema. */
export type Response = {
  readonly type: "RESPONSE";
  readonly interaction_id: string;
  /** The `message_id` of the request being answered. */
  readonly responds_to: string;
  readonly status: "ANSWERED";
  /** Set for AUTHORIZE. */
  readonly decision?: Decision;
  /** ISO 8601. */
  readonly decided_at: string;
  /** Set for COLLECT, keyed by component `name`. */
  readonly data?: Readonly<Record<string, unknown>>;
  readonly evidence?: Evidence;
  /** Detached JWS by the gateway. Nothing in this module signs yet. */
  readonly signature?: string;
};

export type ErrorInfo = {
  readonly code: ErrorCode;
  readonly message: string;
  /** ISO 8601. */
  readonly timestamp: string;
};

/** Extension. Who or what produced the effective decision. */
export type OutcomeSource = "human" | "deadline_default";

/**
 * Extension. The effective decision of an AUTHORIZE interaction. A2H has no
 * record for "expired, default applied", so this covers both cases.
 */
export type Outcome = {
  readonly decision: Decision;
  readonly source: OutcomeSource;
  /** ISO 8601. For a default, this is the deadline itself. */
  readonly decided_at: string;
  /** The principal who answered. Null when the default applied. */
  readonly decided_by: string | null;
  /** The default's reason. Present only when the default applied. */
  readonly reason?: string;
  /** Present only when a person answered with a passkey. */
  readonly passkey_verification?: PasskeyVerificationContext;
};

/** Extension. Fields this project adds to an interaction's status. */
export type StatusExtensions = {
  /** ISO 8601. Null until the interaction waits for input, and always null for INFORM. */
  readonly expires_at: string | null;
  /** Set once an AUTHORIZE interaction has an effective decision. */
  readonly outcome: Outcome | null;
};

/** The status of one interaction, in the shape of the spec's InteractionStatus schema. */
export type InteractionStatus = {
  readonly interaction_id: string;
  readonly state: InteractionState;
  readonly created_at: string;
  readonly updated_at: string;
  readonly response?: Response;
  readonly error?: ErrorInfo;
  readonly extensions: StatusExtensions;
};

/** What the gateway returns when it accepts an intent (the spec's IntentResponse). */
export type IntentAccepted = {
  readonly interaction_id: string;
  readonly state: InteractionState;
  readonly created_at: string;
  readonly ttl_sec: number;
  readonly channel_id?: string;
  /** True when `message_id` was seen before inside the idempotency window. */
  readonly duplicate?: boolean;
};

/** The result of a cancel call, as in the spec's cancel endpoint example. */
export type CancelResult = {
  readonly success: true;
  readonly message: string;
  readonly state: "CANCELLED";
};

/**
 * This project's input for recording a human's answer. The gateway turns it
 * into a RESPONSE. Field names reuse the spec's where one exists.
 */
export type HumanAnswer = {
  readonly interaction_id: string;
  readonly responds_to: string;
  /** The principal who authenticated. Must match the request's `principal_id`. */
  readonly principal_id: string;
  readonly decision?: Decision;
  readonly data?: Readonly<Record<string, unknown>>;
  readonly evidence?: Evidence;
  /** Extension. Required with passkey evidence. */
  readonly extensions?: { readonly passkey_verification?: PasskeyVerificationContext };
};

/** A failed call, with a spec error code. */
export type Failure = { readonly ok: false; readonly error: { readonly code: ErrorCode; readonly message: string } };

export type Result<Value> = { readonly ok: true; readonly value: Value } | Failure;

/**
 * A new UUIDv7, which the spec asks for in `interaction_id` and
 * `message_id`: 48 bits of Unix time in milliseconds, the version 7, the
 * variant, and random bits. The database twin is public.uuid_v7(), which
 * gives new proposals and A2H message ids their defaults.
 */
export const uuidV7 = (now: number = Date.now()): string => {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let time = Math.floor(now);
  for (let index = 5; index >= 0; index -= 1) {
    bytes[index] = time % 256;
    time = Math.floor(time / 256);
  }
  bytes[6] = 0x70 | (bytes[6]! & 0x0f);
  bytes[8] = 0x80 | (bytes[8]! & 0x3f);
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};

/** Whether an id is a UUIDv7. */
export const isUuidV7 = (value: string): boolean => /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
