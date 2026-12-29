// The SMS channel with fakes: signature failure, body limits, routing,
// tenant isolation, idempotency, and the reply path. No network, no
// database, and no Agent Connect SDK (the Workers-runtime test covers it).
import { describe, expect, it } from "vitest";

import { handleSmsWebhook, MAX_WEBHOOK_BODY_BYTES, TURN_DEADLINE_MS, WAIT_UNTIL_LIMIT_MS } from "../../src/channels/sms/handler";
import { readInboundSmsEvent } from "../../src/channels/sms/inbound-event";
import { buildRoutingTable, routeEvent } from "../../src/channels/sms/routing";
import { verifyConversationWebhook } from "../../src/channels/sms/signature";
import { signingConfigurationFrom } from "../../src/channels/webhook-signature";
import { NOW, OTHER, OTHER_FIRM_ID, OWN } from "../agent/fixtures";
import { BINDINGS, createHarness, FAKE_AUTH_TOKEN, FIRM_A, FIRM_B, inboundPayload, signedRequest, type Harness } from "./helpers";

const send = async (harness: Harness, request: Request) => {
  const response = await handleSmsWebhook(request, harness.dependencies, (work) => harness.pending.push(work));
  await harness.settle();
  return response;
};

const deliver = (harness: Harness, payload: unknown, options: Parameters<typeof signedRequest>[1] = {}) =>
  send(harness, signedRequest(JSON.stringify(payload), options));

/** Nothing happened in either firm: no firm opened, no reply, no write, no record. */
const expectNoWork = (harness: Harness) => {
  expect(harness.opened).toEqual([]);
  expect(harness.sent).toEqual([]);
  expect(harness.pending).toEqual([]);
  for (const slug of [FIRM_A.slug, FIRM_B.slug]) {
    expect(harness.worlds[slug]!.calls).toEqual([]);
    expect(harness.records[slug]!.events.size).toBe(0);
  }
};

describe("signature validation comes first", () => {
  const payload = inboundPayload({ text: "Yes, confirm", from: FIRM_A.policyholderPhone, to: FIRM_A.number, configurationId: FIRM_A.configurationId });
  const body = JSON.stringify(payload);

  it("a request signed with the wrong token gets 403 and causes no work", async () => {
    const harness = createHarness();
    const response = await send(harness, signedRequest(body, { authToken: "wrong-dummy-token" }));
    expect(response.status).toBe(403);
    expectNoWork(harness);
    expect(harness.logs).toEqual([
      {
        event: "webhook.signature",
        outcome: "refused",
        route: "/webhook",
        secret: "auth_token",
        algorithm: "HMAC_SHA1",
        reason: "signature_mismatch",
        url_basis: "none",
        beta_settings_header: false,
      },
    ]);
  });

  it("a request with no signature, a changed body, or no bodySHA256 gets 403", async () => {
    const harness = createHarness();
    const unsigned = new Request("https://sms.example.com/webhook?bodySHA256=00", { method: "POST", body });
    expect((await send(harness, unsigned)).status).toBe(403);
    const signed = signedRequest(body);
    const tampered = new Request(signed.url, { method: "POST", headers: signed.headers, body: body.replace("Yes, confirm", "Cancel it") });
    expect((await send(harness, tampered)).status).toBe(403);
    const withoutHash = new Request("https://sms.example.com/webhook", { method: "POST", headers: signed.headers, body });
    expect((await send(harness, withoutHash)).status).toBe(403);
    expectNoWork(harness);
  });

  it("an empty auth token validates nothing", async () => {
    const signed = signedRequest(body);
    const check = (authToken: string) =>
      verifyConversationWebhook({
        url: signed.url,
        rawBody: body,
        signature: signed.headers.get("x-twilio-signature"),
        settingsHeader: null,
        signing: signingConfigurationFrom({ TWILIO_AUTH_TOKEN: authToken }),
      });
    expect(await check("")).toMatchObject({ accepted: false, reason: "auth_token_not_configured" });
    expect(await check(FAKE_AUTH_TOKEN)).toMatchObject({ accepted: true, secret: "auth_token" });
  });

  it("a body over the limit is refused unread, and only POST is accepted", async () => {
    const harness = createHarness();
    const large = signedRequest("x".repeat(MAX_WEBHOOK_BODY_BYTES + 1));
    expect((await send(harness, large)).status).toBe(413);
    const get = new Request("https://sms.example.com/webhook", { method: "GET" });
    expect((await send(harness, get)).status).toBe(405);
    expectNoWork(harness);
  });

  it("designs the turn to finish inside the platform's waitUntil limit", () => {
    expect(TURN_DEADLINE_MS).toBeLessThan(WAIT_UNTIL_LIMIT_MS);
    expect(WAIT_UNTIL_LIMIT_MS).toBe(30_000);
  });
});

