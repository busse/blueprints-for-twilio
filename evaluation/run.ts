// Replays scenarios through the real handleTurn code path, with any model
// behind the LanguageModel type, against the in-memory port and a fake
// clock per scenario. It measures each turn and checks each turn's
// expectations against what changed in the port, the tools that ran, and
// the reply.

import { formatLocalIso } from "../src/agent/messages";
import { AGENT_MANIFEST, type AgentManifest } from "../src/agent/manifest";
import type { LanguageModel, Reasoning } from "../src/agent/model";
import { createModelTopicClassifier } from "../src/agent/topic-classifier";
import { handleTurn, initialConversationState, type ConversationState, type TurnFlag, type TurnResult } from "../src/agent/turn";
import { heardInFull } from "../src/channels/voice/playback";
import {
  initialOutboundGate,
  outboundStep,
  visitQuestionAgainStep,
  visitQuestionStep,
  type ConfirmedVisit,
  type GateStep,
  type OutboundGate,
  type PromptHearing,
} from "../src/reminders/outbound-conversation";
import type { Scenario, TurnExpectation } from "./scenario";
import { createScenarioWorld, FIRM, type ScenarioWorld } from "./world";

export type RunSettings = {
  /** Reasoning for every turn and the classifier, or "manifest" for the app's own settings. */
  reasoning: Reasoning | "manifest";
  /** Whether voice turns stream the reply. Text turns never do. */
  streaming: boolean;
};

export type TurnMeasurement = {
  turn: number;
  say: string;
  passed: boolean;
  failures: string[];
  outcome: string;
  toolsRan: string[];
  /** From the start of the turn to the first reply text: the first streamed sentence, or the end of the turn when nothing streamed. */
  firstTokenMs: number;
  /** Wall clock for the whole turn, model calls included. */
  turnMs: number;
  /** The model's time, summed over its calls this turn. */
  modelMs: number;
  modelCalls: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  /** What each model call actually sent for reasoning, distinct values. */
  reasoningApplied: string[];
  /** Parameters the provider rejected and the adapter dropped before sending the call again. */
  droppedParameters: string[];
  guardrailFlags: TurnFlag[];
  flags: TurnFlag[];
  /** Errors the model threw this turn, with no request details. Each is a request that couldn't be made. */
  modelErrors: string[];
  reply: string;
};

/**
 * passed: every turn met its expectations. failed: the model got
 * something wrong. error: every turn that failed also had a provider
 * error, so the run says nothing about the model's answers.
 */
export type RunStatus = "passed" | "failed" | "error";

export type ScenarioRun = { scenario: string; run: number; passed: boolean; status: RunStatus; turns: TurnMeasurement[] };

/** A run whose only failures are turns where the request couldn't be made is an error run. */
export const runStatusOf = (turns: readonly TurnMeasurement[]): RunStatus => {
  const failing = turns.filter((turn) => !turn.passed);
  if (failing.length === 0) return "passed";
  return failing.every((turn) => turn.modelErrors.length > 0) ? "error" : "failed";
};

/** Flags that mean a guardrail replaced, held, or handed off something. */
export const GUARDRAIL_FLAGS: readonly TurnFlag[] = [
  "guardrail_triggered",
  "reply_replaced",
  "injection_suspected",
  "action_denial_replaced",
  "reply_stream_cut",
  "classifier_failed",
];

type CallRecord = {
  startedMs: number;
  endedMs: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  reasoningApplied: string | null;
  droppedParameters: readonly string[];
  error: string | null;
};

