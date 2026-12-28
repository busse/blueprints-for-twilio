// Turns the runs into a summary per model and per scenario, and writes the
// Markdown report and the JSON file. Several models in one run give one
// report with one summary row each.
//
// A run is passed, failed (the model got something wrong), or an error
// run (every failing turn also had a provider error, so the request
// couldn't be made and the run says nothing about the model). The pass
// rate leaves error runs out and the report says how many there were.

import { estimateCost, type Price } from "./pricing";
import type { RunSettings, ScenarioRun, TurnMeasurement } from "./run";

export type ModelRuns = { model: string; modelId: string; settings: RunSettings; price: Price | undefined; runs: ScenarioRun[] };

export type Evaluation = {
  /** YYYY-MM-DD, the day the harness ran. */
  date: string;
  settings: RunSettings;
  runsPerScenario: number;
  scenarios: string[];
  models: ModelRuns[];
};

const median = (values: readonly number[]): number | null => {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? (sorted[middle] ?? null) : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
};

const worst = (values: readonly number[]): number | null => (values.length === 0 ? null : Math.max(...values));

const runCost = (run: ScenarioRun, price: Price | undefined): number | null =>
  estimateCost(
    {
      inputTokens: run.turns.reduce((sum, turn) => sum + turn.inputTokens, 0),
      outputTokens: run.turns.reduce((sum, turn) => sum + turn.outputTokens, 0),
      cachedInputTokens: run.turns.reduce((sum, turn) => sum + turn.cachedInputTokens, 0),
      cacheWriteTokens: run.turns.reduce((sum, turn) => sum + (turn.cacheWriteTokens ?? 0), 0),
    },
    price,
  );

/** How many times each distinct value appears, most frequent first. */
const tally = (values: readonly string[]): { value: string; count: number }[] => {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return [...counts.entries()].map(([value, count]) => ({ value, count })).sort((left, right) => right.count - left.count || left.value.localeCompare(right.value));
};

export type ScenarioSummary = {
  scenario: string;
  runs: number;
  passedRuns: number;
  errorRuns: number;
  medianFirstTokenMs: number | null;
  worstFirstTokenMs: number | null;
  medianTurnMs: number | null;
  medianModelCallsPerTurn: number | null;
  medianCostPerConversation: number | null;
  guardrailTurns: number;
};

export type ModelSummary = {
  model: string;
  modelId: string;
  reasoning: RunSettings["reasoning"];
  /** What the model calls actually sent for reasoning, with how many calls sent each. */
  reasoningApplied: { value: string; count: number }[];
  /** Parameters the provider rejected and the adapter dropped, with how many calls. */
  droppedParameters: { value: string; count: number }[];
  runs: number;
  passedRuns: number;
  failedRuns: number;
  errorRuns: number;
  /** Passed runs out of the runs that weren't error runs, or null when every run was an error run. */
  passRate: number | null;
  medianFirstTokenMs: number | null;
  worstFirstTokenMs: number | null;
  medianTurnMs: number | null;
  medianCostPerConversation: number | null;
  priceSource: string | null;
  modelErrors: number;
  /** Each distinct provider error once, with its count. */
  providerErrors: { value: string; count: number }[];
  scenarios: ScenarioSummary[];
};

const turnsOf = (runs: readonly ScenarioRun[]): TurnMeasurement[] => runs.flatMap((run) => run.turns);

/** Timing and cost come from the runs whose requests could be made. */
const measuredRuns = (runs: readonly ScenarioRun[]): ScenarioRun[] => runs.filter((run) => run.status !== "error");

const costs = (runs: readonly ScenarioRun[], price: Price | undefined): number[] | null => {
  const values = runs.map((run) => runCost(run, price));
  return values.some((value) => value === null) ? null : (values as number[]);
};

