// Shared command-line plumbing for setup, status, and destroy. The run
// functions take every outside effect as a dependency, and only `main`
// below wires them to the real network, clock, and console.

import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { type FallbackSettings, fallbackAnnouncement } from "./credentials";
import { environmentFileExists, readEnvironmentFile } from "./env-file";
import { FIRM_SLUGS } from "./firms";
import type { Output } from "./output";
import type { HttpFunction } from "./twilio-api";

export type RunDependencies = {
  http: HttpFunction;
  wait: (milliseconds: number) => Promise<void>;
  write: (line: string) => void;
  environmentPath: string;
  /** Defaults to FIRM_SLUGS. Tests pass other lists. */
  firms?: readonly string[];
  pollMaxAttempts?: number;
  pollIntervalMilliseconds?: number;
};

export const DEFAULT_POLL_MAX_ATTEMPTS = 30;
export const DEFAULT_POLL_INTERVAL_MILLISECONDS = 2000;

export const firmsOf = (dependencies: RunDependencies): readonly string[] =>
  dependencies.firms ?? FIRM_SLUGS;

export type ParsedArguments = {
  flags: Set<string>;
  options: Map<string, string>;
  problems: string[];
};

/** Parses `--flag` and `--option value` arguments against the allowed names. */
export const parseArguments = (
  argumentList: readonly string[],
  allowedFlags: readonly string[],
  allowedOptions: readonly string[],
): ParsedArguments => {
  const flags = new Set<string>();
  const options = new Map<string, string>();
  const problems: string[] = [];
  for (let index = 0; index < argumentList.length; index += 1) {
    const argument = argumentList[index] ?? "";
    const [name, inlineValue] = argument.split(/=(.*)/s, 2) as [string, string | undefined];
    if (allowedFlags.includes(name) && inlineValue === undefined) {
      flags.add(name);
    } else if (allowedOptions.includes(name)) {
      const value = inlineValue ?? argumentList[index + 1];
      if (inlineValue === undefined) index += 1;
      if (value === undefined || value.length === 0 || value.startsWith("--")) {
        problems.push(`${name} needs a value.`);
      } else {
        options.set(name, value);
      }
    } else {
      problems.push(`Unknown argument "${argument}".`);
    }
  }
  return { flags, options, problems };
};

/** Reads .env, or reports that it's missing and returns null. */
export const loadEnvironment = (
  dependencies: RunDependencies,
  output: Output,
): Map<string, string> | null => {
  if (!environmentFileExists(dependencies.environmentPath)) {
    output.error(
      `No .env file at ${dependencies.environmentPath}. Run make setup-environment to create one from .env.example, then fill in section 1.`,
    );
    return null;
  }
  return readEnvironmentFile(dependencies.environmentPath);
};

export const reportProblems = (output: Output, problems: readonly string[]): void => {
  output.error(
    problems.length === 1
      ? "Fix this before running again. No Twilio API call was made."
      : `Fix these ${problems.length} problems before running again. No Twilio API call was made.`,
  );
  for (const problem of problems) output.plain(`  - ${problem}`);
};

/** Fallback rules for a run, with the one line printed each time the auth token stands in. */
export const fallbackSettingsFor = (output: Output, allowed: boolean): FallbackSettings => ({
  allowed,
  announce: (callName, status) => output.warn(fallbackAnnouncement(callName, status)),
});

export const defaultDependencies = (environmentPath: string): RunDependencies => ({
  http: (url, request) => fetch(url, request),
  wait: (milliseconds) => new Promise((resolveWait) => setTimeout(resolveWait, milliseconds)),
  write: (line) => console.log(line),
  environmentPath,
});

export const isInvokedDirectly = (moduleUrl: string): boolean =>
  process.argv[1] !== undefined && moduleUrl === pathToFileURL(resolve(process.argv[1])).href;

/** `--env-file <path>` overrides the default of `.env` in the working directory. */
export const environmentPathFrom = (argumentList: readonly string[]): string => {
  const index = argumentList.indexOf("--env-file");
  const inline = argumentList.find((argument) => argument.startsWith("--env-file="));
  const path = inline?.slice("--env-file=".length) ?? (index >= 0 ? argumentList[index + 1] : undefined);
  return resolve(path ?? ".env");
};
