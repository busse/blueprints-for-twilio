// The evaluation harness's command line. It runs only when you run it:
//
//   npm run evaluate -- --model <name> [--model <name>] [--runs n] [--scenario <id>] [--out <dir>]
//                       [--reasoning manifest|off|low|default] [--no-streaming] [--price input,output[,cache-read[,cache-write]]]
//   npm run evaluate -- --compare <name>,<name>,... [the same flags]
//
// A model name can end in @manifest, @off, @low, or @default to set its
// reasoning alone. Several models give one report with a row each.
//
// --model dry runs the rule-based scripted model with no network and no
// key. Any other model sends the scripted, synthetic conversations to its
// provider. Keys come from the environment (see .env.example), never from
// a flag, and are never printed. The report goes to evaluation/results/ by
// default, which git ignores.

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { evaluate, loadScenarios } from "./evaluate";
import { parseModelChoice, requiredEnvironment, type ModelChoice } from "./models";
import { parsePrice, type Price } from "./pricing";
import { jsonReport, markdownReport, summarize } from "./report";
import type { RunSettings } from "./run";

export const DEFAULT_RUNS = 3;
export const DEFAULT_OUT = join(dirname(fileURLToPath(import.meta.url)), "results");

export type CliOptions = {
  models: ModelChoice[];
  runs: number;
  scenarioIds: string[];
  out: string;
  settings: RunSettings;
  prices: Record<string, Price>;
};

const USAGE =
  "Usage: npm run evaluate -- --model <dry | anthropic:<model id> | openai-compatible:<model id>> [--model ...] [--compare <name>,<name>] [--runs n] [--scenario <id>] [--out <dir>] [--reasoning manifest|off|low|default] [--no-streaming] [--price input,output[,cache-read[,cache-write]]]";

/** Reads the arguments after `npm run evaluate --`. Throws with the usage line on anything it can't read. */
export const parseArguments = (argv: readonly string[]): CliOptions => {
  const models: ModelChoice[] = [];
  const scenarioIds: string[] = [];
  const prices: Record<string, Price> = {};
  let runs = DEFAULT_RUNS;
  let out = DEFAULT_OUT;
  let reasoning: RunSettings["reasoning"] = "manifest";
  let streaming = true;
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = () => {
      const next = argv[index + 1];
      if (next === undefined || next.startsWith("--")) throw new Error(`${flag} needs a value. ${USAGE}`);
      index += 1;
      return next;
    };
    switch (flag) {
      case "--model":
        models.push(parseModelChoice(value()));
        break;
      case "--compare":
        // Several models in one run and one report, separated by commas.
        for (const name of value().split(",").map((part) => part.trim()).filter(Boolean)) models.push(parseModelChoice(name));
        break;
      case "--runs": {
        runs = Number(value());
        if (!Number.isInteger(runs) || runs < 1 || runs > 50) throw new Error("--runs must be a whole number from 1 to 50");
        break;
      }
      case "--scenario":
        scenarioIds.push(value());
        break;
      case "--out":
        out = resolve(value());
        break;
      case "--reasoning": {
        const chosen = value();
        if (chosen !== "manifest" && chosen !== "off" && chosen !== "low" && chosen !== "default") throw new Error("--reasoning must be manifest, off, low, or default");
        reasoning = chosen;
        break;
      }
      case "--no-streaming":
        streaming = false;
        break;
      case "--price": {
        // Applies to the model named before it.
        const last = models.at(-1);
        if (!last) throw new Error("--price goes after the --model it prices");
        prices[last.name] = parsePrice(value());
        break;
      }
      default:
        throw new Error(`unknown argument ${flag}. ${USAGE}`);
    }
  }
  if (models.length === 0) throw new Error(`name at least one --model. ${USAGE}`);
  return { models, runs, scenarioIds, out, settings: { reasoning, streaming }, prices };
};

export const main = async (argv: readonly string[], environment: Readonly<Record<string, string | undefined>>): Promise<number> => {
  let options: CliOptions;
  try {
    options = parseArguments(argv);
  } catch (error) {
    console.error(`[error] ${(error as Error).message}`);
    return 2;
  }
  const missing = options.models.flatMap((choice) => requiredEnvironment(choice).filter((variable) => !environment[variable]).map((variable) => `${choice.name} needs ${variable}`));
  if (missing.length > 0) {
    console.error(`[error] ${missing.join(". ")}. Set them in the environment and run the command again. Nothing was sent.`);
    return 2;
  }
  const all = loadScenarios();
  const unknown = options.scenarioIds.filter((id) => !all.some((scenario) => scenario.id === id));
  if (unknown.length > 0) {
    console.error(`[error] unknown scenario ${unknown.join(", ")}. Scenarios: ${all.map((scenario) => scenario.id).join(", ")}`);
    return 2;
  }
  const scenarios = options.scenarioIds.length > 0 ? all.filter((scenario) => options.scenarioIds.includes(scenario.id)) : all;
  const online = options.models.filter((choice) => !choice.offline);
  if (online.length > 0) {
    console.log(`Sending ${scenarios.length} synthetic conversations, ${options.runs} times each, to ${online.map((choice) => choice.name).join(", ")}.`);
  }
  const evaluation = await evaluate({
    choices: options.models,
    scenarios,
    runs: options.runs,
    settings: options.settings,
    environment,
    prices: options.prices,
    progress: (message) => console.log(message),
  });
  mkdirSync(options.out, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const markdownPath = join(options.out, `evaluation-${stamp}.md`);
  const jsonPath = join(options.out, `evaluation-${stamp}.json`);
  writeFileSync(markdownPath, markdownReport(evaluation));
  writeFileSync(jsonPath, jsonReport(evaluation));
  for (const summary of summarize(evaluation.models)) {
    console.log(`${summary.model}: ${summary.passedRuns} of ${summary.runs} runs passed`);
  }
  console.log(`Wrote ${markdownPath}`);
  console.log(`Wrote ${jsonPath}`);
  return 0;
};

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2), process.env).then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      console.error(`[error] ${error instanceof Error ? error.message : "the evaluation failed"}`);
      process.exitCode = 1;
    },
  );
}
