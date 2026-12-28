import { describe, expect, it } from "vitest";

import { buildEvidenceRecord, digestEvidenceRecord } from "../../src/approvals/evidence";
import type { ApprovalGateway } from "../../src/approvals/gateway";
import { createInMemoryGateway, uuidVersion7 } from "../../src/approvals/in-memory-gateway";
import type { Interaction } from "../../src/approvals/lifecycle";
import type { AuthorizeRequest } from "../../src/approvals/types";
import {
  REQUESTED_AT,
  collectRequest,
  informRequest,
  secondsAfter,
  supervisorAnswer,
  weekendVisitRequest,
} from "./fixtures";

const sequentialIds = () => {
  let next = 0;
  return () => {
    next += 1;
    return `0193b8a0-3333-7000-8000-${String(next).padStart(12, "0")}`;
  };
};

const newGateway = () => createInMemoryGateway({ createInteractionId: sequentialIds() });

const expectOk = <Value>(result: { ok: true; value: Value } | { ok: false; error: unknown }): Value => {
  if (!result.ok) throw new Error(`Expected success, got ${JSON.stringify(result.error)}`);
  return result.value;
};

describe("in-memory gateway, weekend visit", () => {
  it("runs a weekend visit from proposal to an approval with an evidence record", async () => {
    const gateway = newGateway();
    const gatewaySeam: ApprovalGateway = gateway;

    const accepted = expectOk(await gatewaySeam.requestAuthorization(weekendVisitRequest(), REQUESTED_AT));
    expect(accepted).toEqual({
      interaction_id: "0193b8a0-3333-7000-8000-000000000001",
      state: "WAITING_INPUT",
      created_at: REQUESTED_AT.toISOString(),
      ttl_sec: 3600,
    });

    const pageOpenedAt = secondsAfter(REQUESTED_AT, 240);
    const waiting = expectOk(await gatewaySeam.getStatus(accepted.interaction_id, pageOpenedAt));
    expect(waiting.state).toBe("WAITING_INPUT");
    expect(waiting.extensions.expires_at).toBe(secondsAfter(REQUESTED_AT, 3600).toISOString());

    const decidedAt = secondsAfter(REQUESTED_AT, 300);
    const answered = expectOk(
      await gatewaySeam.recordResponse(supervisorAnswer(accepted.interaction_id), decidedAt),
    );
    expect(answered.state).toBe("ANSWERED");
    expect(answered.response?.decision).toBe("APPROVE");
    expect(answered.extensions.outcome?.source).toBe("human");

    const later = expectOk(await gatewaySeam.getStatus(accepted.interaction_id, secondsAfter(REQUESTED_AT, 7200)));
    expect(later.state).toBe("ANSWERED");

    const second = await gatewaySeam.recordResponse(
      supervisorAnswer(accepted.interaction_id, { decision: "DECLINE" }),
      secondsAfter(REQUESTED_AT, 360),
    );
    expect(second.ok).toBe(false);

    const [interaction] = gateway.listInteractions() as Interaction<AuthorizeRequest>[];
    const record = expectOk(buildEvidenceRecord(interaction!));
    expect(record.extensions.decision).toBe("APPROVE");
    expect(await digestEvidenceRecord(record)).toMatch(/^[0-9a-f]{64}$/);
  });

  it("declines by default when no one answers before the deadline", async () => {
    const gateway = newGateway();
    const accepted = expectOk(await gateway.requestAuthorization(weekendVisitRequest(), REQUESTED_AT));

    const justBefore = expectOk(await gateway.getStatus(accepted.interaction_id, secondsAfter(REQUESTED_AT, 3599)));
    expect(justBefore.state).toBe("WAITING_INPUT");

    const afterDeadline = secondsAfter(REQUESTED_AT, 3600);
    const expired = expectOk(await gateway.getStatus(accepted.interaction_id, afterDeadline));
    expect(expired.state).toBe("EXPIRED");
    expect(expired.error?.code).toBe("ERR.EXPIRED");
    expect(expired.extensions.outcome).toMatchObject({
      decision: "DECLINE",
      source: "deadline_default",
      decided_by: null,
    });

    const late = await gateway.recordResponse(supervisorAnswer(accepted.interaction_id), afterDeadline);
    expect(late.ok).toBe(false);
    if (!late.ok) expect(late.error.code).toBe("ERR.EXPIRED");

    const [interaction] = gateway.listInteractions() as Interaction<AuthorizeRequest>[];
    expect(expectOk(buildEvidenceRecord(interaction!)).extensions.source).toBe("deadline_default");
  });

  it("refuses a late answer even when no one asked for status first", async () => {
    const gateway = newGateway();
    const accepted = expectOk(await gateway.requestAuthorization(weekendVisitRequest(), REQUESTED_AT));
    const late = await gateway.recordResponse(
      supervisorAnswer(accepted.interaction_id),
      secondsAfter(REQUESTED_AT, 5000),
    );
    expect(late.ok).toBe(false);
    if (!late.ok) expect(late.error.code).toBe("ERR.EXPIRED");
    expect(expectOk(await gateway.getStatus(accepted.interaction_id, secondsAfter(REQUESTED_AT, 5000))).state).toBe(
      "EXPIRED",
    );
  });

  it("refuses a request whose deadline default is APPROVE and stores nothing", async () => {
    const gateway = newGateway();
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
    const result = await gateway.requestAuthorization(approving, REQUESTED_AT);
    expect(result.ok).toBe(false);
    expect(gateway.listInteractions()).toEqual([]);
  });

  it("cancels a waiting request and then refuses an answer", async () => {
    const gateway = newGateway();
    const accepted = expectOk(await gateway.requestAuthorization(weekendVisitRequest(), REQUESTED_AT));
    const cancelled = expectOk(await gateway.cancel(accepted.interaction_id, secondsAfter(REQUESTED_AT, 60)));
    expect(cancelled).toEqual({ success: true, message: "Interaction cancelled", state: "CANCELLED" });
    const answer = await gateway.recordResponse(
      supervisorAnswer(accepted.interaction_id),
      secondsAfter(REQUESTED_AT, 120),
    );
    expect(answer.ok).toBe(false);
    if (!answer.ok) expect(answer.error.code).toBe("ERR.CONFLICT");
    expect((await gateway.cancel(accepted.interaction_id, secondsAfter(REQUESTED_AT, 180))).ok).toBe(false);
  });
});

