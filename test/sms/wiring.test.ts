// How the SMS channel is wired into the Worker: the route bypasses the web
// app, the channel never gets the service-role key, configuration picks the
// model, credentials stay out of logs, and the source keeps its shape.
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { ROUTES } from "../../src/index";
import { channelBindings, CHANNEL_ROUTES, worker } from "../../src/worker";
import { agentCredentialsFor } from "../../src/channels/sms/agent-session";
import { requireAnalyticsDisabled } from "../../src/channels/sms/agent-connect";
import { selectModels } from "../../src/channels/sms/model-selection";
import { COMPLETED_ACTION_LIMIT, type CompletedAction } from "../../src/agent/prompt";
import { fromStoredState, toStoredState } from "../../src/channels/sms/records";
import { buildRoutingTable } from "../../src/channels/sms/routing";
import { RULE_BASED_MODEL_NAME } from "../../src/agent/rule-based-model";
import { BINDINGS, FIRM_A, inboundPayload } from "./firms";
import { signedRequest } from "./helpers";

const repositoryRoot = join(dirname(fileURLToPath(import.meta.url)), "../..");

const executionContext = (pending: Promise<unknown>[]): ExecutionContext =>
  ({ waitUntil: (work: Promise<unknown>) => pending.push(work), passThroughOnException: () => undefined, props: {} }) as unknown as ExecutionContext;

describe("the Worker's channel plane", () => {
  it("serves POST /webhook outside the app router", () => {
    expect(CHANNEL_ROUTES).toEqual(["/webhook", "/intelligence-webhook"]);
    expect(ROUTES as readonly string[]).not.toContain("/webhook");
  });

  it("refuses a forged webhook with 403 even with no cookie, no Origin, and a body over the app's 4 KiB form limit", async () => {
    const env = { SUPABASE_URL: "", SUPABASE_ANON_KEY: "", APP_BUILD_ID: "test", ...BINDINGS };
    const body = JSON.stringify(inboundPayload({ text: "x".repeat(6000), from: FIRM_A.policyholderPhone, to: FIRM_A.number }));
    const pending: Promise<unknown>[] = [];
    const forged = await worker.fetch(signedRequest(body, { authToken: "wrong-dummy-token" }), env, executionContext(pending));
    expect(forged.status).toBe(403);
    expect(pending).toEqual([]);
  });

  it("accepts a signed webhook the app's same-origin check and body cap would have refused, and refuses work it can't route", async () => {
    // No firm values here, so routing refuses it after the signature passes.
    const env = { SUPABASE_URL: "", SUPABASE_ANON_KEY: "", APP_BUILD_ID: "test", TWILIO_AUTH_TOKEN: BINDINGS["TWILIO_AUTH_TOKEN"]! };
    const body = JSON.stringify(inboundPayload({ text: "x".repeat(6000), from: FIRM_A.policyholderPhone, to: FIRM_A.number }));
    const pending: Promise<unknown>[] = [];
    const response = await worker.fetch(signedRequest(body), env, executionContext(pending));
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "the event could not be routed to a firm" });
    expect(pending).toEqual([]);
  });

  it("never hands the channel the service-role key or the reset token", () => {
    const passed = channelBindings({
      SUPABASE_URL: "http://127.0.0.1:54461",
      SUPABASE_ANON_KEY: "anon",
      APP_BUILD_ID: "test",
      SUPABASE_SERVICE_ROLE_KEY: "not-for-the-channel",
      RESET_DISPATCH_TOKEN: "not-for-the-channel",
    });
    expect(Object.keys(passed).sort()).toEqual(["APP_BUILD_ID", "SUPABASE_ANON_KEY", "SUPABASE_URL"]);
  });
});

