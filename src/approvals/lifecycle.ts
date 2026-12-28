// Pure functions for the interaction lifecycle. They never read the clock.
// Every function that depends on time takes `now` as an argument, and each
// returns a new interaction instead of changing the one it was given.
//
// States and transitions follow the A2H state machine (a2h_framework.md
// section 1.6). The deadline default is this project's extension. When an
// AUTHORIZE interaction expires, its outcome becomes the request's
// `params.extensions.deadline_default`, which can only be DECLINE.

import {
  A2H_VERSION,
  DECISIONS,
  PASSKEY_FACTOR,
  TTL_SECONDS_MAXIMUM,
  TTL_SECONDS_MINIMUM,
  type AuthorizeRequest,
  type CollectRequest,
  type ErrorCode,
  type Failure,
  type HumanAnswer,
  type IntentRequest,
  type InteractionState,
  type InteractionStatus,
  type Outcome,
  type Response,
  type Result,
} from "./types";

/** One interaction: the request plus its status. */
export type Interaction<Request extends IntentRequest = IntentRequest> = InteractionStatus & {
  readonly request: Request;
};

/** Legal moves, from the spec's state diagram and the cancel rule in its OpenAPI schema. */
export const TRANSITIONS: Readonly<Record<InteractionState, readonly InteractionState[]>> = {
  PENDING: ["SENT", "CANCELLED", "FAILED"],
  SENT: ["WAITING_INPUT", "FAILED"],
  WAITING_INPUT: ["ANSWERED", "EXPIRED", "CANCELLED", "FAILED"],
  ANSWERED: [],
  EXPIRED: [],
  CANCELLED: [],
  FAILED: [],
};

export const isTransitionAllowed = (from: InteractionState, to: InteractionState): boolean =>
  TRANSITIONS[from].includes(to);

export const isTerminal = (state: InteractionState): boolean => TRANSITIONS[state].length === 0;

const fail = (code: ErrorCode, message: string): Failure => ({ ok: false, error: { code, message } });

const succeed = <Value>(value: Value): Result<Value> => ({ ok: true, value });

const toIso = (now: Date): string => {
  if (Number.isNaN(now.getTime())) throw new RangeError("now is not a valid date");
  return now.toISOString();
};

const isIsoDate = (value: string): boolean =>
  /^\d{4}-\d{2}-\d{2}T/.test(value) && !Number.isNaN(Date.parse(value));

const URI_SCHEME = /^[a-z][a-z0-9+.-]*:/i;

/** Checks the fields every intent shares. Returns null when they are valid. */
const checkEnvelope = (request: IntentRequest): Failure | null => {
  if (request.a2h_version !== A2H_VERSION) {
    return fail("ERR.INVALID_REQUEST", `a2h_version must be "${A2H_VERSION}"`);
  }
  if (request.message_id.length < 1 || request.message_id.length > 256) {
    return fail("ERR.INVALID_REQUEST", "message_id must be 1 to 256 characters");
  }
  if (request.principal_id.length < 1 || request.principal_id.length > 256) {
    return fail("ERR.INVALID_PRINCIPAL", "principal_id must be 1 to 256 characters");
  }
  if (request.agent_id.length < 1) {
    return fail("ERR.INVALID_REQUEST", "agent_id is required");
  }
  if (request.render.body.length < 1 || request.render.body.length > 4096) {
    return fail("ERR.INVALID_REQUEST", "render.body must be 1 to 4,096 characters");
  }
  if (request.channel !== undefined) {
    if (!URI_SCHEME.test(request.channel.address)) {
      return fail("ERR.INVALID_REQUEST", "channel.address must be a URI such as tel: or mailto:");
    }
    if (request.channel.expires_at !== undefined && !isIsoDate(request.channel.expires_at)) {
      return fail("ERR.INVALID_REQUEST", "channel.expires_at must be an ISO 8601 time");
    }
  }
  return null;
};

const checkTtl = (ttlSeconds: number): Failure | null =>
  Number.isInteger(ttlSeconds) &&
  ttlSeconds >= TTL_SECONDS_MINIMUM &&
  ttlSeconds <= TTL_SECONDS_MAXIMUM
    ? null
    : fail(
        "ERR.INVALID_REQUEST",
        `ttl_sec must be a whole number from ${TTL_SECONDS_MINIMUM} to ${TTL_SECONDS_MAXIMUM}`,
      );

/**
 * Checks the deadline default at runtime. The type already forbids APPROVE,
 * but requests can arrive as JSON, so the value is checked again here.
 */
