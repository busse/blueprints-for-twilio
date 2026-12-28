// The local stack's address and keys, read from the Supabase CLI or from the
// database that runs without Docker (scripts/direct-database.ts), and the
// fictional accounts from supabase/seed.sql. Every value here exists only
// on this machine's stack. The scripts and the tests share it.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const BLUEPRINT_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

export type LocalStack = { apiUrl: string; anonKey: string; serviceRoleKey: string; jwtSecret: string };

export const DIRECT_FOLDER = join(BLUEPRINT_ROOT, ".direct-database");
export const DIRECT_STATUS = join(DIRECT_FOLDER, "status.json");

type DirectStatus = Record<"API_URL" | "ANON_KEY" | "SERVICE_ROLE_KEY" | "JWT_SECRET", string> & { processId: number };

/** What the database that runs without Docker wrote when it started, or null when it isn't running. */
export const readDirectStatus = (): DirectStatus | null => {
  if (!existsSync(DIRECT_STATUS)) return null;
  try {
    const status = JSON.parse(readFileSync(DIRECT_STATUS, "utf8")) as DirectStatus;
    // After a crash or a restart of the computer the file is still there, and its process id may belong to another program.
    const command = execFileSync("ps", ["-p", String(status.processId), "-o", "command="], { encoding: "utf8" });
    return command.includes(join(BLUEPRINT_ROOT, "scripts", "direct-database.ts")) ? status : null;
  } catch {
    return null;
  }
};

export const NOT_RUNNING = "The local Supabase stack isn't running. Run make db-start first, or make db-start-direct on a Mac with Apple silicon without Docker.";

/** This blueprint's stack on port 54491. Throws with the fix when it isn't running. */
const stack = (): LocalStack => {
  const direct = readDirectStatus();
  if (direct) return { apiUrl: direct.API_URL, anonKey: direct.ANON_KEY, serviceRoleKey: direct.SERVICE_ROLE_KEY, jwtSecret: direct.JWT_SECRET };
  let status: Record<string, string>;
  try {
    status = JSON.parse(execFileSync("supabase", ["status", "-o", "json"], { cwd: BLUEPRINT_ROOT, stdio: ["ignore", "pipe", "ignore"] }).toString()) as Record<string, string>;
  } catch {
    throw new Error(NOT_RUNNING);
  }
  const apiUrl = status["API_URL"] ?? "";
  if (!apiUrl.endsWith(":54491")) throw new Error(`Expected this blueprint's stack on port 54491, found ${apiUrl}.`);
  return { apiUrl, anonKey: status["ANON_KEY"] ?? "", serviceRoleKey: status["SERVICE_ROLE_KEY"] ?? "", jwtSecret: status["JWT_SECRET"] ?? "" };
};

/** The stack, for a script a person runs: a missing stack ends it with one sentence. */
export const stackOrExit = (): LocalStack => {
  try {
    return stack();
  } catch (error) {
    console.error(`Error: ${(error as Error).message}`);
    process.exit(1);
  }
};

const person = (key: string, business = "quillfeather") => ({ email: `${key}@${business}.example`, password: `local-only-${key}` });

export const LOCAL = {
  stack,
  appOrigin: "http://localhost:8793",
  verifierKey: "local-only-passkey-verifier-key-change-me",
  timeZone: "America/New_York",
  quillfeather: "0a000000-0000-4000-8000-000000000001",
  brackenford: "0b000000-0000-4000-8000-000000000002",
  visit: "0a000000-0000-4000-8000-000000000d01",
  brackenfordVisit: "0b000000-0000-4000-8000-000000000d01",
  customerPhone: "+15555550142",
  agentEmail: "assistant@quillfeather.example",
  agentPassword: "local-only-assistant",
  people: {
    philippa: person("philippa"),
    leopold: person("leopold"),
    agathe: person("agathe"),
    ione: person("ione"),
    cosmo: person("cosmo", "brackenford"),
  },
} as const;