describe("configuration", () => {
  it("selects the rule-based model with AGENT_MODEL=scripted and needs no key", async () => {
    const selected = selectModels({ AGENT_MODEL: "scripted" });
    expect(selected.provider).toBe("scripted");
    const response = await selected.model({ systemPrompt: "x", messages: [{ role: "user", text: "hello" }], tools: [] });
    expect(response.model).toBe(RULE_BASED_MODEL_NAME);
  });

  it("selects the Anthropic model only with a key, and never calls it here", async () => {
    expect(() => selectModels({ AGENT_MODEL: "anthropic" })).toThrow("ANTHROPIC_API_KEY is not set");
    const requests: { url: string; body: { model: string; max_tokens: number } }[] = [];
    const fakeFetch = (async (url: string, init: RequestInit) => {
      requests.push({ url, body: JSON.parse(String(init.body)) as { model: string; max_tokens: number } });
      return new Response(JSON.stringify({ model: "claude-haiku-5-5", content: [{ type: "text", text: "no" }], stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 1 } }), { status: 200 });
    }) as unknown as typeof fetch;
    const selected = selectModels({ AGENT_MODEL: "anthropic", ANTHROPIC_API_KEY: "dummy-key", ANTHROPIC_MODEL: "claude-haiku-5-5" }, { fetch: fakeFetch });
    expect(selected.provider).toBe("anthropic");
    const verdict = await selected.topicClassifier("is tuesday open");
    expect(verdict.answer).toBe("no");
    expect(requests).toHaveLength(1);
    expect(requests[0]!.body.model).toBe("claude-haiku-5-5");
    expect(requests[0]!.body.max_tokens).toBe(5);
  });

  it("refuses an unknown provider", () => {
    expect(() => selectModels({ AGENT_MODEL: "other" })).toThrow("AGENT_MODEL must be one of scripted, anthropic");
    expect(() => selectModels({})).toThrow();
  });

  it("refuses to start Agent Connect unless TAC_ANALYTICS_DISABLED is true", () => {
    expect(() => requireAnalyticsDisabled(undefined)).toThrow("TAC_ANALYTICS_DISABLED");
    expect(() => requireAnalyticsDisabled("false")).toThrow("TAC_ANALYTICS_DISABLED");
    requireAnalyticsDisabled("true");
    expect(process.env["TAC_ANALYTICS_DISABLED"]).toBe("true");
  });

  it("reads each firm's agent credentials by its key suffix only", () => {
    const route = buildRoutingTable(BINDINGS).routes.find((candidate) => candidate.slug === FIRM_A.slug)!;
    expect(agentCredentialsFor({ AGENT_ACCOUNT_EMAIL_SALTMARSH: "assistant@saltmarsh.example" }, route)).toBeNull();
    expect(
      agentCredentialsFor({ AGENT_ACCOUNT_EMAIL_SALTMARSH: "assistant@saltmarsh.example", AGENT_ACCOUNT_PASSWORD_SALTMARSH: "seed-x", AGENT_ACCOUNT_PASSWORD_FERNBROOK: "other" }, route),
    ).toEqual({ email: "assistant@saltmarsh.example", password: "seed-x" });
  });

  it("stores the six state keys and reads malformed state back safely", () => {
    const at = "2026-12-14T15:00:00.000Z";
    const completedActions: CompletedAction[] = [
      { kind: "slots_listed", at, startsAts: ["2026-12-16T15:00:00.000Z"] },
      { kind: "rescheduled", at, fromStartsAt: "2026-12-15T15:00:00.000Z", toStartsAt: "2026-12-16T15:00:00.000Z" },
      { kind: "proposal_filed", at, change: "move", requestedStartsAt: "2026-12-19T14:00:00.000Z", expiresAt: "2026-12-14T17:00:00.000Z" },
      { kind: "proposal_filed", at, change: "cancel", requestedStartsAt: null, expiresAt: "2026-12-14T17:00:00.000Z" },
      { kind: "confirmed", at, startsAt: "2026-12-16T15:00:00.000Z" },
      { kind: "handed_off", at },
    ];
    const state = {
      appointmentId: "a",
      turns: 2,
      unclearTurnsInRow: 1,
      turnsWithoutAction: 3,
      tokensUsed: 50,
      offeredSlots: [{ slotId: "slot-1", startsAt: "s", endsAt: "e" }],
      transcript: [{ from: "policyholder" as const, text: "hi" }],
      completedActions,
    };
    const stored = toStoredState(state);
    expect(Object.keys(stored).sort()).toEqual(["completed_actions", "offered_slots", "tokens_used", "turns", "turns_without_action", "unclear_turns_in_row"]);
    expect(stored.completed_actions[1]).toEqual({ kind: "rescheduled", at, from_starts_at: "2026-12-15T15:00:00.000Z", to_starts_at: "2026-12-16T15:00:00.000Z" });
    expect(fromStoredState({ ...stored, appointment_id: "a" })).toEqual({ ...state, transcript: [] });
    expect(fromStoredState({ turns: -3, offered_slots: [{ slot_id: "drop table" }] })).toMatchObject({ turns: 0, offeredSlots: [], completedActions: [], turnsWithoutAction: 0 });
    expect(
      fromStoredState({
        completed_actions: [{ kind: "confirmed", at: "yesterday", starts_at: at }, { kind: "deleted_everything", at }, { kind: "handed_off", at }],
        turns_without_action: 5_000,
      }),
    ).toMatchObject({ completedActions: [{ kind: "handed_off", at }], turnsWithoutAction: 100 });
    expect(fromStoredState(null)).toBeNull();
  });

  it("keeps at most the newest completed actions the record holds", () => {
    const at = "2026-12-14T15:00:00.000Z";
    const many: CompletedAction[] = Array.from({ length: COMPLETED_ACTION_LIMIT + 3 }, () => ({ kind: "handed_off", at }));
    const state = { appointmentId: "a", turns: 1, unclearTurnsInRow: 0, tokensUsed: 0, offeredSlots: [], transcript: [], completedActions: many };
    expect(toStoredState(state).completed_actions).toHaveLength(COMPLETED_ACTION_LIMIT);
    expect(toStoredState({ ...state, completedActions: undefined }).completed_actions).toEqual([]);
  });
});

