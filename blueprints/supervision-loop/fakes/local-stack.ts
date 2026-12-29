// The local stack's address and keys, read from the Supabase CLI or from the
// database that runs without Docker (scripts/direct-database.ts), for the
// scripts and the tests. Every value exists only on this machine's stack.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { LOCAL_SUPABASE_URL } from "./values";

export const blueprintRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

export const DIRECT_FOLDER = join(blueprintRoot, ".direct-database");
export const DIRECT_STATUS = join(DIRECT_FOLDER, "status.json");

type DirectStatus = Record<"API_URL" | "ANON_KEY" | "SERVICE_ROLE_KEY" | "JWT_SECRET", string> & { processId: number };

/** What the database that runs without Docker wrote when it started, or null when it isn't running. */
export const readDirectStatus = (): DirectStatus | null => {
  if (!existsSync(DIRECT_STATUS)) return null;
  try {
    const status = JSON.parse(readFileSync(DIRECT_STATUS, "utf8")) as DirectStatus;
    // After a crash or a restart of the computer the file is still there, and its process id may belong to another program.
    const command = execFileSync("ps", ["-p", String(status.processId), "-o", "command="], { encoding: "utf8" });
    return command.includes(join(blueprintRoot, "scripts", "direct-database.ts")) ? status : null;
  } catch {
    return null;
  }
};

export type LocalStack = { apiUrl: string; anonKey: string; serviceRoleKey: string };

/** This blueprint's own stack (ports 54500-54509). Throws with the fix when it isn't running. */
export const localStack = (): LocalStack => {
  const direct = readDirectStatus();
  if (direct) return { apiUrl: direct.API_URL, anonKey: direct.ANON_KEY, serviceRoleKey: direct.SERVICE_ROLE_KEY };
  let status: Record<string, string>;
  try {
    status = JSON.parse(execFileSync("supabase", ["status", "-o", "json"], { cwd: blueprintRoot, stdio: ["ignore", "pipe", "ignore"] }).toString()) as Record<string, string>;
  } catch {
    throw new Error("The local Supabase stack isn't running. Run make db-start first, or make db-start-direct on a Mac with Apple silicon without Docker.");
  }
  const apiUrl = status["API_URL"] ?? "";
  if (apiUrl !== LOCAL_SUPABASE_URL) throw new Error(`Expected this blueprint's stack at ${LOCAL_SUPABASE_URL}, found ${apiUrl || "nothing"}.`);
  return { apiUrl, anonKey: status["ANON_KEY"] ?? "", serviceRoleKey: status["SERVICE_ROLE_KEY"] ?? "" };
};
