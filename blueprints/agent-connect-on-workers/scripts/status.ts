// Prints which .env values are set, without changing anything and without
// sending a request. Secrets show as "set" or "empty", never as values.
// make status calls this script. make run-local, make deploy, and
// scripts/tunnel.sh call it with --require-resources to check that setup
// has run.
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import {
  ACCOUNT_VARIABLES,
  MODEL_VARIABLES,
  PUBLIC_DOMAIN_VARIABLE,
  RESOURCE_VARIABLES,
  SECRET_VARIABLES,
  SIGNING_VARIABLES,
  secretValues,
  validateAccountSettings,
} from "./lib/configuration";
import { createFileEnvironmentStore, parseEnvironment, type EnvironmentStore, type EnvironmentValues } from "./lib/environment-file";
import { maskSecrets } from "./lib/output";

export const TELEMETRY_VARIABLE = "TAC_ANALYTICS_DISABLED";

/** Variables whose values are shown as set or empty only. The API key sid is a credential too. */
const HIDDEN_VARIABLES: readonly string[] = [...SECRET_VARIABLES, RESOURCE_VARIABLES.apiKey];

const SECTIONS: ReadonlyArray<{ title: string; variables: readonly string[] }> = [
  { title: "Section 1, filled in by you", variables: [...Object.values(ACCOUNT_VARIABLES), TELEMETRY_VARIABLE] },
  { title: "Section 2, written by make setup-twilio", variables: [...Object.values(RESOURCE_VARIABLES), ...Object.values(SIGNING_VARIABLES)] },
  { title: "Section 3, written by make setup-twilio DOMAIN=<host> and make update-webhooks", variables: [PUBLIC_DOMAIN_VARIABLE] },
  { title: "Section 4, the assistant's model, set by you", variables: Object.values(MODEL_VARIABLES) },
];

const describeValue = (variable: string, environment: EnvironmentValues): string => {
  const value = environment[variable] ?? "";
  if (value === "") return "empty";
  return HIDDEN_VARIABLES.includes(variable) ? "set" : value;
};

/** The status report as lines of text. */
export const statusLines = (environment: EnvironmentValues): string[] => {
  const lines = SECTIONS.flatMap(({ title, variables }) => [
    title,
    ...variables.map((variable) => `  ${variable.padEnd(44)} ${describeValue(variable, environment)}`),
  ]);
  const warnings = environment[TELEMETRY_VARIABLE] === "true"
    ? []
    : [`Warning: ${TELEMETRY_VARIABLE} is not true, so the Agent Connect SDK sends usage telemetry.`];
  return [...lines, ...warnings].map((line) => maskSecrets(line, secretValues(environment)));
};

/** Problems that stop make run-local and make deploy before they start. */
export const resourceProblems = (environment: EnvironmentValues): string[] => {
  const validation = validateAccountSettings(environment);
  const accountProblems = validation.ok ? [] : validation.problems;
  const missing = Object.values(RESOURCE_VARIABLES).filter((variable) => (environment[variable] ?? "") === "");
  return missing.length === 0
    ? accountProblems
    : [...accountProblems, `${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} empty in .env. Run make setup-twilio first.`];
};

export const runStatus = (argumentList: readonly string[], store: EnvironmentStore, write: (line: string) => void): number => {
  const text = store.read();
  if (text === "") {
    write("Error: .env does not exist. Run make setup-environment first.");
    return 1;
  }
  const environment = parseEnvironment(text);
  if (argumentList.includes("--require-resources")) {
    const problems = resourceProblems(environment);
    problems.forEach((problem) => write(`Error: ${problem}`));
    return problems.length === 0 ? 0 : 1;
  }
  statusLines(environment).forEach((line) => write(line));
  return 0;
};

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (invokedDirectly) {
  process.exitCode = runStatus(
    process.argv.slice(2),
    createFileEnvironmentStore(resolve(process.cwd(), ".env")),
    (line) => console.log(line),
  );
}