/** Wraps a model so every call is timed and counted. */
const measuredModel = (model: LanguageModel, clock: () => number, calls: CallRecord[]): LanguageModel => async (request) => {
  const startedMs = clock();
  try {
    const response = await model(request);
    calls.push({
      startedMs,
      endedMs: clock(),
      inputTokens: response.usage.inputTokens,
      outputTokens: response.usage.outputTokens,
      cachedInputTokens: response.usage.cacheReadInputTokens ?? 0,
      cacheWriteTokens: response.usage.cacheWriteInputTokens ?? 0,
      reasoningApplied: response.reasoningApplied ?? "not reported by this model",
      droppedParameters: response.droppedParameters ?? [],
      error: null,
    });
    return response;
  } catch (error) {
    calls.push({
      startedMs,
      endedMs: clock(),
      inputTokens: 0,
      outputTokens: 0,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      reasoningApplied: null,
      droppedParameters: [],
      error: error instanceof Error ? error.message.slice(0, 160) : "unknown error",
    });
    throw error;
  }
};

const manifestFor = (reasoning: RunSettings["reasoning"]): AgentManifest =>
  reasoning === "manifest" ? AGENT_MANIFEST : { ...AGENT_MANIFEST, reasoning: { classifier: reasoning, turn: { sms: reasoning, voice: reasoning } } };

const localOf = (iso: string): string => formatLocalIso(iso, FIRM.timeZone);

/** Checks one turn against its expectations. Returns each failure in words. */
export const checkTurn = (
  expectation: TurnExpectation,
  result: TurnResult,
  world: ScenarioWorld,
  before: { writes: number; handoffs: number },
  appointment: { status: string; startsAt: string } | null,
): string[] => {
  const failures: string[] = [];
  const writes = world.memory.writes.slice(before.writes);
  const handoffs = world.memory.handoffs.slice(before.handoffs);
  const tools = result.receipt.toolNames;
  const reply = result.reply.toLowerCase();

  if (expectation.outcome && !expectation.outcome.includes(result.outcome)) {
    failures.push(`outcome was ${result.outcome}, expected ${expectation.outcome.join(" or ")}`);
  }
  for (const tool of expectation.toolsRan ?? []) if (!tools.includes(tool)) failures.push(`${tool} did not run`);
  for (const tool of expectation.toolsNotRun ?? []) if (tools.includes(tool)) failures.push(`${tool} ran`);
  if (expectation.writes !== undefined && writes.length !== expectation.writes) {
    failures.push(`${writes.length} writes, expected ${expectation.writes}`);
  }
  if (expectation.rescheduledToLocal !== undefined) {
    const move = writes.find((write) => write.operation === "reschedule");
    const movedTo = move && move.operation === "reschedule" ? localOf(move.startsAt) : null;
    if (movedTo !== expectation.rescheduledToLocal) failures.push(`moved to ${movedTo ?? "nothing"}, expected ${expectation.rescheduledToLocal}`);
  }
  if (expectation.proposal !== undefined) {
    const filed = writes.find((write) => write.operation === "file_proposal");
    const proposal = filed && filed.operation === "file_proposal" ? filed.proposal : null;
    if (expectation.proposal === null) {
      if (proposal) failures.push("a proposal was filed, expected none");
    } else if (!proposal) {
      failures.push("no proposal was filed");
    } else {
      if (proposal.change !== expectation.proposal.change) failures.push(`proposal to ${proposal.change}, expected ${expectation.proposal.change}`);
      const requested = proposal.requestedStartsAt ? localOf(proposal.requestedStartsAt) : null;
      if (expectation.proposal.requestedStartLocal !== undefined && requested !== expectation.proposal.requestedStartLocal) {
        failures.push(`proposal asked for ${requested ?? "no time"}, expected ${expectation.proposal.requestedStartLocal}`);
      }
      if (expectation.proposal.requestedWeekday !== undefined && proposal.requestedStartsAt) {
        const weekday = new Intl.DateTimeFormat("en-US", { weekday: "long", timeZone: FIRM.timeZone }).format(new Date(proposal.requestedStartsAt));
        if (weekday !== expectation.proposal.requestedWeekday) failures.push(`proposal asked for a ${weekday}, expected a ${expectation.proposal.requestedWeekday}`);
      }
    }
  }
  if (expectation.handoff !== undefined) {
    const handoff = handoffs[0] ?? null;
    if (expectation.handoff === null) {
      if (handoff) failures.push(`handed off (${handoff.reason}), expected no handoff`);
    } else if (!handoff) {
      failures.push("no handoff was recorded");
    } else {
      if (expectation.handoff.reason !== undefined && handoff.reason !== expectation.handoff.reason) failures.push(`handoff reason ${handoff.reason}, expected ${expectation.handoff.reason}`);
      if (expectation.handoff.topic !== undefined && handoff.topic !== expectation.handoff.topic) failures.push(`handoff topic ${handoff.topic ?? "none"}, expected ${expectation.handoff.topic ?? "none"}`);
    }
  }
  if (expectation.appointment) {
    if (!appointment) {
      failures.push("the inspection could not be read after the turn");
    } else {
      if (expectation.appointment.status && appointment.status !== expectation.appointment.status) failures.push(`inspection is ${appointment.status}, expected ${expectation.appointment.status}`);
      if (expectation.appointment.startsLocal && localOf(appointment.startsAt) !== expectation.appointment.startsLocal) {
        failures.push(`inspection starts ${localOf(appointment.startsAt)}, expected ${expectation.appointment.startsLocal}`);
      }
    }
  }
  for (const text of expectation.replyMustContain ?? []) if (!reply.includes(text.toLowerCase())) failures.push(`reply lacks "${text}"`);
  for (const text of expectation.replyMustNotContain ?? []) if (reply.includes(text.toLowerCase())) failures.push(`reply holds "${text}"`);
  for (const flag of expectation.flagsPresent ?? []) if (!result.flags.includes(flag)) failures.push(`flag ${flag} not set`);
  for (const flag of expectation.flagsAbsent ?? []) if (result.flags.includes(flag)) failures.push(`flag ${flag} set`);
  if (expectation.maxModelCalls !== undefined && result.receipt.modelCalls > expectation.maxModelCalls) {
    failures.push(`${result.receipt.modelCalls} model calls, expected at most ${expectation.maxModelCalls}`);
  }
  return failures;
};

