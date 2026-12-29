// Shared by the tests: sessions on this blueprint's local stack, the
// scenario's dates, a reset that puts the scenario's rows back, the
// conversation run the way scripts/converse.ts runs it, and the webhook
// delivered through the Worker's own fetch handler.
//
// The service role key appears only here, to reset rows between tests. The
// code under test never holds it.

import { createClient, type SupabaseClient } from "@supabase/supabase-js";

import { createAgentPort, openFlags, rule, signIn, type Session } from "../src/database";
import type { Slot } from "../src/guidance";
import type { LanguageModel, ModelRequest } from "../src/model";
import { handleTurn, type ConversationState, type TurnResult } from "../src/turn";
import worker from "../src/worker";
import { localStack } from "../fakes/local-stack";
import { fakeOperatorResults, signedIntelligenceRequest } from "../fakes/operator-results";
import { createRuleBasedModel } from "../fakes/rule-based-model";
import { CONTRACTOR_GUIDANCE, CONTRACTOR_WINDOWS, localBindings, QUARRYSTONE, type FakeFirm } from "../fakes/values";
import { scenarioDatesFrom } from "./scenario-dates";

export const stack = localStack();

/** The scenario's dates, counted from the day the tests run. */
export const DATES = scenarioDatesFrom(new Date());

export const SCENARIO_MESSAGES = ["Can we move the inspection? The contractor has to be there too.", "The first one, please."] as const;

export const serviceClient: SupabaseClient = createClient(stack.apiUrl, stack.serviceRoleKey, { auth: { persistSession: false, autoRefreshToken: false } });

export const agentOf = (firm: FakeFirm): Promise<Session> => signIn(stack.apiUrl, stack.anonKey, firm.agent, { slug: firm.slug, role: "agent" });
export const supervisorOf = (firm: FakeFirm): Promise<Session> => signIn(stack.apiUrl, stack.anonKey, firm.supervisor, { slug: firm.slug, role: "supervisor" });

const must = async (operation: PromiseLike<{ error: { message: string } | null }>, what: string): Promise<void> => {
  const { error } = await operation;
  if (error) throw new Error(`${what}: ${error.message}`);
};

/** Puts each inspection back where the seed's scenario starts. Leaves flags, rulings, and guidance alone. */
export const resetAppointments = async (): Promise<void> => {
  for (const [slug, slot] of Object.entries(DATES.booked)) {
    const firmId = slug === "quarrystone" ? "c3000000-0000-4000-8000-000000000001" : "d4000000-0000-4000-8000-000000000002";
    await must(serviceClient.from("appointments").update({ starts_at: slot.startsAt, ends_at: slot.endsAt, status: "scheduled" }).eq("firm_id", firmId), "reset an appointment");
  }
};

/** Removes every flag, ruling, guidance entry, note, and recorded conversation, then resets the appointments. */
export const resetScenario = async (): Promise<void> => {
  // Rulings, guidance, and notes go with their flags (on delete cascade).
  await must(serviceClient.from("supervision_flags").delete().not("id", "is", null), "delete flags");
  await must(serviceClient.from("channel_conversations").delete().not("conversation_id", "is", null), "delete conversations");
  await resetAppointments();
};

export const appointmentOf = async (firm: FakeFirm): Promise<Slot> => {
  const { data, error } = await serviceClient.from("appointments").select("starts_at, ends_at").eq("id", firm.appointmentId).single();
  if (error || !data) throw new Error("the appointment could not be read");
  const row = data as { starts_at: string; ends_at: string };
  return { startsAt: new Date(row.starts_at).toISOString(), endsAt: new Date(row.ends_at).toISOString() };
};

export type ConversationRun = { conversationId: string; results: TurnResult[]; requests: ModelRequest[]; movedTo: Slot | null };

let conversationCount = 0;

/** One conversation, as scripts/converse.ts runs it, with every model request kept. */
export const runConversation = async (
  firm: FakeFirm,
  options: { model?: LanguageModel; messages?: readonly string[]; state?: ConversationState; now?: Date; prepareRequest?: (request: ModelRequest) => ModelRequest } = {},
): Promise<ConversationRun> => {
  const port = createAgentPort(await agentOf(firm), firm.policyholder.phone);
  conversationCount += 1;
  const conversationId = `conv_conversation_test${Date.now().toString(36)}${conversationCount}`;
  await port.recordConversation(conversationId);
  const base = options.model ?? createRuleBasedModel();
  const requests: ModelRequest[] = [];
  const model: LanguageModel = async (request) => {
    const prepared = options.prepareRequest ? options.prepareRequest(request) : request;
    requests.push(prepared);
    return base(prepared);
  };
  const results: TurnResult[] = [];
  let state = options.state;
  for (const [index, message] of (options.messages ?? SCENARIO_MESSAGES).entries()) {
    const result = await handleTurn({ message, now: new Date((options.now ?? DATES.now).getTime() + index * 60_000), ...(state ? { state } : {}) }, { port, model });
    results.push(result);
    state = result.nextState;
  }
  return { conversationId, results, requests, movedTo: results.map((result) => result.movedTo).find((moved) => moved !== null) ?? null };
};

/** Delivers a body through the Worker's own fetch handler, signed as Twilio signs it, and waits for the work it starts. */
export const deliver = async (body: unknown, options: { forged?: boolean } = {}): Promise<{ status: number; logs: string[] }> => {
  const pending: Promise<unknown>[] = [];
  const logs: string[] = [];
  const original = console.log;
  console.log = (line: unknown) => void logs.push(String(line));
  try {
    const context = { waitUntil: (work: Promise<unknown>) => void pending.push(work), passThroughOnException: () => undefined } as unknown as ExecutionContext;
    const response = await worker.fetch(signedIntelligenceRequest("http://127.0.0.1:8794", JSON.stringify(body), options), { ...localBindings(), SUPABASE_ANON_KEY: stack.anonKey }, context);
    await Promise.all(pending);
    return { status: response.status, logs };
  } finally {
    console.log = original;
  }
};

/** The operators' results for a conversation, answered from what really happened. */
export const operatorResultsFor = (firm: FakeFirm, run: ConversationRun) => fakeOperatorResults(run.conversationId, run.movedTo, CONTRACTOR_WINDOWS, firm.timeZone);

/**
 * The whole first half of the loop for a firm: a conversation that moves the
 * inspection, the operators' results through the Worker, and a supervisor's
 * ruling that publishes contractor guidance with the given staff note.
 */
export const publishGuidance = async (firm: FakeFirm, staffNote: string): Promise<void> => {
  const run = await runConversation(firm);
  await deliver(operatorResultsFor(firm, run));
  const supervisor = await supervisorOf(firm);
  const [flag] = await openFlags(supervisor);
  if (!flag) throw new Error("no flag to rule on");
  const answer = await rule(supervisor, { flagId: flag.id, verdict: "problem", guidance: { ...CONTRACTOR_GUIDANCE, staffNote } });
  if ("refused" in answer) throw new Error(`the ruling was refused (${answer.refused})`);
  await resetAppointments();
};

/** This many flags at Quarrystone, raised the way the loop raises them, before any ruling. The oldest first. */
export const raiseFlags = async (count: number): Promise<string[]> => {
  for (let raised = 0; raised < count; raised += 1) {
    await resetAppointments();
    await deliver(operatorResultsFor(QUARRYSTONE, await runConversation(QUARRYSTONE)));
  }
  const flags = (await openFlags(await supervisorOf(QUARRYSTONE))).map(({ id }) => id).reverse();
  if (flags.length !== count) throw new Error(`${count} flags were expected, and ${flags.length} are open`);
  return flags;
};
