// The harness as a library: load scenarios, run each model on each
// scenario a number of times, and build the evaluation the report reads.
// cli.ts is the command line around it. A unit test runs it in dry mode.

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import type { LanguageModel } from "../src/agent/model";
import { buildModel, type ModelChoice } from "./models";
import { priceFor, type Price } from "./pricing";
import type { Evaluation, ModelRuns } from "./report";
import { runScenario, type RunSettings } from "./run";
import { readScenario, type Scenario } from "./scenario";

export const SCENARIO_DIRECTORY = join(dirname(fileURLToPath(import.meta.url)), "scenarios");

/** Reads every scenario file in a directory, in file name order. */
export const loadScenarios = (path: string = SCENARIO_DIRECTORY): Scenario[] => {
  const files = readdirSync(path).filter((file) => file.endsWith(".json")).sort();
  const scenarios = files.map((file) => readScenario(JSON.parse(readFileSync(join(path, file), "utf8")), file));
  const ids = new Set<string>();
  for (const scenario of scenarios) {
    if (ids.has(scenario.id)) throw new Error(`two scenarios have the id ${scenario.id}`);
    ids.add(scenario.id);
  }
  return scenarios;
};

export type EvaluationRequest = {
  choices: readonly ModelChoice[];
  scenarios: readonly Scenario[];
  runs: number;
  settings: RunSettings;
  environment: Readonly<Record<string, string | undefined>>;
  /** Prices from the command line, by model name. They win over the price list. */
  prices?: Readonly<Record<string, Price>>;
  /** For tests: a model to use in place of the one a choice names. */
  modelFor?: (choice: ModelChoice) => LanguageModel;
  /** For tests: the clock in milliseconds, and the date. */
  clock?: () => number;
  today?: Date;
  /** Called after each run, for progress. */
  progress?: (message: string) => void;
};

export const evaluate = async (request: EvaluationRequest): Promise<Evaluation> => {
  if (!Number.isInteger(request.runs) || request.runs < 1) throw new Error("runs must be a whole number of at least 1");
  // Every model is built before any scenario runs, so a missing key stops
  // the harness before it sends anything.
  const models = request.choices.map((choice) => ({ choice, model: request.modelFor?.(choice) ?? buildModel(choice, request.environment) }));
  const results: ModelRuns[] = [];
  for (const { choice, model } of models) {
    const runs: ModelRuns["runs"] = [];
    const settings: RunSettings = { ...request.settings, ...(choice.reasoning ? { reasoning: choice.reasoning } : {}) };
    for (const scenario of request.scenarios) {
      for (let run = 1; run <= request.runs; run += 1) {
        runs.push(await runScenario({ scenario, run, model, settings, ...(request.clock ? { clock: request.clock } : {}) }));
        request.progress?.(`${choice.name}: ${scenario.id}, run ${run} of ${request.runs}`);
      }
    }
    const price = request.prices?.[choice.name] ?? priceFor(choice.modelId);
    results.push({ model: choice.name, modelId: choice.modelId, settings, price, runs });
  }
  const today = request.today ?? new Date();
  const pad = (value: number) => String(value).padStart(2, "0");
  return {
    // The local date on the machine that ran it.
    date: `${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}`,
    settings: request.settings,
    runsPerScenario: request.runs,
    scenarios: request.scenarios.map((scenario) => scenario.id),
    models: results,
  };
};