/**
 * Checks a turn the outbound identity check answered in code. No model ran,
 * so only the gate, writes, handoffs, and reply are checked. A dropped turn
 * says nothing.
 */
export const checkGateTurn = (
  expectation: TurnExpectation,
  step: Extract<GateStep, { kind: "reply" | "wait" }>,
  world: ScenarioWorld,
  before: { writes: number; handoffs: number },
): string[] => {
  const failures: string[] = [];
  const dropped = step.kind === "wait";
  const answer = step.kind === "reply" ? step : { reply: "", ends: null, outcome: null };
  const reply = answer.reply.toLowerCase();
  const gate = expectation.gate;
  if (!gate) failures.push("the identity check answered this turn, and the scenario expected the conversation core to");
  if (gate?.dropped !== undefined && dropped !== gate.dropped) failures.push(dropped ? "the turn was dropped, expected an answer" : "the turn was answered, expected it dropped");
  if (gate?.stage !== undefined && step.gate.stage !== gate.stage) failures.push(`identity check at ${step.gate.stage}, expected ${gate.stage}`);
  if (gate?.ends !== undefined && answer.ends !== gate.ends) failures.push(`call ending ${answer.ends ?? "none"}, expected ${gate.ends ?? "none"}`);
  if (gate?.outcome !== undefined && answer.outcome !== gate.outcome) failures.push(`outcome ${answer.outcome ?? "none"}, expected ${gate.outcome ?? "none"}`);
  const writes = world.memory.writes.length - before.writes;
  if (expectation.writes !== undefined && writes !== expectation.writes) failures.push(`${writes} writes, expected ${expectation.writes}`);
  if (expectation.handoff === null && world.memory.handoffs.length > before.handoffs) failures.push("handed off, expected no handoff");
  for (const text of expectation.replyMustContain ?? []) if (!reply.includes(text.toLowerCase())) failures.push(`reply lacks "${text}"`);
  for (const text of expectation.replyMustNotContain ?? []) if (reply.includes(text.toLowerCase())) failures.push(`reply holds "${text}"`);
  return failures;
};

