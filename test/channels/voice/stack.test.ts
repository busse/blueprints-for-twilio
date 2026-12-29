// The voice stack test. It runs the real Worker and its real call object in
// the Workers runtime (Miniflare) against the local Supabase stack: a signed
// incoming call to Harbor Ridge's number, the firm's agent account signed
// in with its own credentials, the conversation core with the rule-based
// model, and a fake Conversation Relay client on the socket. Only the local
// Supabase host may leave the Worker. It checks the greeting's firm name
// read under the agent's session, a confirm and the call's one priced
// receipt, a text and then a call that share the conversation state, a
// handoff, line noise during the greeting, a caller who isn't a
// policyholder, and that no other firm's
// rows, row counts, or audit rows moved.
//
// It needs a seeded local stack and the keys scripts/stack-env.sh reads, so
// it skips itself without them. scripts/run-stack-tests.sh runs it after
// the SMS stack suite.
import { execFileSync } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Miniflare, Response as MiniflareResponse, convertV4MiniflareOptions } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { introduction } from "../../../src/agent/messages";
import { SPOKEN } from "../../../src/channels/voice/spoken-replies";
import {
  incomingCallFields,
  isEnd,
  isReplyEnd,
  nextCallSid,
  openRelaySocket,
  parseTwiml,
  pause,
  postSignedForm,
  spokenText,
} from "./fake-conversation-relay";
import type { OutboundCall } from "./outbound";

const stackAvailable = Boolean(process.env["SUPABASE_URL"] && process.env["SUPABASE_ANON_KEY"] && process.env["SUPABASE_SERVICE_ROLE_KEY"]);

const repositoryRoot = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const bundleDirectory = join(repositoryRoot, ".wrangler/test-voice-stack");

/** One fictional number and fake configuration id per seeded firm, as in the SMS stack suite. */
const twilioOf = (index: number) => ({
  number: `+1555555010${index + 1}`,
  configurationId: `conv_configuration_${String(index + 1).repeat(26)}`,
});
const keySuffixOf = (slug: string) => slug.toUpperCase().replace(/-/g, "_");

type Harness = typeof import("../../stack/harness");