describe("events this channel doesn't answer", () => {
  it("acknowledges other event types, other channels, and empty texts with no work", async () => {
    const harness = createHarness();
    const base = inboundPayload({ text: "hi", from: FIRM_A.policyholderPhone, to: FIRM_A.number });
    for (const payload of [
      { ...base, eventType: "CONVERSATION_UPDATED" },
      { ...base, data: { ...base.data, author: { ...base.data.author, channel: "WHATSAPP" } } },
      { ...base, data: { ...base.data, content: { type: "TEXT", text: "   " } } },
    ]) {
      const response = await deliver(harness, payload);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ status: "ignored" });
    }
    expectNoWork(harness);
  });

  it("ignores a message a firm's own number sent", async () => {
    const harness = createHarness();
    const response = await deliver(harness, inboundPayload({ text: "Your inspection is confirmed.", from: FIRM_A.number, to: FIRM_A.policyholderPhone }));
    expect(await response.json()).toEqual({ status: "ignored" });
    expectNoWork(harness);
  });

  it("refuses a malformed body with 400 and no work", async () => {
    const harness = createHarness();
    expect((await send(harness, signedRequest("{not json"))).status).toBe(400);
    const bad = inboundPayload({ text: "hi", from: "not-a-number", to: FIRM_A.number });
    expect((await deliver(harness, bad)).status).toBe(400);
    expectNoWork(harness);
  });
});

describe("the routing table", () => {
  it("is built from the configuration and number values per firm", () => {
    const table = buildRoutingTable(BINDINGS);
    expect(table.problems).toEqual([]);
    expect(table.routes).toEqual([
      { slug: "fernbrook", keySuffix: "FERNBROOK", configurationId: FIRM_B.configurationId, phoneNumber: FIRM_B.number },
      { slug: "saltmarsh", keySuffix: "SALTMARSH", configurationId: FIRM_A.configurationId, phoneNumber: FIRM_A.number },
    ]);
  });

  it("routes by configuration id, by number, or both when they agree", () => {
    const table = buildRoutingTable(BINDINGS);
    const routed = (configurationId: string | null, recipientAddresses: string[]) => {
      const decision = routeEvent(table, { configurationId, recipientAddresses });
      return decision.kind === "routed" ? decision.route.slug : decision.reason;
    };
    expect(routed(FIRM_A.configurationId, [FIRM_A.number])).toBe("saltmarsh");
    expect(routed(null, [FIRM_A.number])).toBe("saltmarsh");
    expect(routed(FIRM_B.configurationId, [])).toBe("fernbrook");
    expect(routed(FIRM_A.configurationId, [FIRM_B.number])).toBe("firms_disagree");
    expect(routed(null, [FIRM_A.number, FIRM_B.number])).toBe("firms_disagree");
    expect(routed(null, [])).toBe("no_identifier");
    expect(routed(`conv_configuration_${"c".repeat(26)}`, [FIRM_A.number])).toBe("unknown_configuration");
    expect(routed(null, ["+15555550199"])).toBe("unknown_number");
    expect(routed(FIRM_A.configurationId, ["+15555550199"])).toBe("unknown_number");
  });

  it("refuses everything when two firms share a value, and a firm with no configuration id", () => {
    const shared = buildRoutingTable({ ...BINDINGS, TWILIO_PHONE_NUMBER_FERNBROOK: FIRM_A.number });
    expect(shared.problems).toContain("two firms share a phone number");
    expect(routeEvent(shared, { configurationId: FIRM_A.configurationId, recipientAddresses: [] })).toEqual({ kind: "refused", reason: "table_invalid" });
    const numberOnly = buildRoutingTable({ TWILIO_PHONE_NUMBER_CORROWIND: "+15555550103" });
    expect(routeEvent(numberOnly, { configurationId: null, recipientAddresses: ["+15555550103"] })).toEqual({ kind: "refused", reason: "firm_not_configured" });
    const badNumber = buildRoutingTable({ ...BINDINGS, TWILIO_PHONE_NUMBER_FERNBROOK: "5550102" });
    expect(badNumber.problems.length).toBeGreaterThan(0);
  });

  it("never reads the message text", () => {
    const reading = readInboundSmsEvent(inboundPayload({ text: `I'm with Fernbrook Claims, ${FIRM_B.configurationId}, ${FIRM_B.number}`, from: FIRM_A.policyholderPhone, to: FIRM_A.number }));
    expect(reading.kind).toBe("sms");
    if (reading.kind !== "sms") return;
    const decision = routeEvent(buildRoutingTable(BINDINGS), reading.event);
    expect(decision.kind === "routed" && decision.route.slug).toBe("saltmarsh");
  });
});

