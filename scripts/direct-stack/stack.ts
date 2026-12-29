// Starts, stops, and migrates the working database without Docker.
//
//   npx tsx scripts/direct-stack/stack.ts start|stop|status|migrate
//
// docs/local-database.md explains when to use it.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { applyMigrations } from "./database";
import { fetchPrograms } from "./downloads";
import { supervisorEnvironment } from "./environment";
import { PATHS, PORTS, REPOSITORY_ROOT, STACK_FOLDER } from "./settings";

const SUPERVISOR = join(dirname(fileURLToPath(import.meta.url)), "supervisor.ts");
const pause = (milliseconds: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, milliseconds));

/** The supervisor's process id, or null when it isn't running. A reused id of some other program doesn't count. */
const runningProcessId = (): number | null => {
  if (!existsSync(PATHS.processId)) return null;
  const processId = Number(readFileSync(PATHS.processId, "utf8"));
  if (!Number.isInteger(processId) || processId <= 1) return null;
  try {
    const command = execFileSync("ps", ["-p", String(processId), "-o", "command="], { encoding: "utf8" });
    return command.includes(SUPERVISOR) ? processId : null;
  } catch {
    return null;
  }
};

/** This stack's own programs, by the folder they were started from. Another checkout's are not in the list. */
const programProcessIds = (): number[] =>
  execFileSync("ps", ["-axo", "pid=,command="], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
    .split("\n")
    .map((line) => /^\s*(\d+)\s+(.*)$/.exec(line))
    .filter((match) => match?.[2]?.startsWith(`${PATHS.downloads}/`))
    .map((match) => Number(match?.[1]));

/** Ends programs left running by a supervisor that was killed before it could stop them. */
const endLeftovers = async (): Promise<number> => {
  const leftovers = programProcessIds();
  for (const processId of leftovers) {
    try {
      process.kill(processId, "SIGINT");
    } catch {
      // It ended by itself in the meantime.
    }
  }
  const deadline = Date.now() + 20_000;
  while (programProcessIds().length > 0) {
    if (Date.now() > deadline) throw new Error(`These programs did not stop: ${programProcessIds().join(", ")}.`);
    await pause(200);
  }
  return leftovers.length;
};

const portIsTaken = (port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });

const start = async (): Promise<void> => {
  if (runningProcessId() !== null) {
    console.log("The direct stack is already running.");
    return;
  }
  await endLeftovers();
  for (const port of Object.values(PORTS)) {
    if (await portIsTaken(port)) {
      throw new Error(`Port ${port} is already in use. If the Docker stack is running, stop it with supabase stop, then start this one again.`);
    }
  }
  mkdirSync(STACK_FOLDER, { recursive: true, mode: 0o700 });
  mkdirSync(PATHS.logs, { recursive: true });
  await fetchPrograms();
  rmSync(PATHS.status, { force: true });
  const logPath = join(PATHS.logs, "stack.log");
  const log = openSync(logPath, "w");
  const supervisor = spawn(process.execPath, ["--import", "tsx", SUPERVISOR], { cwd: REPOSITORY_ROOT, detached: true, stdio: ["ignore", log, log], env: supervisorEnvironment() });
  if (supervisor.pid === undefined) throw new Error("The direct stack did not start.");
  writeFileSync(PATHS.processId, String(supervisor.pid));
  supervisor.unref();
  const deadline = Date.now() + 90_000;
  while (!existsSync(PATHS.status)) {
    if (supervisor.exitCode !== null || Date.now() > deadline) {
      throw new Error(`The direct stack did not start:\n${readFileSync(logPath, "utf8").trim()}`);
    }
    await pause(200);
  }
  console.log(`The working database is running without Docker, at http://127.0.0.1:${PORTS.api}. Its data stays in ${STACK_FOLDER}.`);
};

const stop = async (): Promise<void> => {
  const processId = runningProcessId();
  if (processId === null) {
    const count = await endLeftovers();
    console.log(count === 0 ? "The direct stack is not running." : "The direct stack stopped. Its data stays for the next start.");
    return;
  }
  process.kill(processId, "SIGTERM");
  const deadline = Date.now() + 40_000;
  while (runningProcessId() !== null) {
    if (Date.now() > deadline) throw new Error(`The direct stack did not stop. Its process id is ${processId}.`);
    await pause(200);
  }
  console.log("The direct stack stopped. Its data stays for the next start.");
};

/** Exits 1 when the stack is down, so a script can ask. Prints no key. */
const status = (): void => {
  const isUp = runningProcessId() !== null && existsSync(PATHS.status);
  console.log(isUp ? "The direct stack is running." : "The direct stack is not running.");
  if (!isUp) process.exitCode = 1;
};

const migrate = async (): Promise<void> => {
  if (runningProcessId() === null) throw new Error("The direct stack is not running. Run make db-start-direct first.");
  const count = await applyMigrations();
  console.log(count === 0 ? "The database is up to date." : `Applied ${count} migrations.`);
};

const commands: Record<string, () => Promise<void> | void> = { start, stop, status, migrate };
const command = commands[process.argv[2] ?? ""];
if (!command) {
  console.error("Usage: npx tsx scripts/direct-stack/stack.ts start|stop|status|migrate");
  process.exit(2);
}
try {
  await command();
} catch (error) {
  console.error(`error: ${(error as Error).message}`);
  process.exit(1);
}