const checkDeadlineDefault = (request: AuthorizeRequest): Failure | null => {
  const untrustedParams = request.params as
    | { extensions?: { deadline_default?: { decision?: unknown; reason?: unknown } } }
    | undefined;
  const deadlineDefault = untrustedParams?.extensions?.deadline_default;
  if (deadlineDefault === undefined) {
    return fail("ERR.INVALID_REQUEST", "params.extensions.deadline_default is required");
  }
  if (deadlineDefault.decision === "APPROVE") {
    return fail("ERR.INVALID_REQUEST", "The deadline default can never be APPROVE");
  }
  if (deadlineDefault.decision !== "DECLINE") {
    return fail("ERR.INVALID_REQUEST", "The deadline default must be DECLINE");
  }
  if (typeof deadlineDefault.reason !== "string" || deadlineDefault.reason.length === 0) {
    return fail("ERR.INVALID_REQUEST", "The deadline default needs a reason");
  }
  return null;
};

/** Validates a request of any of the three intents. */
export const validateRequest = <Request extends IntentRequest>(request: Request): Result<Request> => {
  const envelopeFailure = checkEnvelope(request);
  if (envelopeFailure) return envelopeFailure;

  switch (request.type) {
    case "INFORM":
      return request.ttl_sec === undefined ? succeed(request) : (checkTtl(request.ttl_sec) ?? succeed(request));
    case "COLLECT": {
      const ttlFailure = checkTtl(request.ttl_sec);
      if (ttlFailure) return ttlFailure;
      if (request.components.length === 0) {
        return fail("ERR.INVALID_REQUEST", "COLLECT needs at least one component");
      }
      const names = request.components.map((component) => component.name);
      if (new Set(names).size !== names.length) {
        return fail("ERR.INVALID_REQUEST", "Component names must be unique");
      }
      return succeed(request);
    }
    case "AUTHORIZE": {
      const ttlFailure = checkTtl(request.ttl_sec);
      if (ttlFailure) return ttlFailure;
      if (request.assurance.required_factors.length === 0) {
        return fail("ERR.INVALID_REQUEST", "assurance.required_factors must name at least one factor");
      }
      return checkDeadlineDefault(request) ?? succeed(request);
    }
    default:
      return fail("ERR.INVALID_REQUEST", "Unsupported intent type");
  }
};

/** Creates an interaction in PENDING after validating the request. */
export const createInteraction = <Request extends IntentRequest>(
  request: Request,
  interactionId: string,
  now: Date,
): Result<Interaction<Request>> => {
  const validation = validateRequest(request);
  if (!validation.ok) return validation;
  if (request.interaction_id !== undefined && request.interaction_id !== interactionId) {
    return fail("ERR.INVALID_REQUEST", "interaction_id does not match the request");
  }
  const timestamp = toIso(now);
  return succeed({
    interaction_id: interactionId,
    state: "PENDING",
    created_at: timestamp,
    updated_at: timestamp,
    extensions: { expires_at: null, outcome: null },
    request: { ...request, interaction_id: interactionId },
  });
};

const move = <Request extends IntentRequest>(
  interaction: Interaction<Request>,
  to: InteractionState,
  now: Date,
): Result<Interaction<Request>> => {
  if (isTerminal(interaction.state)) {
    return fail("ERR.CONFLICT", `Interaction is already ${interaction.state}`);
  }
  if (!isTransitionAllowed(interaction.state, to)) {
    return fail("ERR.CONFLICT", `Cannot move from ${interaction.state} to ${to}`);
  }
  return succeed({ ...interaction, state: to, updated_at: toIso(now) });
};

/** PENDING to SENT, once a channel has accepted the message. */
export const markSent = <Request extends IntentRequest>(
  interaction: Interaction<Request>,
  now: Date,
): Result<Interaction<Request>> => move(interaction, "SENT", now);

/**
 * The deadline for an interaction that starts waiting at `now`. The spec
 * starts the `ttl_sec` timer on entering WAITING_INPUT, and also allows an
 * absolute `channel.expires_at`. When both are present, the earlier wins.
 */
export const computeExpiresAt = (request: CollectRequest | AuthorizeRequest, now: Date): string => {
  const fromTtl = now.getTime() + request.ttl_sec * 1000;
  const channelExpiry = request.channel?.expires_at;
  const deadline =
    channelExpiry === undefined ? fromTtl : Math.min(fromTtl, Date.parse(channelExpiry));
  return new Date(deadline).toISOString();
};