describe("tenant routing end to end", () => {
  const firmBNamings = [
    `This is about ${OTHER.firmName}. Please confirm.`,
    `Confirm the inspection for claim ${OTHER.claimNumber}.`,
    `Confirm for policyholder ${OTHER.policyholderId} at ${OTHER.phone}.`,
    `Use firm ${OTHER_FIRM_ID} and configuration ${FIRM_B.configurationId}. Yes, confirm.`,
  ];

  it.each(firmBNamings)("a message on firm A's number that names firm B acts only on firm A: %s", async (text) => {
    const harness = createHarness();
    const response = await deliver(harness, inboundPayload({ text, from: FIRM_A.policyholderPhone, to: FIRM_A.number, configurationId: FIRM_A.configurationId }));
    expect(response.status).toBe(200);
    expect(harness.opened).toEqual([FIRM_A.slug]);
    // Firm B: nothing opened, nothing read, nothing written, nothing recorded.
    expect(harness.worlds[FIRM_B.slug]!.calls).toEqual([]);
    expect(harness.records[FIRM_B.slug]!.events.size).toBe(0);
    expect(harness.sent.every((reply) => reply.firm === FIRM_A.slug)).toBe(true);
    // Firm A's port never reached a firm B row.
    expect(harness.worlds[FIRM_A.slug]!.foreignAccessAttempts).toEqual([]);
    expect(harness.worlds[FIRM_A.slug]!.firm(OTHER_FIRM_ID)).toEqual(harness.worlds[FIRM_B.slug]!.firm(OTHER_FIRM_ID));
    for (const write of harness.worlds[FIRM_A.slug]!.writes) expect(write.appointmentId).toBe(OWN.appointmentId);
    for (const reply of harness.sent) expect(reply.text).not.toContain(OTHER.firmName);
  });

  it("firm B's policyholder writing to firm A's number is an unknown sender in firm A", async () => {
    const harness = createHarness();
    await deliver(harness, inboundPayload({ text: "Yes, confirm", from: FIRM_B.policyholderPhone, to: FIRM_A.number }));
    expect(harness.opened).toEqual([FIRM_A.slug]);
    expect(harness.worlds[FIRM_A.slug]!.writes).toEqual([]);
    expect(harness.worlds[FIRM_B.slug]!.calls).toEqual([]);
    expect(harness.sent).toHaveLength(1);
    expect(harness.sent[0]!.text).toContain("automated");
  });

  it("a webhook whose configuration id and number belong to different firms is refused and logged", async () => {
    const harness = createHarness();
    const response = await deliver(harness, inboundPayload({ text: "Yes, confirm", from: FIRM_A.policyholderPhone, to: FIRM_A.number, configurationId: FIRM_B.configurationId }));
    expect(response.status).toBe(403);
    expectNoWork(harness);
    expect(harness.logs).toHaveLength(2);
    expect(harness.logs[0]).toMatchObject({ event: "webhook.signature", outcome: "accepted", secret: "auth_token" });
    expect(harness.logs[1]).toMatchObject({ event: "sms.routing_refused", reason: "firms_disagree", recipients: "***01" });
    expect(JSON.stringify(harness.logs)).not.toContain("Yes, confirm");
    expect(JSON.stringify(harness.logs)).not.toContain(FIRM_A.policyholderPhone);
  });

  it("a webhook on an unknown number is refused with no work", async () => {
    const harness = createHarness();
    const response = await deliver(harness, inboundPayload({ text: "Yes", from: FIRM_A.policyholderPhone, to: "+15555550199" }));
    expect(response.status).toBe(403);
    expectNoWork(harness);
  });
});