const listFiles = (directory: string): string[] =>
  readdirSync(join(repositoryRoot, directory), { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? listFiles(`${directory}/${entry.name}`) : [`${directory}/${entry.name}`],
  );

describe("src/channels source", () => {
  const files = listFiles("src/channels").filter((file) => file.endsWith(".ts"));

  it.each(files)("%s has no class, default export, global secret read, or service role", (file) => {
    const source = readFileSync(join(repositoryRoot, file), "utf8");
    expect(source).not.toMatch(/\bclass\s+\w/);
    expect(source).not.toMatch(/export\s+default/);
    expect(source).not.toMatch(/process\.env\.[A-Z]|import\.meta\.env/);
    expect(source).not.toMatch(/SERVICE_ROLE|service_role|serviceRole/);
  });

  it("only the wiring module writes to the console, and never a password or a message", () => {
    for (const file of files.filter((candidate) => !candidate.endsWith("/index.ts"))) {
      expect(readFileSync(join(repositoryRoot, file), "utf8"), file).not.toMatch(/console\./);
    }
    const handler = readFileSync(join(repositoryRoot, "src/channels/sms/handler.ts"), "utf8");
    expect(handler).not.toMatch(/log\(\{[^}]*(password|text:|message\.text|credentials)/);
  });

  it("wrangler.toml switches telemetry off and aliases pino to its Node build", () => {
    const config = readFileSync(join(repositoryRoot, "wrangler.toml"), "utf8");
    expect(config).toMatch(/^TAC_ANALYTICS_DISABLED = "true"$/m);
    expect(config).toMatch(/^"pino" = "\.\/node_modules\/pino\/pino\.js"$/m);
  });
});