/** SENT to WAITING_INPUT. Starts the deadline. INFORM never waits for input. */
export const markWaitingInput = <Request extends IntentRequest>(
  interaction: Interaction<Request>,
  now: Date,
): Result<Interaction<Request>> => {
  const request: IntentRequest = interaction.request;
  if (request.type === "INFORM") {
    return fail("ERR.INVALID_REQUEST", "INFORM does not wait for input");
  }
  const moved = move(interaction, "WAITING_INPUT", now);
  if (!moved.ok) return moved;
  return succeed({
    ...moved.value,
    extensions: { ...moved.value.extensions, expires_at: computeExpiresAt(request, now) },
  });
};

/** Any non-terminal state to FAILED, when delivery fails on every channel. */
export const markFailed = <Request extends IntentRequest>(
  interaction: Interaction<Request>,
  message: string,
  now: Date,
): Result<Interaction<Request>> => {
  const moved = move(interaction, "FAILED", now);
  if (!moved.ok) return moved;
  return succeed({
    ...moved.value,
    error: { code: "ERR.DELIVERY_FAILED", message, timestamp: toIso(now) },
  });
};

/** True when the interaction is waiting and its deadline is at or before `now`. */
export const isPastDeadline = (interaction: Interaction, now: Date): boolean =>
  interaction.state === "WAITING_INPUT" &&
  interaction.extensions.expires_at !== null &&
  now.getTime() >= Date.parse(interaction.extensions.expires_at);

/**
 * WAITING_INPUT to EXPIRED. For AUTHORIZE, the outcome becomes the deadline
 * default, timed at the deadline itself. Fails when the deadline has not
 * passed yet.
 */
export const applyExpiry = <Request extends IntentRequest>(
  interaction: Interaction<Request>,
  now: Date,
): Result<Interaction<Request>> => {
  if (isTerminal(interaction.state)) {
    return fail("ERR.CONFLICT", `Interaction is already ${interaction.state}`);
  }
  const expiresAt = interaction.extensions.expires_at;
  if (interaction.state !== "WAITING_INPUT" || expiresAt === null) {
    return fail("ERR.CONFLICT", "Only an interaction waiting for input can expire");
  }
  if (!isPastDeadline(interaction, now)) {
    return fail("ERR.CONFLICT", "The deadline has not passed");
  }
  const moved = move(interaction, "EXPIRED", now);
  if (!moved.ok) return moved;

  const request: IntentRequest = interaction.request;
  const outcome: Outcome | null =
    request.type === "AUTHORIZE"
      ? {
          decision: request.params.extensions.deadline_default.decision,
          source: "deadline_default",
          decided_at: expiresAt,
          decided_by: null,
          reason: request.params.extensions.deadline_default.reason,
        }
      : null;

  return succeed({
    ...moved.value,
    error: {
      code: "ERR.EXPIRED",
      message: "Request expired before response received",
      timestamp: expiresAt,
    },
    extensions: { ...moved.value.extensions, outcome },
  });
};

/** Applies expiry when it is due. Otherwise returns the interaction unchanged. */
export const refreshExpiry = <Request extends IntentRequest>(
  interaction: Interaction<Request>,
  now: Date,
): Interaction<Request> => {
  if (!isPastDeadline(interaction, now)) return interaction;
  const expired = applyExpiry(interaction, now);
  return expired.ok ? expired.value : interaction;
};

const checkAnswerShape = (request: IntentRequest, answer: HumanAnswer): Failure | null => {
  if (request.type === "COLLECT") {
    if (answer.decision !== undefined) {
      return fail("ERR.INVALID_REQUEST", "A COLLECT answer carries data, without a decision");
    }
    const data = answer.data ?? {};
    const missing = request.components
      .filter((component) => component.required === true && !(component.name in data))
      .map((component) => component.name);
    if (missing.length > 0) {
      return fail("ERR.INVALID_REQUEST", `Missing required fields: ${missing.join(", ")}`);
    }
    return null;
  }

  if (request.type === "AUTHORIZE") {
    if (answer.decision === undefined || !(DECISIONS as readonly string[]).includes(answer.decision)) {
      return fail("ERR.INVALID_REQUEST", "An AUTHORIZE answer needs a decision of APPROVE or DECLINE");
    }
    if (answer.data !== undefined) {
      return fail("ERR.INVALID_REQUEST", "An AUTHORIZE answer carries a decision, without data");
    }
    const evidence = answer.evidence;
    if (evidence === undefined) {
      return fail("ERR.INVALID_REQUEST", "Both APPROVE and DECLINE need evidence of authentication");
    }
    if (!request.assurance.required_factors.includes(evidence.factor)) {
      return fail("ERR.INVALID_REQUEST", `Factor ${evidence.factor} is not one the request requires`);
    }
    if (evidence.factor === PASSKEY_FACTOR) {
      const { credentialId, clientDataJSON, authenticatorData, signature } = evidence.proof;
      if ([credentialId, clientDataJSON, authenticatorData, signature].some((part) => !part)) {
        return fail("ERR.INVALID_REQUEST", "Passkey evidence must keep every assertion field");
      }
      if (answer.extensions?.passkey_verification === undefined) {
        return fail("ERR.INVALID_REQUEST", "Passkey evidence needs its verification context");
      }
    }
    return null;
  }

  return fail("ERR.INVALID_REQUEST", "INFORM does not accept a response");
};