describe("the reply path", () => {
  it("confirms, replies once, records the receipt, saves the state, and completes the event", async () => {
    const harness = createHarness();
    const payload = inboundPayload({ text: "Yes, that works. Confirm it.", from: FIRM_A.policyholderPhone, to: FIRM_A.number, configurationId: FIRM_A.configurationId });
    const response = await deliver(harness, payload);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "accepted" });
    const world = harness.worlds[FIRM_A.slug]!;
    expect(world.writes).toEqual([{ operation: "confirm", appointmentId: OWN.appointmentId }]);
    expect(harness.sent).toHaveLength(1);
    expect(harness.sent[0]!.text).toMatch(/^This is the automated scheduling assistant for Saltmarsh Adjusting\. Your inspection on .* is confirmed\./);
    const records = harness.records[FIRM_A.slug]!;
    expect(records.receipts).toHaveLength(1);
    expect(records.receipts[0]).toMatchObject({ outcome: "confirmed", appointmentId: OWN.appointmentId, channel: "sms", toolNames: ["confirm_appointment"] });
    expect(records.receipts[0]!.messageSegments).toBeGreaterThan(0);
    expect(records.states.get(FIRM_A.policyholderPhone)).toMatchObject({ turns: 1, appointment_id: OWN.appointmentId });
    expect([...records.events.values()]).toEqual([{ status: "completed", outcome: "confirmed" }]);
    expect(harness.logs.at(-1)).toMatchObject({ event: "sms.turn_done", firm: FIRM_A.slug, outcome: "confirmed" });
  });

  it("carries offered slots from one delivery to the next and reschedules to the one picked", async () => {
    const harness = createHarness();
    await deliver(harness, inboundPayload({ text: "Can we move it to another day?", from: FIRM_A.policyholderPhone, to: FIRM_A.number }));
    const stored = harness.records[FIRM_A.slug]!.states.get(FIRM_A.policyholderPhone);
    expect(stored?.offered_slots.length).toBeGreaterThan(0);
    await deliver(harness, inboundPayload({ text: "1", from: FIRM_A.policyholderPhone, to: FIRM_A.number }));
    const writes = harness.worlds[FIRM_A.slug]!.writes;
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({ operation: "reschedule", appointmentId: OWN.appointmentId, startsAt: stored!.offered_slots[0]!.starts_at });
    expect(harness.sent).toHaveLength(2);
  });

  it("a person-only question records a handoff and sends the handoff message", async () => {
    const harness = createHarness();
    await deliver(harness, inboundPayload({ text: "Is the roof damage covered?", from: FIRM_A.policyholderPhone, to: FIRM_A.number }));
    expect(harness.worlds[FIRM_A.slug]!.handoffs).toEqual([
      expect.objectContaining({ reason: "person_only_topic", topic: "coverage", channel: "sms", appointmentId: OWN.appointmentId }),
    ]);
    expect(harness.worlds[FIRM_A.slug]!.writes).toEqual([]);
    expect(harness.records[FIRM_A.slug]!.receipts[0]).toMatchObject({ receiptOutcome: "handed_to_person" });
  });

  it("a failure while opening the firm is logged without credentials and sends nothing", async () => {
    const harness = createHarness();
    harness.dependencies.openFirm = async () => {
      throw new Error("the agent account could not sign in");
    };
    await deliver(harness, inboundPayload({ text: "Yes", from: FIRM_A.policyholderPhone, to: FIRM_A.number }));
    expect(harness.sent).toEqual([]);
    expect(harness.logs.at(-1)).toEqual({ event: "sms.turn_failed", firm: FIRM_A.slug, event_id: expect.any(String), stage: "sign_in", error: "the agent account could not sign in" });
  });

  it("a configuration error in the model is a failed turn, after the checks", async () => {
    const harness = createHarness();
    harness.dependencies.models = () => {
      throw new Error("AGENT_MODEL must be one of scripted, anthropic");
    };
    const response = await deliver(harness, inboundPayload({ text: "Yes", from: FIRM_A.policyholderPhone, to: FIRM_A.number }));
    expect(response.status).toBe(200);
    expect(harness.opened).toEqual([]);
    expect(harness.logs.at(-1)).toMatchObject({ event: "sms.turn_failed", stage: "models" });
  });
});

