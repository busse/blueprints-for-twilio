// The test stack's run lock (scripts/test-stack-lock.sh) lets one
// `npm run test:stack` use the test stack at a time. These tests run the
// real script in bash against a lock directory in a temporary folder.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const lockScript = join(root, "scripts", "test-stack-lock.sh");

let folder = "";
let lock = "";

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "test-stack-lock-"));
  lock = join(folder, "run.lock");
});

afterEach(() => {
  rmSync(folder, { recursive: true, force: true });
});

/** A bash script that takes the lock, then runs `body`. */
const holderScript = (body: string): string =>
  `set -euo pipefail\nsource "${lockScript}"\ntake_test_stack_lock example-test\n${body}\n`;

const runHolder = (body: string, wait: string) =>
  spawnSync("bash", ["-c", holderScript(body)], {
    encoding: "utf8",
    env: { ...process.env, TEST_STACK_LOCK: lock, TEST_STACK_LOCK_WAIT: wait },
  });

/** Resolves once `condition` holds, polling the file system. */
const waitFor = async (condition: () => boolean, what: string): Promise<void> => {
  const deadline = Date.now() + 20_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};

/** The owner file of a lock held by a process that has exited. */
const ownerOfExitedProcess = (): string => {
  const exited = spawnSync("bash", ["-c", "echo $$"], { encoding: "utf8" });
  return `pid=${exited.stdout.trim()}\nstarted=Thu Jan  1 00:00:00 1970\ncheckout=/nowhere\n`;
};

describe("the test stack lock", () => {
  it("is held while the run goes and removed when it exits", () => {
    const result = runHolder(`test -f "${lock}/owner" && grep -q "^pid=$$" "${lock}/owner" && echo held`, "0");
    expect(result.stdout).toContain("held");
    expect(result.status).toBe(0);
    expect(existsSync(lock)).toBe(false);
  });

  it("is removed when the run fails", () => {
    const result = runHolder("false", "0");
    expect(result.status).toBe(1);
    expect(existsSync(lock)).toBe(false);
  });

  it("refuses a second run while the first holds it, when told not to wait", async () => {
    const release = join(folder, "release");
    const first = spawn("bash", ["-c", holderScript(`while [ ! -e "${release}" ]; do sleep 0.05; done`)], {
      env: { ...process.env, TEST_STACK_LOCK: lock, TEST_STACK_LOCK_WAIT: "0" },
    });
    const firstExit = new Promise<number | null>((resolve) => first.on("exit", resolve));
    await waitFor(() => existsSync(join(lock, "owner")), "the first run to take the lock");

    const second = runHolder("echo ran", "0");
    expect(second.status).toBe(75);
    expect(second.stdout).not.toContain("ran");
    expect(second.stderr).toContain("another test stack run holds the lock");
    expect(second.stderr).toContain(lock);

    writeFileSync(release, "");
    expect(await firstExit).toBe(0);
    expect(existsSync(lock)).toBe(false);
  });

  it("makes a second run wait until the first one ends", async () => {
    const release = join(folder, "release");
    const order = join(folder, "order");
    const environment = { ...process.env, TEST_STACK_LOCK: lock, TEST_STACK_LOCK_WAIT: "60" };
    const first = spawn(
      "bash",
      ["-c", holderScript(`while [ ! -e "${release}" ]; do sleep 0.05; done\necho first >>"${order}"`)],
      { env: environment },
    );
    const firstExit = new Promise<number | null>((resolve) => first.on("exit", resolve));
    await waitFor(() => existsSync(join(lock, "owner")), "the first run to take the lock");

    let secondOutput = "";
    const second = spawn("bash", ["-c", holderScript(`echo second >>"${order}"`)], { env: environment });
    second.stdout.on("data", (chunk: Buffer) => (secondOutput += chunk.toString()));
    const secondExit = new Promise<number | null>((resolve) => second.on("exit", resolve));
    await waitFor(() => secondOutput.includes("Waiting up to 60 seconds"), "the second run to start waiting");
    expect(existsSync(order)).toBe(false);

    writeFileSync(release, "");
    expect(await firstExit).toBe(0);
    expect(await secondExit).toBe(0);
    expect(readFileSync(order, "utf8")).toBe("first\nsecond\n");
    expect(existsSync(lock)).toBe(false);
  });

  it("removes and takes a lock whose owner has exited", () => {
    mkdirSync(lock);
    writeFileSync(join(lock, "owner"), ownerOfExitedProcess());
    const result = runHolder("echo ran", "0");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Removed a stale test stack lock");
    expect(result.stdout).toContain("ran");
    expect(existsSync(lock)).toBe(false);
  });

  it("removes a lock that never got an owner file within a minute", () => {
    mkdirSync(lock);
    // A fixed past date, so the test holds whatever the clock reads.
    const longAgo = new Date("2026-01-05T12:00:00Z");
    utimesSync(lock, longAgo, longAgo);
    const result = runHolder("echo ran", "0");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("ran");
  });

  it("leaves a lock alone that was made a moment ago and has no owner file yet", () => {
    mkdirSync(lock);
    const result = runHolder("echo ran", "0");
    expect(result.status).toBe(75);
    expect(existsSync(lock)).toBe(true);
  });

  it("is taken by the stack suite runner before it starts or resets the test stack", () => {
    const runner = readFileSync(join(root, "scripts", "run-stack-tests.sh"), "utf8");
    const lines = runner.split("\n");
    const firstLine = (pattern: RegExp): number => lines.findIndex((line) => pattern.test(line));
    const take = firstLine(/^take_test_stack_lock /);
    expect(take).toBeGreaterThan(0);
    expect(take).toBeLessThan(firstLine(/^\s*supabase start /));
    expect(take).toBeLessThan(firstLine(/^\s*supabase db reset /));
  });
});
