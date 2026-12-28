// The local stack's address and keys, read from the Supabase CLI, for the
// scripts and the tests. These keys are Supabase's fixed local defaults,
// never real credentials.

import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { LOCAL_SUPABASE_URL } from "./values";

export const blueprintRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

export type LocalStack = { apiUrl: string; anonKey: string; serviceRoleKey: string };

/** This blueprint's own stack (ports 54500-54509). Throws with the fix when it isn't running. */
export const localStack = (): LocalStack => {
  let status: Record<string, string>;
  try {
    status = JSON.parse(execFileSync("supabase", ["status", "-o", "json"], { cwd: blueprintRoot, stdio: ["ignore", "pipe", "ignore"] }).toString()) as Record<string, string>;
  } catch {
    throw new Error("The local Supabase stack isn't running. Run make db-start, then try again.");
  }
  const apiUrl = status["API_URL"] ?? "";
  if (apiUrl !== LOCAL_SUPABASE_URL) throw new Error(`Expected this blueprint's stack at ${LOCAL_SUPABASE_URL}, found ${apiUrl || "nothing"}.`);
  return { apiUrl, anonKey: status["ANON_KEY"] ?? "", serviceRoleKey: status["SERVICE_ROLE_KEY"] ?? "" };
};
