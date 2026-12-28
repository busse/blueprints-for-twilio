// Writes each seeded firm's agent account credentials to .dev.vars, which
// `wrangler dev` reads as Worker secrets, so the SMS channel can sign in as
// each firm's agent locally. The values are the seed plan's fictional
// local passwords, never real credentials, unless the seed made random
// ones for a public database (src/seed/public-database.ts). Other lines in .dev.vars are
// kept. The file is git-ignored and written with mode 600. Nothing is
// printed except the key names.

import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";

import { buildScenario } from "../src/seed/scenario";

export const AGENT_EMAIL_PREFIX = "AGENT_ACCOUNT_EMAIL_";
export const AGENT_PASSWORD_PREFIX = "AGENT_ACCOUNT_PASSWORD_";

const keySuffix = (slug: string): string => slug.toUpperCase().replace(/-/g, "_");

/**
 * The agent credential values for every seeded firm, by key. A password in
 * `passwords` (by email) replaces the seed plan's.
 */
export const agentDevVars = (passwords: ReadonlyMap<string, string> = new Map()): Record<string, string> =>
  Object.fromEntries(
    buildScenario().firms.flatMap((firm) => {
      const agent = firm.users.find((user) => user.role === "agent" && user.active);
      if (!agent) return [];
      return [
        [`${AGENT_EMAIL_PREFIX}${keySuffix(firm.slug)}`, agent.email],
        [`${AGENT_PASSWORD_PREFIX}${keySuffix(firm.slug)}`, passwords.get(agent.email) ?? agent.password],
      ];
    }),
  );

/** Replaces or appends each key in a .dev.vars text and keeps every other line. */
export const mergeDevVars = (existing: string, values: Record<string, string>): string => {
  const remaining = new Map(Object.entries(values));
  const lines = existing.split("\n").map((line) => {
    const key = /^([A-Z0-9_]+)=/.exec(line)?.[1];
    if (!key || !remaining.has(key)) return line;
    const value = remaining.get(key)!;
    remaining.delete(key);
    return `${key}=${JSON.stringify(value)}`;
  });
  while (lines.length > 0 && lines.at(-1) === "") lines.pop();
  for (const [key, value] of remaining) lines.push(`${key}=${JSON.stringify(value)}`);
  return `${lines.join("\n")}\n`;
};

export const PASSKEY_VERIFIER_KEY_NAME = "PASSKEY_VERIFIER_KEY";

/** Reads one key's value from a .dev.vars text, or null. */
export const devVarValue = (existing: string, key: string): string | null => {
  const line = existing.split("\n").find((candidate) => candidate.startsWith(`${key}=`));
  if (!line) return null;
  const raw = line.slice(key.length + 1);
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === "string" ? parsed : null;
  } catch {
    return raw || null;
  }
};

/**
 * Returns the local passkey verifier key from .dev.vars, writing a new
 * random one first if there's none. The seed stores the same value in the
 * database, so the Worker and the database share it. Local only.
 */
export const ensurePasskeyVerifierKey = (path: string): string => {
  const existing = existsSync(path) ? readFileSync(path, "utf8") : "";
  const current = devVarValue(existing, PASSKEY_VERIFIER_KEY_NAME);
  if (current && current.length >= 32) return current;
  const generated = Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) => byte.toString(16).padStart(2, "0")).join("");
  writeFileSync(path, mergeDevVars(existing, { [PASSKEY_VERIFIER_KEY_NAME]: generated }), { mode: 0o600 });
  chmodSync(path, 0o600);
  return generated;
};

/**
 * Writes the agent credential values to .dev.vars when any of them differs
 * from what the file holds, and leaves the file untouched otherwise.
 * Returns the key names and whether the file changed.
 */
export const writeAgentDevVars = (
  path: string,
  passwords: ReadonlyMap<string, string> = new Map(),
): { keys: string[]; changed: boolean } => {
  const values = agentDevVars(passwords);
  const existing = existsSync(path) ? readFileSync(path, "utf8") : "";
  const merged = mergeDevVars(existing, values);
  const changed = merged !== existing;
  if (changed) {
    writeFileSync(path, merged, { mode: 0o600 });
    chmodSync(path, 0o600);
  }
  return { keys: Object.keys(values), changed };
};
