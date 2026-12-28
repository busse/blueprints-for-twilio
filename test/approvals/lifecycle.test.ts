import { describe, expect, it } from "vitest";

import { INTERACTION_STATES, type AuthorizeRequest } from "../../src/approvals/types";
import {
  TRANSITIONS,
  applyExpiry,
  applyResponse,
  cancelInteraction,
  computeExpiresAt,
  createAuthorization,
  createInteraction,
  isTerminal,
  isTransitionAllowed,
  markFailed,
  markSent,
  markWaitingInput,
  refreshExpiry,
  type Interaction,
} from "../../src/approvals/lifecycle";
import {
  OTHER_PRINCIPAL_ID,
  REQUESTED_AT,
  collectRequest,
  informRequest,
  secondsAfter,
  supervisorAnswer,
  weekendVisitRequest,
} from "./fixtures";

const INTERACTION_ID = "0193b8a0-1111-7000-8000-000000000001";

const unwrap = <Value>(result: { ok: true; value: Value } | { ok: false; error: unknown }): Value => {
  if (!result.ok) throw new Error(`Expected success, got ${JSON.stringify(result.error)}`);
  return result.value;
};

const waitingAuthorization = (
  request: AuthorizeRequest = weekendVisitRequest(),
): Interaction<AuthorizeRequest> => unwrap(createAuthorization(request, INTERACTION_ID, REQUESTED_AT));

const ONE_MINUTE_LATER = secondsAfter(REQUESTED_AT, 60);
const AT_DEADLINE = secondsAfter(REQUESTED_AT, 3600);
const AFTER_DEADLINE = secondsAfter(REQUESTED_AT, 3601);

describe("transition table", () => {
  it("lists exactly the moves in the A2H state machine", () => {
    const allowed = INTERACTION_STATES.flatMap((from) =>
      INTERACTION_STATES.filter((to) => isTransitionAllowed(from, to)).map((to) => `${from}->${to}`),
    );
    expect(allowed).toEqual([
      "PENDING->SENT",
      "PENDING->CANCELLED",
      "PENDING->FAILED",
      "SENT->WAITING_INPUT",
      "SENT->FAILED",
      "WAITING_INPUT->ANSWERED",
      "WAITING_INPUT->EXPIRED",
      "WAITING_INPUT->CANCELLED",
      "WAITING_INPUT->FAILED",
    ]);
  });

  it("treats ANSWERED, EXPIRED, CANCELLED and FAILED as terminal", () => {
    expect(INTERACTION_STATES.filter(isTerminal)).toEqual([
      "ANSWERED",
      "EXPIRED",
      "CANCELLED",
      "FAILED",
    ]);
    expect(Object.keys(TRANSITIONS).sort()).toEqual([...INTERACTION_STATES].sort());
  });
});

