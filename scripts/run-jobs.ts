// make run-jobs: runs the Worker's scheduled jobs once on the running dev
// server and prints each job's one-line summary.
//
// wrangler dev never fires a cron by itself, so locally the stuck-send
// sweep, proposal expiry and approval texts, and reminders run only when
// something triggers them. This script asks the dev server to run the
// scheduled handler once, for the one cron wrangler.toml registers. Any
// other cron would run the reset job, which wipes the firms' data, so the
// script never sends one.
//
// The jobs write their summaries to the Worker's log, not to the response.
// scripts/dev.sh points wrangler's log file at .wrangler/logs/dev-<port>.log,
// so this script notes where that file ends, triggers the run, and prints
// the summary lines written after that point.
//
//   npm run jobs:run
//   npm run jobs:run -- --port 8791
//   make run-jobs DEV_PORT=8791

import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { APPROVAL_JOBS_CRON } from "../src/approvals/jobs";

export const DEFAULT_DEV_PORT = 8787;
export const DEFAULT_WAIT_MS = 5_000;
export const MAX_WAIT_MS = 60_000;

/** The beginnings of the lines the scheduled jobs log, one job each. */
export const SUMMARY_PREFIXES = ["stuck sends:", "approvals:", "reminders:", "demo reset:"] as const;

/** The jobs that log a summary on every run. The demo reset logs only when DEMO_LINE is on. */
export const EXPECTED_SUMMARIES = ["stuck sends:", "approvals:", "reminders:"] as const;

export type RunJobsOptions = {
  port: number;
  /** The wrangler log file scripts/dev.sh starts the dev server with. */
  logPath: string;
  /** How long to wait for the summaries after the run answers. */
  waitMs: number;
};

export type ParsedArguments = { kind: "run"; options: RunJobsOptions } | { kind: "help" } | { kind: "error"; message: string };

export const USAGE = [
  "Usage: npm run jobs:run -- [--port <port>] [--log <path>] [--wait-ms <milliseconds>]",
  "",
  "Runs the Worker's scheduled jobs once on the dev server that make dev started, and prints each job's summary.",
  `  --port     the dev server's port (default DEV_PORT, or ${DEFAULT_DEV_PORT})`,
  "  --log      the wrangler log file make dev writes (default .wrangler/logs/dev-<port>.log)",
  `  --wait-ms  how long to wait for the summaries (default ${DEFAULT_WAIT_MS}, at most ${MAX_WAIT_MS})`,
].join("\n");

const portOf = (value: string): number | null => (/^[0-9]{1,5}$/.test(value) && Number(value) >= 1 && Number(value) <= 65_535 ? Number(value) : null);

/** The default log file for a port, as scripts/dev.sh names it. */
export const devLogPath = (repositoryRoot: string, port: number): string => join(repositoryRoot, ".wrangler", "logs", `dev-${port}.log`);

/**
 * Reads the arguments. The port comes from --port, then DEV_PORT, then
 * 8787. Every value is checked, and an unknown argument is an error, so a
 * mistyped option never runs the jobs somewhere else.
 */
export const parseRunJobsArguments = (argv: readonly string[], environment: Readonly<Record<string, string | undefined>>, repositoryRoot: string): ParsedArguments => {
  let port: number | null = null;
  let logPath: string | null = null;
  let waitMs = DEFAULT_WAIT_MS;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index] ?? "";
    if (argument === "--help" || argument === "-h") return { kind: "help" };
    const [name, inlineValue] = argument.startsWith("--") && argument.includes("=") ? [argument.slice(0, argument.indexOf("=")), argument.slice(argument.indexOf("=") + 1)] : [argument, undefined];
    if (name !== "--port" && name !== "--log" && name !== "--wait-ms") return { kind: "error", message: `Unknown argument ${JSON.stringify(argument)}.` };
    const value = inlineValue ?? argv[index + 1];
    if (inlineValue === undefined) index += 1;
    if (value === undefined || value === "" || (inlineValue === undefined && value.startsWith("--"))) return { kind: "error", message: `${name} needs a value.` };
    if (name === "--port") {
      port = portOf(value);
      if (port === null) return { kind: "error", message: `--port must be a whole number from 1 to 65535, not ${JSON.stringify(value)}.` };
    } else if (name === "--log") {
      logPath = resolve(value);
    } else {
      if (!/^[0-9]{1,6}$/.test(value) || Number(value) > MAX_WAIT_MS) return { kind: "error", message: `--wait-ms must be a whole number from 0 to ${MAX_WAIT_MS}.` };
      waitMs = Number(value);
    }
  }
  if (port === null) {
    const fromEnvironment = environment["DEV_PORT"]?.trim();
    if (fromEnvironment) {
      port = portOf(fromEnvironment);
      if (port === null) return { kind: "error", message: `DEV_PORT must be a whole number from 1 to 65535, not ${JSON.stringify(fromEnvironment)}.` };
    } else {
      port = DEFAULT_DEV_PORT;
    }
  }
  return { kind: "run", options: { port, logPath: logPath ?? devLogPath(repositoryRoot, port), waitMs } };
};