describe.skipIf(!stackAvailable)("phone calls to Harbor Ridge's number, through the real Worker and call object", () => {
  let harness: Harness;
  let miniflare: Miniflare;
  const escaped: string[] = [];
  let harborRidgeId = "";
  let agentUserId = "";
  let phone = "";
  let appointmentId = "";
  let othersBefore: Record<string, unknown> = {};

  const TRACKED_TABLES = [
    "appointments",
    "proposals",
    "handoffs",
    "receipts",
    "audit_log",
    "conversation_states",
    "inbound_events",
    "policyholders",
    "claims",
    "channel_conversations",
    "intelligence_events",
  ] as const;

  const otherFirmsSnapshot = async () => {
    const snapshot: Record<string, unknown> = {};
    for (const firm of harness.plan.firms.filter((candidate) => candidate.slug !== harness.harborRidge.slug)) {
      const firmId = await harness.firmIdOf(firm);
      for (const table of TRACKED_TABLES) {
        const { data, error } = await harness.service.from(table).select("*").eq("firm_id", firmId);
        expect(error, `${table}: ${error?.message}`).toBeNull();
        snapshot[`${firm.slug}/${table}`] = JSON.stringify(((data ?? []) as Record<string, unknown>[]).map((row) => JSON.stringify(row)).sort());
      }
    }
    return snapshot;
  };

  const receiptsFor = async () =>
    ((
      await harness.service
        .from("receipts")
        .select(
          "channel, outcome, recorded_by, tool_calls, message_segments, inbound_message_segments, voice_seconds, orchestrator_characters, memory_generation_characters, memory_recalls, estimated_cost_micro_usd, cost_partial, cost_breakdown",
        )
        .eq("appointment_id", appointmentId)
        .eq("channel", "voice")
        .order("created_at")
    ).data ?? []) as Record<string, unknown>[];

  type StoredState = { appointment_id: string; state: { turns: number; offered_slots: { slot_id: string; starts_at: string }[] } };
  const stateRow = async (): Promise<StoredState | undefined> =>
    (((await harness.service.from("conversation_states").select("appointment_id, state").eq("firm_id", harborRidgeId)).data ?? []) as StoredState[]).find(
      (row) => row.appointment_id === appointmentId,
    );

  /** Row counts in every table a call could touch, audit rows included, for one firm. */
  const firmCounts = async (firmId: string): Promise<Record<string, number>> => {
    const counts: Record<string, number> = {};
    for (const table of TRACKED_TABLES) {
      const { count, error } = await harness.service.from(table).select("*", { count: "exact", head: true }).eq("firm_id", firmId);
      expect(error, `${table}: ${error?.message}`).toBeNull();
      counts[table] = count ?? 0;
    }
    return counts;
  };
  let otherCountsBefore: Record<string, Record<string, number>> = {};

  const SMS_AUTH_TOKEN = "dummy-auth-token-for-local-tests";

  /** A signed Conversation Orchestrator webhook for a text from the suite's policyholder. */
  const postSms = async (text: string, eventId: string) => {
    const body = JSON.stringify({
      eventType: "COMMUNICATION_CREATED",
      data: {
        id: eventId,
        conversationId: `conv_conversation_${phone.slice(1)}_${HARBOR.number.slice(1)}`,
        accountId: `AC${"0".repeat(32)}`,
        configurationId: HARBOR.configurationId,
        author: { address: phone, channel: "SMS", participantId: "conv_participant_customer0001" },
        recipients: [{ address: HARBOR.number, channel: "SMS", participantId: "conv_participant_agent0001" }],
        content: { type: "TEXT", text },
      },
    });
    const url = `https://voice.example.com/webhook?bodySHA256=${createHash("sha256").update(body).digest("hex")}`;
    const signature = createHmac("sha1", SMS_AUTH_TOKEN).update(url).digest("base64");
    const response = await miniflare.dispatchFetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", "x-twilio-signature": signature, "i-twilio-idempotency-token": `token-${eventId}` },
      body,
    });
    await response.arrayBuffer();
    return response;
  };

  const smsCompleted = async (eventId: string) => {
    for (let attempt = 0; attempt < 150; attempt += 1) {
      const { data } = await harness.service.from("inbound_events").select("status").eq("firm_id", harborRidgeId).eq("event_id", eventId).maybeSingle();
      if (data && (data as { status: string }).status === "completed") return;
      await pause(100);
    }
    throw new Error(`event ${eventId} was not completed`);
  };

  const waitForReceipts = async (count: number) => {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if ((await receiptsFor()).length >= count) return;
      await pause(100);
    }
    throw new Error(`fewer than ${count} voice receipts`);
  };

  const HARBOR = twilioOf(0);

  const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  /** The firm's introduction and a space, as a pattern for the start of a reply. */
  const introduced = (firmName: string) => `^${escapeRegExp(introduction(firmName))} `;

  /**
   * Places a call. The fake client speaks as soon as the socket opens, well
   * inside the time the welcome greeting takes, so the first reply of every
   * call here opens with the firm's introduction (src/channels/voice/greeting.ts).
   */
  const call = async (from = phone) => {
    const callSid = nextCallSid();
    const response = await postSignedForm(miniflare, "/twiml", incomingCallFields({ callSid, from, to: HARBOR.number }));
    const parsed = parseTwiml(await response.text());
    const connection = await openRelaySocket(miniflare, parsed.relay["url"] ?? "");
    connection.sendSetup({ callSid, from, to: HARBOR.number, customParameters: parsed.parameters });
    return { callSid, parsed, connection };
  };

  beforeAll(async () => {
    harness = await import("../../stack/harness");
    const { SUPABASE_URL, SUPABASE_ANON_KEY, plan, harborRidge, firstUserWith, firmIdOf, signInClient, membershipIdOf, service } = harness;
    const { resolveSlot } = await import("../../../src/seed/scenario");
    const supabaseHost = new URL(SUPABASE_URL).host;
    const bindings: Record<string, string> = {
      SUPABASE_URL,
      SUPABASE_ANON_KEY,
      APP_BUILD_ID: "stack-test",
      TWILIO_ACCOUNT_SID: `AC${"0".repeat(32)}`,
      TWILIO_AUTH_TOKEN: "dummy-auth-token-for-local-tests",
      TWILIO_API_KEY: `SK${"0".repeat(32)}`,
      TWILIO_API_SECRET: "dummy-api-secret-for-local-tests",
      TAC_ANALYTICS_DISABLED: "true",
      AGENT_MODEL: "scripted",
      ...Object.fromEntries(
        plan.firms.flatMap((firm, index) => {
          const agent = firstUserWith(firm, (user) => user.active && user.role === "agent");
          const suffix = keySuffixOf(firm.slug);
          return [
            [`TWILIO_PHONE_NUMBER_${suffix}`, twilioOf(index).number],
            [`TWILIO_CONVERSATION_CONFIGURATION_ID_${suffix}`, twilioOf(index).configurationId],
            [`AGENT_ACCOUNT_EMAIL_${suffix}`, agent.email],
            [`AGENT_ACCOUNT_PASSWORD_${suffix}`, agent.password],
          ];
        }),
      ),
    };
    execFileSync("npx", ["wrangler", "deploy", "--dry-run", "--config", "test/channels/voice/wrangler.voice-stack.toml", "--outdir", bundleDirectory], {
      cwd: repositoryRoot,
      stdio: "pipe",
      env: { ...process.env, TAC_ANALYTICS_DISABLED: "true", WRANGLER_SEND_METRICS: "false", WRANGLER_HIDE_BANNER: "true" },
    });
    miniflare = new Miniflare(
      convertV4MiniflareOptions({
        modules: true,
        scriptPath: join(bundleDirectory, "stack-worker.js"),
        compatibilityDate: "2026-07-01",
        compatibilityFlags: ["nodejs_compat"],
        bindings,
        durableObjects: { CALL_SESSIONS: { className: "CallSessionObject", useSQLite: true } },
        outboundService: async (request: { method: string; url: string; headers: Headers; arrayBuffer: () => Promise<ArrayBuffer> }) => {
          const url = new URL(request.url);
          if (url.host === supabaseHost) {
            const body = request.method === "GET" || request.method === "HEAD" ? undefined : await request.arrayBuffer();
            const headers = Object.fromEntries([...request.headers.entries()].filter(([name]) => name !== "host" && name !== "content-length"));
            const response = await fetch(request.url, { method: request.method, headers, ...(body ? { body } : {}) });
            const responseHeaders = Object.fromEntries([...response.headers.entries()].filter(([name]) => name !== "content-encoding" && name !== "content-length"));
            const responseBody = response.status === 204 || response.status === 304 ? null : await response.arrayBuffer();
            return new MiniflareResponse(responseBody, { status: response.status, headers: responseHeaders });
          }
          escaped.push(`${request.method} ${request.url}`);
          return new MiniflareResponse("Blocked by the stack test", { status: 599 });
        },
      }),
    );
    await miniflare.ready;

    harborRidgeId = await firmIdOf(harborRidge);
    agentUserId = (await signInClient(firstUserWith(harborRidge, (user) => user.active && user.role === "agent"))).userId;
    const supervisor = (await signInClient(firstUserWith(harborRidge, (user) => user.active && user.role === "supervisor"))).client;
    // A fictional number in 555-0160 to 555-0179 that no Harbor Ridge
    // policyholder has yet, so the suite can run again without a rebuild.
    const used = new Set(((await service.from("policyholders").select("phone").eq("firm_id", harborRidgeId)).data ?? []).map((row) => row.phone as string));
    const free = Array.from({ length: 20 }, (_, index) => `+1291555${String(160 + index).padStart(4, "0")}`).find((candidate) => !used.has(candidate));
    if (!free) throw new Error("no free test phone number. Run npm run test:stack.");
    phone = free;
    const holder = await supervisor.rpc("policyholder_create", {
      p_firm_id: harborRidgeId,
      p_full_name: "Voice Suite Policyholder",
      p_phone: phone,
      p_postal_code: "00011",
      p_messaging_consent: true,
      p_consent_source: "sms_reply",
    });
    expect(holder.error, holder.error?.message).toBeNull();
    const claim = await supervisor.rpc("claim_create", {
      p_firm_id: harborRidgeId,
      p_claim_number: `VC${Date.now().toString().slice(-8)}`,
      p_policyholder_id: holder.data,
      p_line_of_business: "property",
      p_loss_date: new Date(Date.now() - 86_400_000).toISOString().slice(0, 10),
      p_filed_at: new Date().toISOString(),
      p_assigned_adjuster_id: await membershipIdOf(harborRidge, "talia"),
    });
    expect(claim.error, claim.error?.message).toBeNull();
    const candidates = [3, 4, 5, 6, 7, 8, 9].flatMap((day) => ["15:00", "16:00", "14:00"].map((at) => [day, at] as const));
    for (const [day, at] of candidates) {
      const slot = resolveSlot({ day, at, minutes: 60 }, new Date(), harborRidge.timeZone);
      const booked = await supervisor.rpc("appointment_book", { p_claim_id: claim.data, p_kind: "inspection", p_starts_at: slot.startsAt, p_ends_at: slot.endsAt });
      if (!booked.error) {
        appointmentId = booked.data as string;
        break;
      }
    }
    expect(appointmentId).not.toBe("");
    othersBefore = await otherFirmsSnapshot();
    for (const firm of plan.firms.filter((candidate) => candidate.slug !== harborRidge.slug)) {
      const firmId = await firmIdOf(firm);
      otherCountsBefore = { ...otherCountsBefore, [firmId]: await firmCounts(firmId) };
    }
  }, 180_000);

  afterAll(async () => {
    await miniflare?.dispose();
  });

  it("greets with the firm name read under the agent's session, confirms as its agent, and records one priced voice receipt", async () => {
    const firmName = ((await harness.service.from("firms").select("name").eq("id", harborRidgeId).single()).data as { name: string }).name;
    const { callSid, parsed, connection } = await call();
    expect(parsed.relay["welcomeGreeting"]).toBe(SPOKEN.greeting(firmName));
    expect(parsed.relay["welcomeGreetingInterruptible"]).toBe("none");
    const start = connection.received.length;
    connection.sendPrompt("Yes, that works. Please confirm.");
    await connection.waitFor(isReplyEnd, start, 20_000);
    expect(spokenText(connection.received, start)).toMatch(new RegExp(`${introduced(firmName)}Your inspection on .+ is confirmed\\.`));
    await connection.close();
    await waitForReceipts(1);

    const appointment = (await harness.service.from("appointments").select("status").eq("id", appointmentId).single()).data as { status: string };
    expect(appointment.status).toBe("confirmed");
    const [receipt] = await receiptsFor();
    expect(receipt).toMatchObject({
      channel: "voice",
      outcome: "confirmed",
      recorded_by: agentUserId,
      tool_calls: 1,
      message_segments: 0,
      inbound_message_segments: 0,
      memory_generation_characters: null,
      memory_recalls: 0,
      cost_partial: true,
    });
    expect(receipt!["voice_seconds"]).toBeGreaterThanOrEqual(1);
    expect(receipt!["orchestrator_characters"]).toBeGreaterThan(SPOKEN.greeting(firmName).length);
    // Partial for two reasons only: Memory generation and Conversation
    // Intelligence operator characters aren't measured. The two minute
    // lines are priced from the call's length.
    const lines = (receipt!["cost_breakdown"] as { lines: { item: string; status: string; quantity: number | null }[] }).lines;
    expect(lines.filter((line) => line.status === "not_measured" || line.status === "no_price").map((line) => line.item)).toEqual(["memory_generation_characters", "intelligence_operator_characters"]);
    expect(lines.filter((line) => line.item === "voice_inbound_local_minute" || line.item === "conversation_relay_minute")).toEqual([
      expect.objectContaining({ item: "voice_inbound_local_minute", status: "priced", quantity: 1 }),
      expect.objectContaining({ item: "conversation_relay_minute", status: "priced", quantity: 1 }),
    ]);
    expect(receipt!["estimated_cost_micro_usd"]).toBeGreaterThan(0);
    expect(await stateRow()).toMatchObject({ appointment_id: appointmentId, state: { turns: 1 } });
    // The call's Twilio conversation is recorded for Harbor Ridge, with the
    // caller's policyholder and the CallSid, by the agent.
    const conversationId = parsed.relay["conversationId"] ?? "";
    const holderId = ((await harness.service.from("policyholders").select("id").eq("firm_id", harborRidgeId).eq("phone", phone).single()).data as { id: string }).id;
    expect((await harness.service.from("channel_conversations").select("firm_id, channel, policyholder_id, call_sid").eq("conversation_id", conversationId)).data).toEqual([
      { firm_id: harborRidgeId, channel: "voice", policyholder_id: holderId, call_sid: callSid },
    ]);
  }, 60_000);

  it("carries the conversation from a text message into a call: a time offered by text is picked by voice, read back, and booked after a yes", async () => {
    const eventId = `comm_voicestack${Date.now()}`;
    const response = await postSms("Can we move it to another day?", eventId);
    expect(response.status).toBe(200);
    await smsCompleted(eventId);
    const afterText = await stateRow();
    expect(afterText?.state.turns).toBe(2);
    const offered = afterText?.state.offered_slots ?? [];
    expect(offered.length).toBeGreaterThan(0);

    const { connection } = await call();
    const start = connection.received.length;
    connection.sendPrompt("The first one, please.");
    await connection.waitFor(isReplyEnd, start, 20_000);
    // The call never said those times, so it asks before it books.
    expect(spokenText(connection.received, start)).toMatch(new RegExp(`${introduced(harness.harborRidge.name)}That's .+\\. Should I book it\\?`));
    // The caller hears the whole question, then answers.
    connection.sendInterrupt(spokenText(connection.received, start));
    const answered = connection.received.length;
    connection.sendPrompt("Yes, please.");
    await connection.waitFor(isReplyEnd, answered, 20_000);
    expect(spokenText(connection.received, answered)).toMatch(/^Your inspection is now on .+\./);
    await connection.close();
    await waitForReceipts(2);
    const moved = (await harness.service.from("appointments").select("starts_at").eq("id", appointmentId).single()).data as { starts_at: string };
    expect(new Date(moved.starts_at).toISOString()).toBe(new Date(offered[0]!.starts_at).toISOString());
    expect((await stateRow())?.state.turns).toBe(4);
    expect((await receiptsFor()).map((row) => row["outcome"])).toEqual(["confirmed", "rescheduled"]);
  }, 60_000);

  it("records a voice handoff for a person-only question and ends the session", async () => {
    const { connection } = await call();
    const start = connection.received.length;
    connection.sendPrompt("Is the roof damage covered?");
    await connection.waitFor(isEnd, start, 20_000);
    expect(spokenText(connection.received, start)).toBe(`${introduction(harness.harborRidge.name)} ${SPOKEN.handoffPersonOnly(harness.harborRidge.name)}`);
    await connection.close();
    await waitForReceipts(3);
    const handoffs = (await harness.service.from("handoffs").select("reason, topic, channel, created_by").eq("appointment_id", appointmentId)).data ?? [];
    expect(handoffs).toEqual([{ reason: "person_only_topic", topic: "coverage", channel: "voice", created_by: agentUserId }]);
    expect((await receiptsFor()).map((row) => row["outcome"])).toEqual(["confirmed", "rescheduled", "handed_to_person"]);
  }, 60_000);

  it("answers line noise during the greeting with the firm's introduction and the opening question, once a call", async () => {
    const firmName = harness.harborRidge.name;
    const { parsed, connection } = await call();
    expect(parsed.relay["welcomeGreetingInterruptible"]).toBe("none");
    // A phone switching to speakerphone, transcribed as a word, a moment
    // into the greeting.
    const start = connection.received.length;
    connection.sendPrompt("Hello?");
    await connection.waitFor(isReplyEnd, start, 20_000);
    expect(spokenText(connection.received, start)).toMatch(new RegExp(`${introduced(firmName)}I can confirm your inspection on .+, or help you move it\\. Which would you like\\?$`));
    // The next reply doesn't say it again. The same "Hello?" a moment later
    // would be the same answer heard twice, which isn't a turn
    // (src/channels/voice/playback.ts), so the caller says more.
    const next = connection.received.length;
    connection.sendPrompt("Hello, hello?");
    await connection.waitFor(isReplyEnd, next, 20_000);
    expect(spokenText(connection.received, next)).toMatch(/^I can confirm your inspection on .+, or help you move it\. Which would you like\?$/);
    await connection.close();
    // The call's receipt is written once the socket closes. Waiting for it
    // keeps the next test's row counts steady.
    await waitForReceipts(4);
  }, 60_000);

  it("tells a caller who isn't a Harbor Ridge policyholder that a person will follow up, and records one handoff with the number a day", async () => {
    const stranger = "+15555550150";
    const before = await firmCounts(harborRidgeId);
    const { parsed, connection } = await call(stranger);
    const start = connection.received.length;
    connection.sendPrompt("Yes, confirm it.");
    await connection.waitFor(isEnd, start, 20_000);
    expect(spokenText(connection.received, start)).toBe(`${introduction(harness.harborRidge.name)} ${SPOKEN.unknownCaller(harness.harborRidge.name)}`);
    await connection.close();
    await pause(1_000);
    const after = await firmCounts(harborRidgeId);
    // Nothing about appointments, proposals, receipts, or state changed.
    for (const table of ["appointments", "proposals", "receipts", "conversation_states", "policyholders", "claims"] as const) {
      expect(after[table], table).toBe(before[table]);
    }
    // The call's conversation is recorded for Harbor Ridge, with no policyholder.
    expect((await harness.service.from("channel_conversations").select("firm_id, policyholder_id").eq("conversation_id", parsed.relay["conversationId"] ?? "")).data).toEqual([
      { firm_id: harborRidgeId, policyholder_id: null },
    ]);
    // One handoff for the number in the last 24 hours. A run of this suite
    // within a day of the last one finds the earlier row and adds none.
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const rows = (await harness.service.from("handoffs").select("policyholder_id, contact_phone, reason, channel, status, created_by").eq("firm_id", harborRidgeId).eq("contact_phone", stranger).gt("created_at", since)).data ?? [];
    expect(rows).toEqual([{ policyholder_id: null, contact_phone: stranger, reason: "unknown_number", channel: "voice", status: rows[0]?.status ?? "open", created_by: agentUserId }]);
    expect((after["handoffs"] ?? 0) - (before["handoffs"] ?? 0)).toBeLessThanOrEqual(1);

    // A second call from the number adds no second handoff.
    const handoffsBefore = after["handoffs"];
    const { connection: second } = await call(stranger);
    const secondStart = second.received.length;
    second.sendPrompt("Hello?");
    await second.waitFor(isEnd, secondStart, 20_000);
    await second.close();
    await pause(1_000);
    expect((await firmCounts(harborRidgeId))["handoffs"]).toBe(handoffsBefore);
  }, 60_000);

  it("moved nothing in any other firm: the same rows, row counts, and audit rows, and nothing left the Worker but calls to the local stack", async () => {
    expect(await otherFirmsSnapshot()).toEqual(othersBefore);
    for (const [firmId, counts] of Object.entries(otherCountsBefore)) {
      expect(await firmCounts(firmId), firmId).toEqual(counts);
    }
    expect(escaped).toEqual([]);
    const calls = (await (await miniflare.dispatchFetch("https://voice.example.com/test/outbound-calls")).json()) as OutboundCall[];
    expect(calls.every((outbound) => outbound.host === "conversations.twilio.com")).toBe(true);
  });
});
