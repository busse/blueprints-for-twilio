// The SMS stack suite. It runs the real Worker in the Workers runtime
// (Miniflare) against the local Supabase stack: signed Twilio Conversation
// Orchestrator webhooks in, the routed firm's agent account signed in with
// its own credentials, the conversation core with the rule-based model, and
// replies out through the Agent Connect SDK to a fake Conversation
// Orchestrator inside the Worker. Only the local Supabase host may leave the
// Worker. It checks a confirm, a reschedule within policy, a proposal, a
// handoff, receipts, and a duplicate delivery, and compares the other
// firms' rows before and after to show nothing moved there.
//
// It mutates Harbor Ridge, so it runs after the agent suite. It creates its
// own policyholder, claim, and appointment.
import { execFileSync } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Miniflare, Response as MiniflareResponse, convertV4MiniflareOptions } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { resolveSlot } from "../../src/seed/scenario";
import { SUPABASE_ANON_KEY, SUPABASE_URL, blueHeron, firmIdOf, firstUserWith, harborRidge, membershipIdOf, plan, service, signInClient } from "./harness";

const repositoryRoot = join(dirname(fileURLToPath(import.meta.url)), "../..");
const bundleDirectory = join(repositoryRoot, ".wrangler/test-sms-stack");
const supabaseHost = new URL(SUPABASE_URL).host;

const FAKE_AUTH_TOKEN = "dummy-auth-token-for-local-tests";
const ORIGIN = "https://sms.example.com";

/** One fictional number and fake configuration id per seeded firm. */
const twilioOf = (index: number) => ({
  number: `+1555555010${index + 1}`,
  configurationId: `conv_configuration_${String(index + 1).repeat(26)}`,
});
const keySuffixOf = (slug: string) => slug.toUpperCase().replace(/-/g, "_");