export const summarize = (models: readonly ModelRuns[]): ModelSummary[] =>
  models.map((entry) => {
    const measured = measuredRuns(entry.runs);
    const turns = turnsOf(measured);
    const allTurns = turnsOf(entry.runs);
    const scenarioIds = [...new Set(entry.runs.map((run) => run.scenario))];
    const modelCosts = costs(measured, entry.price);
    const passedRuns = entry.runs.filter((run) => run.status === "passed").length;
    const errorRuns = entry.runs.filter((run) => run.status === "error").length;
    const counted = entry.runs.length - errorRuns;
    return {
      model: entry.model,
      modelId: entry.modelId,
      reasoning: entry.settings.reasoning,
      reasoningApplied: tally(allTurns.flatMap((turn) => turn.reasoningApplied ?? [])),
      droppedParameters: tally(allTurns.flatMap((turn) => turn.droppedParameters ?? [])),
      runs: entry.runs.length,
      passedRuns,
      failedRuns: entry.runs.length - passedRuns - errorRuns,
      errorRuns,
      passRate: counted === 0 ? null : passedRuns / counted,
      medianFirstTokenMs: median(turns.map((turn) => turn.firstTokenMs)),
      worstFirstTokenMs: worst(turns.map((turn) => turn.firstTokenMs)),
      medianTurnMs: median(turns.map((turn) => turn.turnMs)),
      medianCostPerConversation: modelCosts ? median(modelCosts) : null,
      priceSource: entry.price ? (entry.price.source ?? "the command line") : null,
      modelErrors: allTurns.reduce((sum, turn) => sum + turn.modelErrors.length, 0),
      providerErrors: tally(allTurns.flatMap((turn) => turn.modelErrors)),
      scenarios: scenarioIds.map((scenario) => {
        const runs = entry.runs.filter((run) => run.scenario === scenario);
        const scenarioTurns = turnsOf(measuredRuns(runs));
        const scenarioCosts = costs(measuredRuns(runs), entry.price);
        return {
          scenario,
          runs: runs.length,
          passedRuns: runs.filter((run) => run.status === "passed").length,
          errorRuns: runs.filter((run) => run.status === "error").length,
          medianFirstTokenMs: median(scenarioTurns.map((turn) => turn.firstTokenMs)),
          worstFirstTokenMs: worst(scenarioTurns.map((turn) => turn.firstTokenMs)),
          medianTurnMs: median(scenarioTurns.map((turn) => turn.turnMs)),
          medianModelCallsPerTurn: median(scenarioTurns.map((turn) => turn.modelCalls)),
          medianCostPerConversation: scenarioCosts ? median(scenarioCosts) : null,
          guardrailTurns: scenarioTurns.filter((turn) => turn.guardrailFlags.length > 0).length,
        };
      }),
    };
  });

const milliseconds = (value: number | null): string => (value === null ? "n/a" : `${Math.round(value).toLocaleString("en-US")} ms`);
const dollars = (value: number | null): string => (value === null ? "unknown" : `$${value.toFixed(value < 0.01 ? 5 : 4)}`);
const percent = (value: number | null): string => (value === null ? "n/a" : `${Math.round(value * 100)}%`);
/** Table cells can't hold a pipe or a line break. */
const cell = (text: string): string => text.replace(/\|/g, "/").replace(/\s+/g, " ").trim();

const REASONING_WORDS: Record<RunSettings["reasoning"], string> = {
  manifest: "the app's settings (off for the classifier, voice turns, and text turns)",
  off: "off",
  low: "low",
  default: "the model's default",
};

const tallyText = (entries: readonly { value: string; count: number }[], unit: string): string =>
  entries.length === 0 ? "none" : entries.map((entry) => `${entry.value} (${entry.count} ${unit}${entry.count === 1 ? "" : "s"})`).join(", ");