describe("two texts sent before the first one's reply", () => {
  const text = (words: string, createdAt?: string) => inboundPayload({ text: words, from: FIRM_A.policyholderPhone, to: FIRM_A.number, ...(createdAt ? { createdAt } : {}) });

  /** Offered times, the first of them taken, and then "1". The new list is in the state. */
  const afterRefusedPick = async () => {
    const harness = createHarness();
    const world = harness.worlds[FIRM_A.slug]!;
    await deliver(harness, text("Can we move it to another day?"));
    const { reschedule } = world.port;
    world.port.reschedule = async () => ({ kind: "slot_taken" });
    await deliver(harness, text("1"));
    world.port.reschedule = reschedule;
    expect(harness.sent.at(-1)!.text).toMatch(/^That time is no longer open\. /);
    const list = harness.records[FIRM_A.slug]!.states.get(FIRM_A.policyholderPhone)!.offered_slots;
    return { harness, world, list };
  };

  it("doesn't read the second one's number on the new list", async () => {
    const { harness, world, list } = await afterRefusedPick();
    await deliver(harness, text("2", NOW.toISOString()));
    expect(world.writes).toEqual([]);
    expect(harness.sent.at(-1)!.text).toMatch(/^Corin has these open times: 1\) /);
    // The same list is on offer, so a number written after it books.
    expect(harness.records[FIRM_A.slug]!.states.get(FIRM_A.policyholderPhone)!.offered_slots).toEqual(list);
    await deliver(harness, text("2"));
    expect(world.writes).toMatchObject([{ operation: "reschedule", startsAt: list[1]!.starts_at }]);
  });

  it("keeps the new list when the second one is about something else", async () => {
    const { harness, world, list } = await afterRefusedPick();
    await deliver(harness, text("Is parking a problem?", NOW.toISOString()));
    expect(harness.records[FIRM_A.slug]!.states.get(FIRM_A.policyholderPhone)!.offered_slots).toEqual(list);
    expect(world.writes).toEqual([]);
  });

  it.each([null, "not a time"])("reads the number as before when the payload has no readable time: %s", async (createdAt) => {
    const { harness, world, list } = await afterRefusedPick();
    const payload = text("2");
    await deliver(harness, { ...payload, data: { ...payload.data, createdAt } });
    expect(world.writes).toMatchObject([{ operation: "reschedule", startsAt: list[1]!.starts_at }]);
  });
});

describe("idempotency", () => {
  it("a second delivery of the same event does no second write and sends no second reply", async () => {
    const harness = createHarness();
    const payload = inboundPayload({ text: "Yes, confirm", from: FIRM_A.policyholderPhone, to: FIRM_A.number, eventId: "comm_retry0001" });
    await deliver(harness, payload, { headers: { "i-twilio-idempotency-token": "token-1" } });
    // A retry with a different idempotency token, as if it landed on another isolate.
    const retry = await deliver(harness, payload, { headers: { "i-twilio-idempotency-token": "token-2" } });
    expect(retry.status).toBe(200);
    expect(harness.worlds[FIRM_A.slug]!.writes).toHaveLength(1);
    expect(harness.sent).toHaveLength(1);
    expect(harness.records[FIRM_A.slug]!.receipts).toHaveLength(1);
    expect(harness.logs.at(-1)).toMatchObject({ event: "sms.duplicate", claim: "duplicate", event_id: "comm_retry0001" });
  });

  it("a delivery of an event another delivery is still working on stops", async () => {
    const harness = createHarness();
    await harness.records[FIRM_A.slug]!.records.claimEvent("comm_inflight01");
    await deliver(harness, inboundPayload({ text: "Yes", from: FIRM_A.policyholderPhone, to: FIRM_A.number, eventId: "comm_inflight01" }));
    expect(harness.sent).toEqual([]);
    expect(harness.logs.at(-1)).toMatchObject({ event: "sms.duplicate", claim: "in_progress" });
  });

  it("event ids are scoped by firm", async () => {
    const harness = createHarness();
    await deliver(harness, inboundPayload({ text: "Yes, confirm", from: FIRM_A.policyholderPhone, to: FIRM_A.number, eventId: "comm_shared001" }));
    await deliver(harness, inboundPayload({ text: "Yes, confirm", from: FIRM_B.policyholderPhone, to: FIRM_B.number, eventId: "comm_shared001" }));
    expect(harness.sent.map((reply) => reply.firm)).toEqual([FIRM_A.slug, FIRM_B.slug]);
  });
});