const bindings: Record<string, string> = {
  SUPABASE_URL,
  SUPABASE_ANON_KEY,
  APP_BUILD_ID: "stack-test",
  TWILIO_ACCOUNT_SID: `AC${"0".repeat(32)}`,
  TWILIO_AUTH_TOKEN: FAKE_AUTH_TOKEN,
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

const HARBOR = twilioOf(0);
const BLUE = twilioOf(1);

let miniflare: Miniflare;
const escaped: string[] = [];
let harborRidgeId = "";
let agentUserId = "";
let phone = "";
let appointmentId = "";
let claimNumber = "";

type OutboundCall = { method: string; host: string; path: string; requestBody: string | null };

const sentReplies = async (): Promise<string[]> => {
  const calls = (await (await miniflare.dispatchFetch("http://localhost/test/outbound-calls")).json()) as OutboundCall[];
  return calls
    .filter((call) => call.method === "POST" && call.path.endsWith("/Actions"))
    .map((call) => (JSON.parse(call.requestBody ?? "{}") as { payload: { content: { text: string } } }).payload.content.text);
};

let eventCounter = 0;

const payloadFor = (text: string, options: { to?: string; configurationId?: string | null; eventId?: string; from?: string; createdAt?: string } = {}) => {
  eventCounter += 1;
  const from = options.from ?? phone;
  const to = options.to ?? HARBOR.number;
  return {
    eventType: "COMMUNICATION_CREATED",
    data: {
      id: options.eventId ?? `comm_stack${Date.now()}${eventCounter}`,
      conversationId: `conv_conversation_${from.slice(1)}_${to.slice(1)}`,
      accountId: `AC${"0".repeat(32)}`,
      ...(options.configurationId === null ? {} : { configurationId: options.configurationId ?? HARBOR.configurationId }),
      author: { address: from, channel: "SMS", participantId: "conv_participant_customer0001" },
      recipients: [{ address: to, channel: "SMS", participantId: "conv_participant_agent0001" }],
      content: { type: "TEXT", text },
      ...(options.createdAt ? { createdAt: options.createdAt } : {}),
    },
  };
};

/** Each delivery gets its own idempotency token, as Twilio gives each event one. */
const post = async (payload: ReturnType<typeof payloadFor>, token = `token-${payload.data.id}`) => {
  const body = JSON.stringify(payload);
  const url = `${ORIGIN}/webhook?bodySHA256=${createHash("sha256").update(body).digest("hex")}`;
  const signature = createHmac("sha1", FAKE_AUTH_TOKEN).update(url).digest("base64");
  const response = await miniflare.dispatchFetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", "x-twilio-signature": signature, "i-twilio-idempotency-token": token },
    body,
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
};

/** Waits until the event is completed in the database, after the Worker's waitUntil work. */
const completed = async (eventId: string): Promise<string> => {
  for (let attempt = 0; attempt < 150; attempt += 1) {
    const { data } = await service.from("inbound_events").select("status, outcome").eq("firm_id", harborRidgeId).eq("event_id", eventId).maybeSingle();
    if (data && (data as { status: string }).status === "completed") return (data as { outcome: string }).outcome;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`event ${eventId} was not completed`);
};

const turn = async (text: string, eventId = `comm_stack${Date.now()}${(eventCounter += 1)}`, createdAt?: string) => {
  const response = await post(payloadFor(text, { eventId, ...(createdAt ? { createdAt } : {}) }));
  expect(response).toEqual({ status: 200, body: { status: "accepted" } });
  return completed(eventId);
};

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

/** Every row in every table a turn could touch, for every firm but Harbor Ridge. */
const otherFirmsSnapshot = async () => {
  const snapshot: Record<string, unknown> = {};
  for (const firm of plan.firms.filter((candidate) => candidate.slug !== harborRidge.slug)) {
    const firmId = await firmIdOf(firm);
    for (const table of TRACKED_TABLES) {
      const { data, error } = await service.from(table).select("*").eq("firm_id", firmId);
      expect(error, `${table}: ${error?.message}`).toBeNull();
      snapshot[`${firm.slug}/${table}`] = JSON.stringify(
        ((data ?? []) as Record<string, unknown>[]).map((row) => JSON.stringify(row)).sort(),
      );
    }
  }
  return snapshot;
};

const countFor = async (table: string, column: string, value: string): Promise<number> => {
  const { count, error } = await service.from(table).select("*", { count: "exact", head: true }).eq(column, value);
  expect(error).toBeNull();
  return count ?? 0;
};

let othersBefore: Record<string, unknown> = {};

beforeAll(async () => {
  execFileSync("npx", ["wrangler", "deploy", "--dry-run", "--config", "test/workerd/wrangler.stack.toml", "--outdir", bundleDirectory], {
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
      // Only the local Supabase stack may be reached. Anything else is recorded and refused.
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

  // A fictional number in 555-0140 to 555-0159 that no Harbor Ridge
  // policyholder has yet, so the suite can run again without a rebuild.
  const used = new Set(((await service.from("policyholders").select("phone").eq("firm_id", harborRidgeId)).data ?? []).map((row) => row.phone as string));
  const free = Array.from({ length: 20 }, (_, index) => `+1291555${String(140 + index).padStart(4, "0")}`).find((candidate) => !used.has(candidate));
  if (!free) throw new Error("no free test phone number. Run npm run test:stack.");
  phone = free;
  const holder = await supervisor.rpc("policyholder_create", {
    p_firm_id: harborRidgeId,
    p_full_name: "Text Suite Policyholder",
    p_phone: phone,
    p_postal_code: "00011",
    p_messaging_consent: true,
    p_consent_source: "sms_reply",
  });
  expect(holder.error, holder.error?.message).toBeNull();
  claimNumber = `TX${Date.now().toString().slice(-8)}`;
  const claim = await supervisor.rpc("claim_create", {
    p_firm_id: harborRidgeId,
    p_claim_number: claimNumber,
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
}, 180_000);

afterAll(async () => {
  await miniflare?.dispose();
});

const appointment = async () =>
  (await service.from("appointments").select("status, starts_at").eq("id", appointmentId).single()).data as { status: string; starts_at: string };

const lastAudit = async () =>
  ((await service.from("audit_log").select("action, actor_id").eq("entity_id", appointmentId).order("id", { ascending: false }).limit(1)).data ?? [])[0];

describe("text messages to Harbor Ridge's number, through the real Worker", () => {
  let confirmEventId = "";

  it("confirms the visit as Harbor Ridge's agent, replies once, and records a receipt", async () => {
    confirmEventId = `comm_stackconfirm${Date.now()}`;
    expect(await turn("Yes, that works. Please confirm.", confirmEventId)).toBe("confirmed");
    expect((await appointment()).status).toBe("confirmed");
    expect(await lastAudit()).toEqual({ action: "appointment.confirmed", actor_id: agentUserId });
    const replies = await sentReplies();
    expect(replies).toHaveLength(1);
    expect(replies[0]).toMatch(/^This is the automated scheduling assistant for Harbor Ridge Adjusting\. Your inspection on .* is confirmed\./);
    const receipts = (await service.from("receipts").select("outcome, recorded_by, tool_calls, message_segments, model_name").eq("appointment_id", appointmentId)).data ?? [];
    expect(receipts).toEqual([{ outcome: "confirmed", recorded_by: agentUserId, tool_calls: 1, message_segments: expect.any(Number), model_name: "rule-based-model" }]);
  }, 60_000);

  it("ignores a second delivery of the same event: no write, no reply, no receipt", async () => {
    const auditBefore = await countFor("audit_log", "firm_id", harborRidgeId);
    const response = await post(payloadFor("Yes, that works. Please confirm.", { eventId: confirmEventId }), "stack-token-retry");
    expect(response.status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(await sentReplies()).toHaveLength(1);
    expect(await countFor("receipts", "appointment_id", appointmentId)).toBe(1);
    expect(await countFor("audit_log", "firm_id", harborRidgeId)).toBe(auditBefore);
  }, 60_000);

  type StoredRow = {
    state: {
      offered_slots: { slot_id: string; starts_at: string }[];
      turns_without_action: number;
      completed_actions: { kind: string; at: string; starts_ats?: string[]; to_starts_at?: string }[];
    };
    appointment_id: string;
  };
  const storedState = async (): Promise<StoredRow | undefined> =>
    ((await service.from("conversation_states").select("state, appointment_id").eq("firm_id", harborRidgeId)).data as StoredRow[] | null ?? []).find(
      (row) => row.appointment_id === appointmentId,
    );

  it("offers slots, carries them and the actions taken in the database, and reschedules to the one picked within policy", async () => {
    expect(await turn("Can we move it to another day?")).toBe("clarifying");
    const mine = await storedState();
    expect(mine?.state.offered_slots.length).toBeGreaterThan(0);
    // The turn listed times and did nothing else, so it counts as a turn without an action.
    expect(mine?.state.turns_without_action).toBe(1);
    expect(mine?.state.completed_actions.map((action) => action.kind)).toEqual(["confirmed", "slots_listed"]);
    const first = mine!.state.offered_slots[0]!;
    expect(await turn("1")).toBe("rescheduled");
    expect(new Date((await appointment()).starts_at).toISOString()).toBe(first.starts_at);
    expect(await lastAudit()).toEqual({ action: "appointment.rescheduled", actor_id: agentUserId });
    expect((await sentReplies()).at(-1)).toMatch(/^Your inspection is now /);
    // The next text message loads what the assistant already did, as a call keeps it in memory.
    const after = await storedState();
    expect(after?.state.turns_without_action).toBe(0);
    expect(after?.state.completed_actions.map((action) => action.kind)).toEqual(["confirmed", "slots_listed", "rescheduled"]);
    expect(after?.state.completed_actions.at(-1)?.to_starts_at).toBe(first.starts_at);
  }, 60_000);

  it("records the turn's measured usage on each receipt, and leaves Conversation Intelligence unmeasured", async () => {
    const rows = (await service
      .from("receipts")
      .select("cache_read_input_tokens, cache_write_input_tokens, transcription_seconds, intelligence_operator_characters, model_calls, model_ms, tool_ms, first_token_ms, cost_partial")
      .eq("appointment_id", appointmentId)).data ?? [];
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      // The rule-based model uses no tokens, so no cache either.
      expect(row).toMatchObject({ cache_read_input_tokens: 0, cache_write_input_tokens: 0, transcription_seconds: 0, intelligence_operator_characters: null, first_token_ms: null, cost_partial: true });
      expect(row.model_calls).toEqual(expect.any(Number));
      expect(row.model_ms).toEqual(expect.any(Number));
      expect(row.tool_ms).toEqual(expect.any(Number));
    }
  }, 30_000);

  it("files a proposal for a cancellation, and the appointment stays as it was", async () => {
    const before = await appointment();
    expect(await turn("Please cancel the inspection.")).toBe("proposal_filed");
    const proposal = (await service.from("proposals").select("status, change, created_by").eq("appointment_id", appointmentId).single()).data;
    expect(proposal).toEqual({ status: "pending", change: "cancel", created_by: agentUserId });
    expect(await appointment()).toEqual(before);
  }, 60_000);

  it("records a handoff for a person-only question, and changes nothing else", async () => {
    const before = await appointment();
    expect(await turn("Is the roof damage covered?")).toBe("handed_off");
    const handoffs = (await service.from("handoffs").select("reason, topic, channel, status, created_by, appointment_id").eq("appointment_id", appointmentId)).data ?? [];
    expect(handoffs).toEqual([{ reason: "person_only_topic", topic: "coverage", channel: "sms", status: "open", created_by: agentUserId, appointment_id: appointmentId }]);
    expect(await appointment()).toEqual(before);
    const outcomes = ((await service.from("receipts").select("outcome").eq("appointment_id", appointmentId).order("created_at")).data ?? []).map((row) => row.outcome);
    expect(outcomes).toEqual(["confirmed", "no_action", "rescheduled", "proposal_created", "handed_to_person"]);
  }, 60_000);

  it("a message on Harbor Ridge's number naming Blue Heron's claim acts only on Harbor Ridge", async () => {
    const blueClaim = ((await service.from("claims").select("claim_number").eq("firm_id", await firmIdOf(blueHeron)).limit(1).single()).data as { claim_number: string }).claim_number;
    const outcome = await turn(`This is about ${blueHeron.name} claim ${blueClaim}. Yes, confirm it.`);
    expect(["no_action", "clarifying", "handed_off", "confirmed"]).toContain(outcome);
    expect(await otherFirmsSnapshot()).toEqual(othersBefore);
  }, 60_000);

  it("recorded the texts' Twilio conversation for Harbor Ridge, with the sender's policyholder, once", async () => {
    const conversationId = payloadFor("").data.conversationId;
    const rows = (await service.from("channel_conversations").select("firm_id, channel, policyholder_id, call_sid").eq("conversation_id", conversationId)).data ?? [];
    const holderId = ((await service.from("policyholders").select("id").eq("firm_id", harborRidgeId).eq("phone", phone).single()).data as { id: string }).id;
    expect(rows).toEqual([{ firm_id: harborRidgeId, channel: "sms", policyholder_id: holderId, call_sid: null }]);
  }, 30_000);

  it("records a handoff with the number for a sender who isn't on file, at most once a day", async () => {
    const stranger = "+15555550151";
    const first = `comm_stackstranger${Date.now()}`;
    expect((await post(payloadFor("Hello, is this the claims office?", { from: stranger, eventId: first }))).status).toBe(200);
    expect(await completed(first)).toBe("no_action");
    const second = `${first}b`;
    expect((await post(payloadFor("Hello?", { from: stranger, eventId: second }))).status).toBe(200);
    expect(await completed(second)).toBe("no_action");
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const rows = (await service.from("handoffs").select("policyholder_id, contact_phone, reason, channel, created_by").eq("firm_id", harborRidgeId).eq("contact_phone", stranger).gt("created_at", since)).data ?? [];
    expect(rows).toEqual([{ policyholder_id: null, contact_phone: stranger, reason: "unknown_number", channel: "sms", created_by: agentUserId }]);
    expect((await sentReplies()).at(-1)).toMatch(/not linked to an upcoming inspection/);
  }, 60_000);

  it("refuses a webhook whose configuration belongs to Blue Heron but arrived on Harbor Ridge's number", async () => {
    const eventId = `comm_stackmixed${Date.now()}`;
    const response = await post(payloadFor("Yes, confirm", { eventId, configurationId: BLUE.configurationId }));
    expect(response.status).toBe(403);
    expect(await countFor("inbound_events", "event_id", eventId)).toBe(0);
  }, 30_000);

  it("doesn't read a number on a list that was sent after the text was written", async () => {
    const written = new Date(Date.now() - 1_000).toISOString();
    expect(await turn("Can we move it to another day?")).toBe("clarifying");
    const listed = (await storedState())?.state.offered_slots;
    expect(listed?.length).toBeGreaterThan(0);
    const before = await appointment();
    expect(await turn("2", undefined, written)).toBe("clarifying");
    expect(await appointment()).toEqual(before);
    expect((await sentReplies()).at(-1)).toMatch(/^That's .+\. Should I book it\?$/);
    const asked = await storedState();
    expect(asked?.state.offered_slots).toEqual(listed);
    // The question is stored within the six keys, as a last list of one time, and a yes answers it.
    const [time] = asked?.state.completed_actions.at(-1)?.starts_ats ?? [];
    expect(listed?.map((slot) => slot.starts_at)).toContain(time);
    expect(await turn("Yes, please")).toBe("rescheduled");
    expect(new Date((await appointment()).starts_at).toISOString()).toBe(time);
  }, 60_000);

  it("moved nothing in any other firm, and nothing left the Worker but calls to the local stack", async () => {
    expect(await otherFirmsSnapshot()).toEqual(othersBefore);
    expect(escaped).toEqual([]);
    const calls = (await (await miniflare.dispatchFetch("http://localhost/test/outbound-calls")).json()) as OutboundCall[];
    expect(calls.every((call) => call.host === "conversations.twilio.com")).toBe(true);
    expect(calls.filter((call) => call.host.endsWith("segment.io"))).toEqual([]);
  });
});