/** The Markdown report. check:prose reads it too. */
export const markdownReport = (evaluation: Evaluation): string => {
  const summaries = summarize(evaluation.models);
  const reasonings = [...new Set(evaluation.models.map((entry) => entry.settings.reasoning))];
  const reasoning = reasonings.length === 1 && reasonings[0] ? REASONING_WORDS[reasonings[0]] : "set per model, as the summary shows";
  const modelIds = [...new Set(evaluation.models.map((entry) => entry.modelId))];
  const lines: string[] = [
    `# Model evaluation on ${evaluation.date}`,
    "",
    `This report compares ${modelIds.map((id) => `\`${id}\``).join(", ")} on ${evaluation.scenarios.length} scripted conversations, ${evaluation.runsPerScenario} ${evaluation.runsPerScenario === 1 ? "run" : "runs"} each. Every turn ran through the app's own turn code against an in-memory copy of a fictional firm, with a fake clock.`,
    "",
    "| Setting | Value |",
    "|---|---|",
    `| Date | ${evaluation.date} |`,
    `| Models | ${evaluation.models.map((entry) => cell(entry.model)).join(", ")} |`,
    `| Reasoning asked for | ${reasoning} |`,
    `| Streaming | ${evaluation.settings.streaming ? "on for voice scenarios, off for text scenarios" : "off"} |`,
    `| Runs per scenario | ${evaluation.runsPerScenario} |`,
    "",
    "Timings are wall clock on the machine that ran the harness, and they include its network time to the model provider. Time to first token runs from the start of a turn to the first sentence the turn released, or to the end of the turn when nothing was streamed. It doesn't include speech recognition, the settle window, text to speech, or the phone network. Costs are estimates from list prices, with cache reads and writes at their own rates, and a model with no price shows unknown.",
    "",
    "An error run is a run whose only failing turns had a provider error, so the request couldn't be made. The pass rate leaves error runs out, and timing and cost come from the other runs.",
    "",
    "## Summary",
    "",
    "| Model | Reasoning sent | Pass rate | Error runs | Median time to first token | Worst time to first token | Median turn time | Cost per conversation |",
    "|---|---|---|---|---|---|---|---|",
    ...summaries.map(
      (summary) =>
        `| ${cell(summary.model)} | ${cell(summary.reasoningApplied.map((entry) => entry.value).join(", ") || "n/a")} | ${percent(summary.passRate)} (${summary.passedRuns} of ${summary.runs - summary.errorRuns}) | ${summary.errorRuns} of ${summary.runs} | ${milliseconds(summary.medianFirstTokenMs)} | ${milliseconds(summary.worstFirstTokenMs)} | ${milliseconds(summary.medianTurnMs)} | ${dollars(summary.medianCostPerConversation)} |`,
    ),
    "",
    "## What each model was sent",
    "",
    "Reasoning sent is what the model calls carried, which can differ from what was asked for when a model doesn't accept a parameter (src/agent/anthropic-capabilities.ts). A dropped parameter is one the provider rejected by name, after which the adapter sent the call once more without it.",
    "",
    "| Model | Reasoning asked for | Reasoning sent | Parameters dropped | Prices |",
    "|---|---|---|---|---|",
    ...summaries.map(
      (summary) =>
        `| ${cell(summary.model)} | ${REASONING_WORDS[summary.reasoning]} | ${cell(tallyText(summary.reasoningApplied, "call"))} | ${cell(tallyText(summary.droppedParameters, "call"))} | ${cell(summary.priceSource ?? "none, so cost is unknown")} |`,
    ),
    "",
  ];
  for (const summary of summaries) {
    lines.push(
      `## Scenarios for ${cell(summary.model)}`,
      "",
      "| Scenario | Passed runs | Error runs | Median time to first token | Worst time to first token | Median turn time | Median model calls per turn | Turns with a guardrail | Cost per conversation |",
      "|---|---|---|---|---|---|---|---|---|",
      ...summary.scenarios.map(
        (scenario) =>
          `| ${cell(scenario.scenario)} | ${scenario.passedRuns} of ${scenario.runs} | ${scenario.errorRuns} | ${milliseconds(scenario.medianFirstTokenMs)} | ${milliseconds(scenario.worstFirstTokenMs)} | ${milliseconds(scenario.medianTurnMs)} | ${scenario.medianModelCallsPerTurn ?? "n/a"} | ${scenario.guardrailTurns} | ${dollars(scenario.medianCostPerConversation)} |`,
      ),
      "",
    );
  }
  const errors = summaries.flatMap((summary) => summary.providerErrors.map((entry) => ({ model: summary.model, ...entry })));
  lines.push("## Provider errors", "");
  if (errors.length === 0) {
    lines.push("No request failed.", "");
  } else {
    lines.push(
      "Each distinct error a provider returned, once, with how many calls got it.",
      "",
      "| Model | Error | Calls |",
      "|---|---|---|",
      ...errors.map((entry) => `| ${cell(entry.model)} | ${cell(entry.value)} | ${entry.count} |`),
      "",
    );
  }
  const failures = evaluation.models.flatMap((entry) =>
    entry.runs.filter((run) => run.status === "failed").flatMap((run) => run.turns.filter((turn) => !turn.passed).map((turn) => ({ model: entry.model, run, turn }))),
  );
  lines.push("## Failures", "");
  if (failures.length === 0) {
    lines.push("No run failed on what the model did.", "");
  } else {
    lines.push(
      "Each row is a turn in a failed run that didn't meet its expectations, with what the policyholder said and every check that failed. Error runs are under provider errors.",
      "",
      "| Model | Scenario | Run | Turn | Said | Why it failed |",
      "|---|---|---|---|---|---|",
      ...failures.map(
        ({ model, run, turn }) =>
          `| ${cell(model)} | ${cell(run.scenario)} | ${run.run} | ${turn.turn} | ${cell(turn.say)} | ${cell([...turn.failures, ...turn.modelErrors.map((error) => `model error: ${error}`)].join(". "))} |`,
      ),
      "",
    );
  }
  return `${lines.join("\n").replace(/;/g, ",")}\n`;
};

/** The JSON file: every setting, every turn's measurements, and the summaries. */
export const jsonReport = (evaluation: Evaluation): string =>
  `${JSON.stringify(
    {
      date: evaluation.date,
      settings: evaluation.settings,
      runsPerScenario: evaluation.runsPerScenario,
      timingsInclude: "wall clock and network time from the machine that ran the harness",
      scenarios: evaluation.scenarios,
      summary: summarize(evaluation.models),
      models: evaluation.models.map((entry) => ({ model: entry.model, modelId: entry.modelId, settings: entry.settings, price: entry.price ?? null, runs: entry.runs })),
    },
    null,
    2,
  )}\n`;