describe("legal transitions", () => {
  it("creates in PENDING, then moves to SENT and WAITING_INPUT with a deadline", () => {
    const pending = unwrap(createInteraction(weekendVisitRequest(), INTERACTION_ID, REQUESTED_AT));
    expect(pending.state).toBe("PENDING");
    expect(pending.extensions).toEqual({ expires_at: null, outcome: null });
    expect(pending.request.interaction_id).toBe(INTERACTION_ID);

    const sent = unwrap(markSent(pending, REQUESTED_AT));
    expect(sent.state).toBe("SENT");

    const waiting = unwrap(markWaitingInput(sent, ONE_MINUTE_LATER));
    expect(waiting.state).toBe("WAITING_INPUT");
    expect(waiting.extensions.expires_at).toBe(secondsAfter(ONE_MINUTE_LATER, 3600).toISOString());
  });

  it("createAuthorization waits for input with ttl_sec as the deadline", () => {
    const interaction = waitingAuthorization();
    expect(interaction.state).toBe("WAITING_INPUT");
    expect(interaction.extensions.expires_at).toBe(AT_DEADLINE.toISOString());
  });

  it("uses channel.expires_at when it comes before the ttl_sec deadline", () => {
    const earlier = secondsAfter(REQUESTED_AT, 600).toISOString();
    const request = weekendVisitRequest({
      channel: { type: "sms", address: "tel:+15555550123", expires_at: earlier },
    });
    expect(computeExpiresAt(request, REQUESTED_AT)).toBe(earlier);
    const later = secondsAfter(REQUESTED_AT, 7200).toISOString();
    const laterRequest = weekendVisitRequest({
      channel: { type: "sms", address: "tel:+15555550123", expires_at: later },
    });
    expect(computeExpiresAt(laterRequest, REQUESTED_AT)).toBe(AT_DEADLINE.toISOString());
  });

  it.each(["APPROVE", "DECLINE"] as const)("records a human %s with its evidence", (decision) => {
    const answered = unwrap(
      applyResponse(waitingAuthorization(), supervisorAnswer(INTERACTION_ID, { decision }), ONE_MINUTE_LATER),
    );
    expect(answered.state).toBe("ANSWERED");
    expect(answered.response).toEqual({
      type: "RESPONSE",
      interaction_id: INTERACTION_ID,
      responds_to: weekendVisitRequest().message_id,
      status: "ANSWERED",
      decision,
      decided_at: ONE_MINUTE_LATER.toISOString(),
      evidence: supervisorAnswer(INTERACTION_ID).evidence,
    });
    expect(answered.extensions.outcome).toMatchObject({
      decision,
      source: "human",
      decided_by: "usr_supervisor_0001",
      decided_at: ONE_MINUTE_LATER.toISOString(),
    });
  });

  it("records a COLLECT answer as data with no outcome", () => {
    const waiting = unwrap(
      markWaitingInput(
        unwrap(markSent(unwrap(createInteraction(collectRequest(), INTERACTION_ID, REQUESTED_AT)), REQUESTED_AT)),
        REQUESTED_AT,
      ),
    );
    const answered = unwrap(
      applyResponse(
        waiting,
        {
          interaction_id: INTERACTION_ID,
          responds_to: collectRequest().message_id,
          principal_id: "usr_supervisor_0001",
          data: { adjuster: "dana" },
        },
        ONE_MINUTE_LATER,
      ),
    );
    expect(answered.response?.data).toEqual({ adjuster: "dana" });
    expect(answered.response?.decision).toBeUndefined();
    expect(answered.extensions.outcome).toBeNull();
  });

  it("cancels from PENDING and from WAITING_INPUT", () => {
    const pending = unwrap(createInteraction(weekendVisitRequest(), INTERACTION_ID, REQUESTED_AT));
    expect(unwrap(cancelInteraction(pending, REQUESTED_AT)).state).toBe("CANCELLED");
    expect(unwrap(cancelInteraction(waitingAuthorization(), ONE_MINUTE_LATER)).state).toBe("CANCELLED");
  });

  it("fails delivery from PENDING, SENT and WAITING_INPUT", () => {
    const pending = unwrap(createInteraction(weekendVisitRequest(), INTERACTION_ID, REQUESTED_AT));
    const sent = unwrap(markSent(pending, REQUESTED_AT));
    for (const interaction of [pending, sent, waitingAuthorization()]) {
      const failed = unwrap(markFailed(interaction, "No channel answered", REQUESTED_AT));
      expect(failed.state).toBe("FAILED");
      expect(failed.error?.code).toBe("ERR.DELIVERY_FAILED");
    }
  });
});

describe("expiry", () => {
  it("applies the deadline default, timed at the deadline", () => {
    const expired = unwrap(applyExpiry(waitingAuthorization(), AFTER_DEADLINE));
    expect(expired.state).toBe("EXPIRED");
    expect(expired.response).toBeUndefined();
    expect(expired.error).toEqual({
      code: "ERR.EXPIRED",
      message: "Request expired before response received",
      timestamp: AT_DEADLINE.toISOString(),
    });
    expect(expired.extensions.outcome).toEqual({
      decision: "DECLINE",
      source: "deadline_default",
      decided_at: AT_DEADLINE.toISOString(),
      decided_by: null,
      reason: weekendVisitRequest().params.extensions.deadline_default.reason,
    });
  });

  it("counts the deadline instant itself as expired", () => {
    expect(unwrap(applyExpiry(waitingAuthorization(), AT_DEADLINE)).state).toBe("EXPIRED");
  });

  it("refuses to expire before the deadline", () => {
    const result = applyExpiry(waitingAuthorization(), ONE_MINUTE_LATER);
    expect(result.ok).toBe(false);
  });

  it("expires a COLLECT with no outcome", () => {
    const waiting = unwrap(
      markWaitingInput(
        unwrap(markSent(unwrap(createInteraction(collectRequest(), INTERACTION_ID, REQUESTED_AT)), REQUESTED_AT)),
        REQUESTED_AT,
      ),
    );
    const expired = unwrap(applyExpiry(waiting, secondsAfter(REQUESTED_AT, 900)));
    expect(expired.state).toBe("EXPIRED");
    expect(expired.extensions.outcome).toBeNull();
  });

  it("refreshExpiry changes nothing before the deadline and expires after it", () => {
    const waiting = waitingAuthorization();
    expect(refreshExpiry(waiting, ONE_MINUTE_LATER)).toBe(waiting);
    expect(refreshExpiry(waiting, AFTER_DEADLINE).state).toBe("EXPIRED");
  });
});