/**
 * The job summaries in a piece of wrangler's log file. Each entry is
 * written as a "--- <time> <level>" line, the message, and a "---" line.
 * Only messages that start with a job's prefix are returned, in order.
 */
export const summaryLinesOf = (logText: string): string[] =>
  logText
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => SUMMARY_PREFIXES.some((prefix) => line.startsWith(prefix)));

/** True once every job that logs on each run has logged. */
export const hasEverySummary = (lines: readonly string[]): boolean =>
  EXPECTED_SUMMARIES.every((prefix) => lines.some((line) => line.startsWith(prefix)));

/** The scheduled-event paths, newest wrangler first. */
export const SCHEDULED_PATHS = ["/cdn-cgi/local/scheduled", "/cdn-cgi/handler/scheduled"] as const;

export const scheduledUrl = (port: number, path: string): string => `http://127.0.0.1:${port}${path}?cron=${encodeURIComponent(APPROVAL_JOBS_CRON)}`;

const sizeOf = (path: string): number => (existsSync(path) ? statSync(path).size : 0);

const readFrom = (path: string, offset: number): string => (existsSync(path) ? readFileSync(path).subarray(offset).toString("utf8") : "");

export type RunDependencies = {
  fetch: typeof fetch;
  print: (line: string) => void;
  sleep: (milliseconds: number) => Promise<void>;
};

/** Triggers one run and prints the summaries. Answers the exit code. */
export const runJobs = async (options: RunJobsOptions, dependencies: RunDependencies): Promise<number> => {
  const { print } = dependencies;
  const logFound = existsSync(options.logPath);
  const start = sizeOf(options.logPath);
  let response: Response | null = null;
  for (const path of SCHEDULED_PATHS) {
    try {
      response = await dependencies.fetch(scheduledUrl(options.port, path), { method: "GET" });
    } catch {
      print(`[error] No dev server answered on port ${options.port}. Start one with make dev, or pass the port it uses with --port.`);
      return 1;
    }
    if (response.status !== 404) break;
  }
  if (!response || response.status === 404) {
    print(`[error] The server on port ${options.port} has no scheduled-event route. Is it the wrangler dev server make dev started?`);
    return 1;
  }
  const outcome = (await response.text()).trim().split("\n")[0]?.slice(0, 200) ?? "";
  print(`Ran the scheduled jobs on port ${options.port} (cron "${APPROVAL_JOBS_CRON}"): ${response.ok ? "ok" : `failed, ${outcome || `HTTP ${response.status}`}`}.`);

  if (!logFound) {
    print(`No log file at ${options.logPath}. Each job's summary is in the make dev terminal. A dev server started by make dev writes them to this file as well.`);
    return response.ok ? 0 : 1;
  }
  let lines: string[] = [];
  for (let waited = 0; ; waited += 100) {
    lines = summaryLinesOf(readFrom(options.logPath, start));
    if (hasEverySummary(lines) || waited >= options.waitMs) break;
    await dependencies.sleep(100);
  }
  for (const line of lines) print(`  ${line}`);
  const missing = EXPECTED_SUMMARIES.filter((prefix) => !lines.some((line) => line.startsWith(prefix)));
  if (missing.length > 0) {
    print(`No summary from ${missing.map((prefix) => prefix.replace(":", "")).join(", ")}. A job that failed says why in the make dev terminal.`);
  }
  return response.ok && missing.length === 0 ? 0 : 1;
};

export const main = async (argv: readonly string[]): Promise<number> => {
  const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const parsed = parseRunJobsArguments(argv, process.env, repositoryRoot);
  if (parsed.kind === "help") {
    console.log(USAGE);
    return 0;
  }
  if (parsed.kind === "error") {
    console.error(`[error] ${parsed.message}`);
    console.error(USAGE);
    return 2;
  }
  return runJobs(parsed.options, {
    fetch,
    print: (line) => console.log(line),
    sleep: (milliseconds) => new Promise((done) => setTimeout(done, milliseconds)),
  });
};

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