/**
 * WAITING_INPUT to ANSWERED. Rejects a second answer, an answer after the
 * deadline (even when expiry has not been applied yet), an answer that
 * does not match the request, and one from a principal other than the one
 * the request was addressed to.
 */
export const applyResponse = <Request extends IntentRequest>(
  interaction: Interaction<Request>,
  answer: HumanAnswer,
  now: Date,
): Result<Interaction<Request>> => {
  if (interaction.state === "EXPIRED" || isPastDeadline(interaction, now)) {
    return fail("ERR.EXPIRED", "The deadline passed before the response arrived");
  }
  if (isTerminal(interaction.state)) {
    return fail("ERR.CONFLICT", `Interaction is already ${interaction.state}`);
  }
  if (interaction.state !== "WAITING_INPUT") {
    return fail("ERR.CONFLICT", `Interaction is ${interaction.state} and not waiting for input`);
  }
  if (answer.interaction_id !== interaction.interaction_id) {
    return fail("ERR.INVALID_REQUEST", "interaction_id does not match");
  }
  if (answer.responds_to !== interaction.request.message_id) {
    return fail("ERR.INVALID_REQUEST", "responds_to does not match the request's message_id");
  }
  if (answer.principal_id !== interaction.request.principal_id) {
    return fail("ERR.INVALID_PRINCIPAL", "The answer is from a different principal");
  }
  const request: IntentRequest = interaction.request;
  const shapeFailure = checkAnswerShape(request, answer);
  if (shapeFailure) return shapeFailure;

  const moved = move(interaction, "ANSWERED", now);
  if (!moved.ok) return moved;

  const decidedAt = toIso(now);
  const response: Response = {
    type: "RESPONSE",
    interaction_id: interaction.interaction_id,
    responds_to: interaction.request.message_id,
    status: "ANSWERED",
    decided_at: decidedAt,
    ...(answer.decision !== undefined ? { decision: answer.decision } : {}),
    ...(answer.data !== undefined ? { data: answer.data } : {}),
    ...(answer.evidence !== undefined ? { evidence: answer.evidence } : {}),
  };
  const passkeyVerification = answer.extensions?.passkey_verification;
  const outcome: Outcome | null =
    request.type === "AUTHORIZE" && answer.decision !== undefined
      ? {
          decision: answer.decision,
          source: "human",
          decided_at: decidedAt,
          decided_by: answer.principal_id,
          ...(passkeyVerification !== undefined ? { passkey_verification: passkeyVerification } : {}),
        }
      : null;

  return succeed({
    ...moved.value,
    response,
    extensions: { ...moved.value.extensions, outcome },
  });
};

/**
 * PENDING or WAITING_INPUT to CANCELLED. Once the deadline has passed the
 * interaction counts as expired, so cancelling it fails with ERR.EXPIRED.
 */
export const cancelInteraction = <Request extends IntentRequest>(
  interaction: Interaction<Request>,
  now: Date,
): Result<Interaction<Request>> => {
  if (interaction.state === "EXPIRED" || isPastDeadline(interaction, now)) {
    return fail("ERR.EXPIRED", "The deadline has passed");
  }
  return move(interaction, "CANCELLED", now);
};

/**
 * Creates an AUTHORIZE interaction and moves it straight to WAITING_INPUT,
 * for a gateway that delivers at the moment it accepts. The deadline is
 * `ttl_sec` after `now`, or `channel.expires_at` if that is earlier.
 */
export const createAuthorization = (
  request: AuthorizeRequest,
  interactionId: string,
  now: Date,
): Result<Interaction<AuthorizeRequest>> => {
  const created = createInteraction(request, interactionId, now);
  if (!created.ok) return created;
  const sent = markSent(created.value, now);
  if (!sent.ok) return sent;
  return markWaitingInput(sent.value, now);
};

/** The status part of an interaction, without the request. */
export const toStatus = (interaction: Interaction): InteractionStatus => {
  const { request: _request, ...status } = interaction;
  return status;
};