describe("the deadline default can never be approve", () => {
  it("rejects a request whose default is APPROVE", () => {
    const request = weekendVisitRequest();
    const approving = {
      ...request,
      params: {
        extensions: {
          ...request.params.extensions,
          deadline_default: { decision: "APPROVE", reason: "Silence means yes" },
        },
      },
    } as unknown as AuthorizeRequest;
    const result = createAuthorization(approving, INTERACTION_ID, REQUESTED_AT);
    expect(result).toEqual({
      ok: false,
      error: { code: "ERR.INVALID_REQUEST", message: "The deadline default can never be APPROVE" },
    });
  });

  it.each([
    ["missing", undefined],
    ["lowercase approve", { decision: "approve", reason: "x" }],
    ["an unknown decision", { decision: "ESCALATE", reason: "x" }],
    ["no reason", { decision: "DECLINE", reason: "" }],
  ])("rejects a default that is %s", (_label, deadlineDefault) => {
    const request = weekendVisitRequest();
    const malformed = {
      ...request,
      params: { extensions: { ...request.params.extensions, deadline_default: deadlineDefault } },
    } as unknown as AuthorizeRequest;
    expect(createAuthorization(malformed, INTERACTION_ID, REQUESTED_AT).ok).toBe(false);
  });

  it("rejects a request with no params at all", () => {
    const { params: _params, ...withoutParams } = weekendVisitRequest();
    const result = createAuthorization(withoutParams as AuthorizeRequest, INTERACTION_ID, REQUESTED_AT);
    expect(result.ok).toBe(false);
  });
});

