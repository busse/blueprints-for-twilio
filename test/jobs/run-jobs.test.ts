// make run-jobs (scripts/run-jobs.ts): its arguments, the summary lines it
// reads from wrangler's log, and one run against a fake dev server. Nothing
// here starts wrangler or reaches the network.

import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { APPROVAL_JOBS_CRON } from "../../src/approvals/jobs";
import {
  DEFAULT_WAIT_MS,
  devLogPath,
  hasEverySummary,
  parseRunJobsArguments,
  runJobs,
  scheduledUrl,
  summaryLinesOf,
  type RunJobsOptions,
} from "../../scripts/run-jobs";

const ROOT = "/repository";

describe("parseRunJobsArguments", () => {
  const parse = (argv: string[], environment: Record<string, string | undefined> = {}) => parseRunJobsArguments(argv, environment, ROOT);

  it("defaults to port 8787 and the log make dev writes for it", () => {
    expect(parse([])).toEqual({ kind: "run", options: { port: 8787, logPath: devLogPath(ROOT, 8787), waitMs: DEFAULT_WAIT_MS } });
    expect(devLogPath(ROOT, 8787)).toBe("/repository/.wrangler/logs/dev-8787.log");
  });

  it("takes the port from --port, either spelling, ahead of DEV_PORT", () => {
    expect(parse(["--port", "8791"], { DEV_PORT: "9000" })).toMatchObject({ kind: "run", options: { port: 8791, logPath: devLogPath(ROOT, 8791) } });
    expect(parse(["--port=8791"])).toMatchObject({ kind: "run", options: { port: 8791 } });
    expect(parse([], { DEV_PORT: " 8791 " })).toMatchObject({ kind: "run", options: { port: 8791 } });
  });

  it("takes a log path and a wait", () => {
    expect(parse(["--log", "/elsewhere/dev.log", "--wait-ms", "250"])).toMatchObject({ kind: "run", options: { logPath: "/elsewhere/dev.log", waitMs: 250 } });
    expect(parse(["--wait-ms=0"])).toMatchObject({ kind: "run", options: { waitMs: 0 } });
  });

  it.each([
    [["--port", "0"], "--port must be a whole number from 1 to 65535"],
    [["--port", "65536"], "--port must be a whole number from 1 to 65535"],
    [["--port", "87a7"], "--port must be a whole number from 1 to 65535"],
    [["--port"], "--port needs a value."],
    [["--port", "--log", "x"], "--port needs a value."],
    [["--port="], "--port needs a value."],
    [["--wait-ms", "60001"], "--wait-ms must be a whole number from 0 to 60000."],
    [["--wait-ms", "-5"], "--wait-ms must be a whole number from 0 to 60000."],
    [["--cron", "0 3 * * *"], 'Unknown argument "--cron".'],
    [["8791"], 'Unknown argument "8791".'],
  ])("refuses %j", (argv, message) => {
    const parsed = parse(argv);
    expect(parsed.kind).toBe("error");
    if (parsed.kind === "error") expect(parsed.message).toContain(message);
  });

  it("refuses a DEV_PORT that isn't a port, and answers --help", () => {
    expect(parse([], { DEV_PORT: "eighty" })).toMatchObject({ kind: "error" });
    expect(parse(["--help"])).toEqual({ kind: "help" });
    expect(parse(["--port", "8791", "-h"])).toEqual({ kind: "help" });
  });

  it("never lets a caller choose the cron, since any other cron runs the reset job", () => {
    expect(scheduledUrl(8791, "/cdn-cgi/local/scheduled")).toBe(`http://127.0.0.1:8791/cdn-cgi/local/scheduled?cron=${encodeURIComponent(APPROVAL_JOBS_CRON)}`);
  });
});

describe("summaryLinesOf", () => {
  it("picks each job's line out of wrangler's log entries, in order", () => {
    const log = [
      "--- 2026-12-11T19:00:00.000Z log",
      '{"event":"intelligence.received"}',
      "---",
      "--- 2026-12-11T19:00:01.000Z log",
      "stuck sends: reminders requeued 0, closed 0, approval texts requeued 0, closed 0",
      "---",
      "--- 2026-12-11T19:00:01.100Z log",
      "approvals: expired 1, texts sent 0, failed 0, skipped 0, held 0",
      "---",
      "--- 2026-12-11T19:00:01.200Z log",
      "reminders: scheduled 2, released 0, placed 0, failed 0, channels none",
      "---",
    ].join("\n");
    const lines = summaryLinesOf(log);
    expect(lines).toEqual([
      "stuck sends: reminders requeued 0, closed 0, approval texts requeued 0, closed 0",
      "approvals: expired 1, texts sent 0, failed 0, skipped 0, held 0",
      "reminders: scheduled 2, released 0, placed 0, failed 0, channels none",
    ]);
    expect(hasEverySummary(lines)).toBe(true);
    expect(hasEverySummary(lines.slice(1))).toBe(false);
  });
});

