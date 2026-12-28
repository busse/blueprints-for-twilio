// Writes the non-empty values of .env to another file for `wrangler dev`.
//
//   npx tsx scripts/worker-env-file.ts <source .env> <output file>
//
// scripts/dev.sh passes the output to wrangler dev with --env-file, ahead
// of .dev.vars. Values loaded that way override the [vars] in wrangler.toml,
// so an empty line in .env, such as AGENT_MODEL=, would replace the
// wrangler.toml default with an empty string. This leaves every empty value
// out, so the default stands. Comments and blank lines are dropped too. The
// output has mode 600, and nothing is printed except the number of values.

import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { parseEnvironmentText } from "./twilio/env-file";

/** One line for a dotenv parser: single quotes keep the value literal. */
const assignment = (key: string, value: string): string => {
  if (!value.includes("'")) return `${key}='${value}'`;
  if (!value.includes('"') && !value.includes("\\")) return `${key}="${value}"`;
  return `${key}=${value}`;
};

/** The assignments in .env text whose values aren't empty, one per line. */
export const nonEmptyEnvironmentText = (text: string): { text: string; count: number } => {
  const entries = Array.from(parseEnvironmentText(text)).filter(([, value]) => value.trim().length > 0);
  return { text: entries.map(([key, value]) => assignment(key, value)).join("\n") + (entries.length > 0 ? "\n" : ""), count: entries.length };
};

export const main = (argumentList: readonly string[]): number => {
  const [source, output] = argumentList;
  if (source === undefined || output === undefined) {
    console.error("Usage: npx tsx scripts/worker-env-file.ts <source .env> <output file>");
    return 1;
  }
  const result = nonEmptyEnvironmentText(readFileSync(source, "utf8"));
  writeFileSync(output, result.text, { mode: 0o600 });
  chmodSync(output, 0o600);
  console.log(`Passing ${result.count} values from .env to wrangler dev. Empty values are left out, so wrangler.toml defaults stand.`);
  return 0;
};

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = main(process.argv.slice(2));
}