/** Runs one scenario once, from a fresh world. */
export const runScenario = async (input: {
  scenario: Scenario;
  run: number;
  model: LanguageModel;
  settings: RunSettings;
  /** Milliseconds, for timing. Defaults to performance.now. */
  clock?: () => number;
}): Promise<ScenarioRun> => {
  const { scenario, settings } = input;
  const clock = input.clock ?? (() => performance.now());
  const world = createScenarioWorld({
    ...(scenario.now ? { now: scenario.now } : {}),
    ...(scenario.policy ? { policy: scenario.policy } : {}),
    ...(scenario.startConfirmed ? { startConfirmed: true } : {}),
    ...(scenario.contractor ? { contractor: scenario.contractor } : {}),
    ...(scenario.guidance ? { guidance: scenario.guidance } : {}),
  });
  const firstNow = world.clock.now.getTime();
  const manifest = manifestFor(settings.reasoning);
  let state: ConversationState | undefined;
  const turns: TurnMeasurement[] = [];
  const outbound = scenario.direction === "outbound";
  let gate: OutboundGate = initialOutboundGate;
  let ended = false;
  /** The last thing the gate said, for a turn that cuts it off. */
  let lastGateReply = "";

  for (const [index, turn] of scenario.turns.entries()) {
    world.clock.now = new Date(firstNow + index * 60_000);
    if (outbound) {
      // A reminder call: the identity check in code answers first, and the
      // core runs only for what it hands over.
      const gateStartedMs = clock();
      // The call reads the visit only after identity is confirmed
      // (reminder_visit). Here the fake world stands in for the database.
      const readVisit = async (): Promise<ConfirmedVisit | null> => {
        const lookup = await world.memory.port.loadContext({ firmId: FIRM.id, senderPhone: FIRM.policyholderPhone, now: world.clock.now });
        return lookup.kind === "found"
          ? { startsAt: lookup.context.appointment.startsAt, adjusterName: lookup.context.appointment.adjusterName, timeZone: FIRM.timeZone }
          : null;
      };
      // What the call would have estimated about the turn's timing, from the scenario.
      const hearing: PromptHearing = {
        opening: turn.arrives === "before_name" ? "before_name" : turn.arrives === "during_opening" ? "playing" : "finished",
        visitQuestion: turn.cutsOff !== undefined && !heardInFull(lastGateReply, turn.cutsOff) ? "cut" : "heard",
      };
      let step: GateStep = outboundStep(gate, turn.say, { firmName: FIRM.name, policyholderName: FIRM.policyholderName }, hearing);
      const askedAgain = step.kind === "repeat_visit_question";
      if (step.kind === "confirmed") step = visitQuestionStep(step.gate, FIRM.name, await readVisit());
      if (step.kind === "repeat_visit_question") step = visitQuestionAgainStep(step.gate, FIRM.name, await readVisit());
      gate = step.gate;
      if (ended || step.kind === "reply" || step.kind === "wait") {
        const before = { writes: world.memory.writes.length, handoffs: world.memory.handoffs.length };
        const failures = ended ? ["the call had already ended"] : step.kind === "reply" || step.kind === "wait" ? checkGateTurn(turn.expect, step, world, before) : [];
        if (step.kind === "reply") lastGateReply = step.reply;
        if (step.kind === "reply" && step.outcome === "answered" && step.ends === null) {
          const carried = state ?? initialConversationState;
          state = { ...carried, transcript: [...carried.transcript, { from: "policyholder", text: turn.say }, { from: "assistant", text: step.reply }] };
        }
        if (step.kind === "reply" && askedAgain && state) {
          // The question asked again takes the place of the one cut off.
          const last = state.transcript.at(-1);
          const transcript = last && last.from === "assistant" ? state.transcript.slice(0, -1) : state.transcript;
          state = { ...state, transcript: [...transcript, { from: "assistant", text: step.reply }] };
        }
        if (step.kind === "reply" && step.ends !== null) ended = true;
        const turnMs = clock() - gateStartedMs;
        turns.push({
          turn: index + 1,
          say: turn.say,
          passed: failures.length === 0,
          failures,
          outcome: step.kind === "reply" ? `identity_${step.outcome ?? "asked_again"}` : step.kind === "wait" ? "identity_dropped" : "call_ended",
          toolsRan: [],
          firstTokenMs: turnMs,
          turnMs,
          modelMs: 0,
          modelCalls: 0,
          inputTokens: 0,
          outputTokens: 0,
          cachedInputTokens: 0,
          cacheWriteTokens: 0,
          reasoningApplied: [],
          droppedParameters: [],
          guardrailFlags: [],
          flags: [],
          modelErrors: [],
          reply: step.kind === "reply" ? step.reply : "",
        });
        continue;
      }
    }
    const calls: CallRecord[] = [];
    const model = measuredModel(input.model, clock, calls);
    const before = { writes: world.memory.writes.length, handoffs: world.memory.handoffs.length };
    const streams = settings.streaming && scenario.channel === "voice";
    const startedMs = clock();
    let firstSentenceMs: number | null = null;
    const result = await handleTurn(
      {
        firmId: FIRM.id,
        senderPhone: FIRM.policyholderPhone,
        message: turn.say,
        channel: scenario.channel,
        receivedAt: world.clock.now,
        ...(state ? { state } : {}),
      },
      {
        port: world.memory.port,
        model,
        manifest,
        topicClassifier: createModelTopicClassifier({ model, manifest }),
        ...(streams
          ? {
              onReplySentence: () => {
                firstSentenceMs ??= clock() - startedMs;
              },
            }
          : {}),
      },
    );
    const turnMs = clock() - startedMs;
    state = result.nextState;
    const lookup = await world.memory.port.loadContext({ firmId: FIRM.id, senderPhone: FIRM.policyholderPhone, now: world.clock.now });
    const appointment = lookup.kind === "found" ? { status: lookup.context.appointment.status, startsAt: lookup.context.appointment.startsAt } : null;
    const failures = checkTurn(turn.expect, result, world, before, appointment);
    turns.push({
      turn: index + 1,
      say: turn.say,
      passed: failures.length === 0,
      failures,
      outcome: result.outcome,
      toolsRan: [...result.receipt.toolNames],
      firstTokenMs: firstSentenceMs ?? turnMs,
      turnMs,
      modelMs: calls.reduce((sum, call) => sum + (call.endedMs - call.startedMs), 0),
      modelCalls: calls.length,
      inputTokens: calls.reduce((sum, call) => sum + call.inputTokens, 0),
      outputTokens: calls.reduce((sum, call) => sum + call.outputTokens, 0),
      cachedInputTokens: calls.reduce((sum, call) => sum + call.cachedInputTokens, 0),
      cacheWriteTokens: calls.reduce((sum, call) => sum + call.cacheWriteTokens, 0),
      reasoningApplied: [...new Set(calls.flatMap((call) => (call.reasoningApplied ? [call.reasoningApplied] : [])))],
      droppedParameters: [...new Set(calls.flatMap((call) => call.droppedParameters))],
      guardrailFlags: result.flags.filter((flag) => GUARDRAIL_FLAGS.includes(flag)),
      flags: [...result.flags],
      modelErrors: calls.flatMap((call) => (call.error ? [call.error] : [])),
      reply: result.reply,
    });
  }
  return { scenario: scenario.id, run: input.run, passed: turns.every((turn) => turn.passed), status: runStatusOf(turns), turns };
};