describe("illegal transitions", () => {
  const answered = (): Interaction<AuthorizeRequest> =>
    unwrap(applyResponse(waitingAuthorization(), supervisorAnswer(INTERACTION_ID), ONE_MINUTE_LATER));

  it("refuses to decide twice", () => {
    const second = applyResponse(
      answered(),
      supervisorAnswer(INTERACTION_ID, { decision: "DECLINE" }),
      secondsAfter(REQUESTED_AT, 120),
    );
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.error.code).toBe("ERR.CONFLICT");
  });

  it("refuses a decision after expiry has been applied", () => {
    const expired = unwrap(applyExpiry(waitingAuthorization(), AFTER_DEADLINE));
    const late = applyResponse(expired, supervisorAnswer(INTERACTION_ID), AFTER_DEADLINE);
    expect(late.ok).toBe(false);
    if (!late.ok) expect(late.error.code).toBe("ERR.EXPIRED");
  });

  it("refuses a decision after the deadline even before expiry is applied", () => {
    const late = applyResponse(waitingAuthorization(), supervisorAnswer(INTERACTION_ID), AT_DEADLINE);
    expect(late.ok).toBe(false);
    if (!late.ok) expect(late.error.code).toBe("ERR.EXPIRED");
  });

  it("refuses a decision before the request waits for input", () => {
    const pending = unwrap(createInteraction(weekendVisitRequest(), INTERACTION_ID, REQUESTED_AT));
    const sent = unwrap(markSent(pending, REQUESTED_AT));
    for (const interaction of [pending, sent]) {
      const result = applyResponse(interaction, supervisorAnswer(INTERACTION_ID), REQUESTED_AT);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe("ERR.CONFLICT");
    }
  });

  it("refuses to cancel after an answer, after expiry, or from SENT", () => {
    const afterAnswer = cancelInteraction(answered(), secondsAfter(REQUESTED_AT, 120));
    expect(afterAnswer.ok).toBe(false);
    if (!afterAnswer.ok) expect(afterAnswer.error.code).toBe("ERR.CONFLICT");

    const afterDeadline = cancelInteraction(waitingAuthorization(), AFTER_DEADLINE);
    expect(afterDeadline.ok).toBe(false);
    if (!afterDeadline.ok) expect(afterDeadline.error.code).toBe("ERR.EXPIRED");

    const sent = unwrap(markSent(unwrap(createInteraction(weekendVisitRequest(), INTERACTION_ID, REQUESTED_AT)), REQUESTED_AT));
    expect(cancelInteraction(sent, REQUESTED_AT).ok).toBe(false);
  });

  it("refuses to expire, answer or cancel a cancelled interaction", () => {
    const cancelled = unwrap(cancelInteraction(waitingAuthorization(), ONE_MINUTE_LATER));
    expect(applyExpiry(cancelled, AFTER_DEADLINE).ok).toBe(false);
    expect(applyResponse(cancelled, supervisorAnswer(INTERACTION_ID), ONE_MINUTE_LATER).ok).toBe(false);
    expect(cancelInteraction(cancelled, ONE_MINUTE_LATER).ok).toBe(false);
  });

  it("refuses to skip from PENDING to WAITING_INPUT or to send twice", () => {
    const pending = unwrap(createInteraction(weekendVisitRequest(), INTERACTION_ID, REQUESTED_AT));
    expect(markWaitingInput(pending, REQUESTED_AT).ok).toBe(false);
    expect(markSent(unwrap(markSent(pending, REQUESTED_AT)), REQUESTED_AT).ok).toBe(false);
  });

  it("never lets an INFORM wait for input or take an answer", () => {
    const sent = unwrap(markSent(unwrap(createInteraction(informRequest(), INTERACTION_ID, REQUESTED_AT)), REQUESTED_AT));
    expect(markWaitingInput(sent, REQUESTED_AT).ok).toBe(false);
    expect(applyResponse(sent, supervisorAnswer(INTERACTION_ID), REQUESTED_AT).ok).toBe(false);
  });

  it.each<[string, Parameters<typeof supervisorAnswer>[1], string]>([
    ["a different principal", { principal_id: OTHER_PRINCIPAL_ID }, "ERR.INVALID_PRINCIPAL"],
    ["a mismatched responds_to", { responds_to: "another-message" }, "ERR.INVALID_REQUEST"],
    ["a mismatched interaction_id", { interaction_id: "another-interaction" }, "ERR.INVALID_REQUEST"],
    ["no decision", { decision: undefined }, "ERR.INVALID_REQUEST"],
    ["no evidence", { evidence: undefined }, "ERR.INVALID_REQUEST"],
    ["no passkey verification context", { extensions: {} }, "ERR.INVALID_REQUEST"],
  ])("refuses an answer with %s", (_label, overrides, code) => {
    const result = applyResponse(waitingAuthorization(), supervisorAnswer(INTERACTION_ID, overrides), ONE_MINUTE_LATER);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe(code);
  });

  it("refuses a decline that has no evidence", () => {
    const result = applyResponse(
      waitingAuthorization(),
      supervisorAnswer(INTERACTION_ID, { decision: "DECLINE", evidence: undefined }),
      ONE_MINUTE_LATER,
    );
    expect(result.ok).toBe(false);
  });

  it("refuses passkey evidence that dropped an assertion field", () => {
    const evidence = supervisorAnswer(INTERACTION_ID).evidence!;
    const result = applyResponse(
      waitingAuthorization(),
      supervisorAnswer(INTERACTION_ID, {
        evidence: { ...evidence, proof: { ...evidence.proof, clientDataJSON: "" } },
      }),
      ONE_MINUTE_LATER,
    );
    expect(result.ok).toBe(false);
  });

  it("refuses a COLLECT answer missing a required field", () => {
    const waiting = unwrap(
      markWaitingInput(
        unwrap(markSent(unwrap(createInteraction(collectRequest(), INTERACTION_ID, REQUESTED_AT)), REQUESTED_AT)),
        REQUESTED_AT,
      ),
    );
    const result = applyResponse(
      waiting,
      {
        interaction_id: INTERACTION_ID,
        responds_to: collectRequest().message_id,
        principal_id: "usr_supervisor_0001",
        data: { note: "Either is fine" },
      },
      ONE_MINUTE_LATER,
    );
    expect(result.ok).toBe(false);
  });

  it("leaves the original interaction unchanged", () => {
    const waiting = waitingAuthorization();
    const snapshot = structuredClone(waiting);
    applyResponse(waiting, supervisorAnswer(INTERACTION_ID), ONE_MINUTE_LATER);
    applyExpiry(waiting, AFTER_DEADLINE);
    cancelInteraction(waiting, ONE_MINUTE_LATER);
    expect(waiting).toEqual(snapshot);
  });
});