describe("runJobs", () => {
  const directories: string[] = [];
  afterEach(() => {
    for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
  });

  const setup = (initialLog: string | null) => {
    const directory = mkdtempSync(join(tmpdir(), "run-jobs-"));
    directories.push(directory);
    const logPath = join(directory, "dev-8791.log");
    if (initialLog !== null) writeFileSync(logPath, initialLog);
    const options: RunJobsOptions = { port: 8791, logPath, waitMs: 500 };
    const printed: string[] = [];
    const requested: string[] = [];
    return { logPath, options, printed, requested };
  };

  it("triggers the run and prints only the summaries written after it", async () => {
    const run = setup("--- old log\napprovals: expired 9, texts sent 0, failed 0, skipped 0, held 0\n---\n");
    const code = await runJobs(run.options, {
      fetch: (async (url: string) => {
        run.requested.push(url);
        appendFileSync(run.logPath, "--- now log\nstuck sends: reminders requeued 0, closed 0, approval texts requeued 0, closed 0\n---\n");
        appendFileSync(run.logPath, "--- now log\napprovals: expired 1, texts sent 0, failed 0, skipped 0, held 0\n---\n");
        appendFileSync(run.logPath, "--- now log\nreminders: scheduled 0, released 0, placed 0, failed 0, channels none\n---\n");
        return new Response("ok", { status: 200 });
      }) as typeof fetch,
      print: (line) => run.printed.push(line),
      sleep: async () => undefined,
    });
    expect(code).toBe(0);
    expect(run.requested).toEqual([scheduledUrl(8791, "/cdn-cgi/local/scheduled")]);
    expect(run.printed).toEqual([
      'Ran the scheduled jobs on port 8791 (cron "* * * * *"): ok.',
      "  stuck sends: reminders requeued 0, closed 0, approval texts requeued 0, closed 0",
      "  approvals: expired 1, texts sent 0, failed 0, skipped 0, held 0",
      "  reminders: scheduled 0, released 0, placed 0, failed 0, channels none",
    ]);
  });

  it("falls back to the older route, and reports a failed run and the jobs that logged nothing", async () => {
    const run = setup("");
    const code = await runJobs(run.options, {
      fetch: (async (url: string) => {
        run.requested.push(url);
        if (url.includes("/cdn-cgi/local/")) return new Response("not found", { status: 404 });
        appendFileSync(run.logPath, "--- now log\nstuck sends: reminders requeued 0, closed 0, approval texts requeued 0, closed 0\n---\n");
        return new Response("exception", { status: 500 });
      }) as typeof fetch,
      print: (line) => run.printed.push(line),
      sleep: async () => undefined,
    });
    expect(code).toBe(1);
    expect(run.requested.map((url) => new URL(url).pathname)).toEqual(["/cdn-cgi/local/scheduled", "/cdn-cgi/handler/scheduled"]);
    expect(run.printed[0]).toBe('Ran the scheduled jobs on port 8791 (cron "* * * * *"): failed, exception.');
    expect(run.printed.at(-1)).toBe("No summary from approvals, reminders. A job that failed says why in the make dev terminal.");
  });

  it("says so when no dev server answers, and points at the terminal when there's no log file", async () => {
    const down = setup(null);
    const refused = await runJobs(down.options, {
      fetch: (async () => {
        throw new TypeError("fetch failed");
      }) as typeof fetch,
      print: (line) => down.printed.push(line),
      sleep: async () => undefined,
    });
    expect(refused).toBe(1);
    expect(down.printed).toEqual(["[error] No dev server answered on port 8791. Start one with make dev, or pass the port it uses with --port."]);

    const noLog = setup(null);
    const code = await runJobs(noLog.options, {
      fetch: (async () => new Response("ok")) as typeof fetch,
      print: (line) => noLog.printed.push(line),
      sleep: async () => undefined,
    });
    expect(code).toBe(0);
    expect(noLog.printed[1]).toContain("Each job's summary is in the make dev terminal.");
  });
});