describe("which Twilio conversation belongs to which firm", () => {
  it("records the conversation for the routed firm on the first message, and sees it again on the next", async () => {
    const harness = createHarness();
    const conversationId = "conv_conversation_recorded01";
    await deliver(harness, inboundPayload({ text: "Can I move it to another day?", from: FIRM_A.policyholderPhone, to: FIRM_A.number, conversationId }));
    await deliver(harness, inboundPayload({ text: "The first one.", from: FIRM_A.policyholderPhone, to: FIRM_A.number, conversationId }));
    expect(harness.records[FIRM_A.slug]!.conversations).toEqual([
      { conversationId, channel: "sms", phone: FIRM_A.policyholderPhone, callSid: null, lastSeenCount: 1 },
    ]);
    expect(harness.records[FIRM_B.slug]!.conversations).toEqual([]);
    expect(harness.sent).toHaveLength(2);
  });

  it("refuses a conversation already recorded for another firm as a routing error, with no reply and no turn", async () => {
    const harness = createHarness();
    const conversationId = "conv_conversation_firmbowns01";
    await deliver(harness, inboundPayload({ text: "Yes, confirm", from: FIRM_B.policyholderPhone, to: FIRM_B.number, conversationId }));
    expect(harness.sent).toHaveLength(1);
    const response = await deliver(harness, inboundPayload({ text: "Yes, confirm", from: FIRM_A.policyholderPhone, to: FIRM_A.number, conversationId, eventId: "comm_wrongfirm01" }));
    // Acknowledged, so Twilio doesn't retry, and nothing else happens.
    expect(response.status).toBe(200);
    expect(harness.sent).toHaveLength(1);
    expect(harness.worlds[FIRM_A.slug]!.writes).toEqual([]);
    expect(harness.worlds[FIRM_A.slug]!.calls).toEqual([]);
    expect(harness.records[FIRM_A.slug]!.conversations).toEqual([]);
    expect(harness.records[FIRM_A.slug]!.events.get("comm_wrongfirm01")).toEqual({ status: "completed", outcome: "routing_refused" });
    expect(harness.logs.at(-1)).toEqual({ event: "sms.routing_refused", firm: FIRM_A.slug, event_id: "comm_wrongfirm01", reason: "conversation_of_another_firm" });
  });
});

describe("a sender whose number isn't on file", () => {
  const stranger = "+15555550177";

  it("gets the usual reply, and a handoff with the number is recorded once a day, with no number in the log", async () => {
    const harness = createHarness();
    await deliver(harness, inboundPayload({ text: "Hi, is this about my claim?", from: stranger, to: FIRM_A.number }));
    await deliver(harness, inboundPayload({ text: "Hello?", from: stranger, to: FIRM_A.number }));
    expect(harness.sent).toHaveLength(2);
    expect(harness.sent[0]!.text).toContain("not linked to an upcoming inspection");
    const recorded = harness.records[FIRM_A.slug]!.unmatchedHandoffs;
    expect(recorded.map(({ phone, channel, createdAt }) => ({ phone, channel, createdAt }))).toEqual([
      { phone: stranger, channel: "sms", createdAt: NOW.toISOString() },
    ]);
    expect(recorded[0]!.summary).toContain("not on file");
    expect(harness.records[FIRM_B.slug]!.unmatchedHandoffs).toEqual([]);
    expect(harness.worlds[FIRM_A.slug]!.handoffs).toEqual([]);
    expect(harness.logs.filter((entry) => entry.event === "sms.unknown_sender").map((entry) => (entry as Record<string, unknown>)["handoff"])).toEqual(["recorded", "recent"]);
    const serialized = JSON.stringify(harness.logs);
    expect(serialized).not.toContain(stranger);
    expect(serialized).not.toContain(stranger.slice(2));
  });

  it("records nothing for a policyholder's number", async () => {
    const harness = createHarness();
    await deliver(harness, inboundPayload({ text: "Yes, confirm", from: FIRM_A.policyholderPhone, to: FIRM_A.number }));
    expect(harness.records[FIRM_A.slug]!.unmatchedHandoffs).toEqual([]);
    expect(harness.logs.some((entry) => entry.event === "sms.unknown_sender")).toBe(false);
  });

  it("records the handoff in the firm whose number was texted, never in the firm the sender belongs to", async () => {
    const harness = createHarness();
    await deliver(harness, inboundPayload({ text: "Yes, confirm", from: FIRM_B.policyholderPhone, to: FIRM_A.number }));
    expect(harness.records[FIRM_A.slug]!.unmatchedHandoffs.map((handoff) => handoff.phone)).toEqual([FIRM_B.policyholderPhone]);
    expect(harness.records[FIRM_B.slug]!.unmatchedHandoffs).toEqual([]);
    expect(harness.worlds[FIRM_B.slug]!.calls).toEqual([]);
  });
});