describe("in-memory gateway, other intents and idempotency", () => {
  it("sends an INFORM that stays SENT and cannot be answered or cancelled", async () => {
    const gateway = newGateway();
    const accepted = expectOk(await gateway.sendInform(informRequest(), REQUESTED_AT));
    expect(accepted.state).toBe("SENT");
    const status = expectOk(await gateway.getStatus(accepted.interaction_id, secondsAfter(REQUESTED_AT, 90_000)));
    expect(status.state).toBe("SENT");
    expect(status.extensions).toEqual({ expires_at: null, outcome: null });
    expect((await gateway.cancel(accepted.interaction_id, REQUESTED_AT)).ok).toBe(false);
  });

  it("sends a COLLECT and records its data", async () => {
    const gateway = newGateway();
    const accepted = expectOk(await gateway.sendCollect(collectRequest(), REQUESTED_AT));
    expect(accepted.state).toBe("WAITING_INPUT");
    const answered = expectOk(
      await gateway.recordResponse(
        {
          interaction_id: accepted.interaction_id,
          responds_to: collectRequest().message_id,
          principal_id: "usr_supervisor_0001",
          data: { adjuster: "dana", note: "Confirmed by phone" },
        },
        secondsAfter(REQUESTED_AT, 60),
      ),
    );
    expect(answered.response?.data).toEqual({ adjuster: "dana", note: "Confirmed by phone" });
  });

  it("returns the original interaction for a repeated message_id inside the window", async () => {
    const gateway = newGateway();
    const first = expectOk(await gateway.requestAuthorization(weekendVisitRequest(), REQUESTED_AT));
    const repeat = expectOk(
      await gateway.requestAuthorization(weekendVisitRequest(), secondsAfter(REQUESTED_AT, 30)),
    );
    expect(repeat).toEqual({ ...first, duplicate: true });
    expect(gateway.listInteractions()).toHaveLength(1);

    const afterWindow = expectOk(
      await gateway.requestAuthorization(weekendVisitRequest(), secondsAfter(REQUESTED_AT, 3600)),
    );
    expect(afterWindow.interaction_id).not.toBe(first.interaction_id);
    expect(afterWindow.duplicate).toBeUndefined();
  });

  it("reports an unknown interaction", async () => {
    const result = await newGateway().getStatus("no-such-interaction", REQUESTED_AT);
    expect(result.ok).toBe(false);
  });

  it("generates UUIDv7 interaction ids by default", async () => {
    const gateway = createInMemoryGateway();
    const accepted = expectOk(await gateway.sendInform(informRequest(), REQUESTED_AT));
    expect(accepted.interaction_id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it("puts the time in the first 48 bits of a UUIDv7", () => {
    const id = uuidVersion7(new Date(0x0193b8a01234), new Uint8Array(10));
    expect(id).toBe("0193b8a0-1234-7000-8000-000000000000");
  });
});
