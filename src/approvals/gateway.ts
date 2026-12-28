// The seam between the app and whatever delivers messages to people. The
// in-memory gateway implements it for tests and local development. An
// adapter over an A2H gateway's REST API (POST /v1/intent, GET
// /v1/status/{interactionId}, POST /v1/cancel/{interactionId}) could
// implement it too.
//
// Every operation takes the current time as an argument. The in-memory
// gateway uses it to apply expiry. An adapter over a remote gateway can
// ignore it, since that gateway keeps its own clock.

import type {
  AuthorizeRequest,
  CancelResult,
  CollectRequest,
  HumanAnswer,
  InformRequest,
  IntentAccepted,
  InteractionStatus,
  Result,
} from "./types";

export type ApprovalGateway = {
  /** Sends a one-way notice. The interaction stays SENT and never waits for input. */
  readonly sendInform: (request: InformRequest, now: Date) => Promise<Result<IntentAccepted>>;
  /** Sends a request for structured input. It waits for input until `ttl_sec` passes. */
  readonly sendCollect: (request: CollectRequest, now: Date) => Promise<Result<IntentAccepted>>;
  /** Sends a request for a decision. The deadline default applies if no one answers in time. */
  readonly requestAuthorization: (
    request: AuthorizeRequest,
    now: Date,
  ) => Promise<Result<IntentAccepted>>;
  /** Returns the status as of `now`, applying expiry first when the deadline has passed. */
  readonly getStatus: (interactionId: string, now: Date) => Promise<Result<InteractionStatus>>;
  /** Cancels an interaction that is PENDING or WAITING_INPUT. */
  readonly cancel: (interactionId: string, now: Date) => Promise<Result<CancelResult>>;
  /**
   * Records a human's answer. With a remote A2H gateway the human answers on
   * that gateway's own page, so this operation belongs to an implementation
   * that hosts its own approval page.
   */
  readonly recordResponse: (answer: HumanAnswer, now: Date) => Promise<Result<InteractionStatus>>;
};
