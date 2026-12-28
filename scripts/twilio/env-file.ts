// Reads and updates a .env file. Updates keep every comment, blank line,
// and key in its original order. A key that is already present is changed
// in place, and a missing key is appended. Each write goes to a temporary
// file in the same directory and is renamed over the original, so a crash
// never leaves a half-written .env. The file mode is 600.

import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

export type EnvironmentValues = ReadonlyMap<string, string>;

const ASSIGNMENT = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/;

const unquote = (rawValue: string): string => {
  const value = rawValue.trim();
  const quote = value[0];
  if ((quote === '"' || quote === "'") && value.length >= 2 && value.endsWith(quote)) {
    return value.slice(1, -1);
  }
  return value;
};

/** Parses .env text. Comments and blank lines are ignored. A later duplicate key wins. */
export const parseEnvironmentText = (text: string): Map<string, string> => {
  const values = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    if (line.trimStart().startsWith("#")) continue;
    const match = ASSIGNMENT.exec(line);
    if (match?.[1] !== undefined) values.set(match[1], unquote(match[2] ?? ""));
  }
  return values;
};

/** Returns new .env text with each key set, in place where it exists. */
export const applyEnvironmentUpdates = (
  text: string,
  updates: Readonly<Record<string, string>>,
): string => {
  const remaining = new Map(Object.entries(updates));
  const lines = text.length === 0 ? [] : text.replace(/\r?\n$/, "").split(/\r?\n/);

  const updatedLines = lines.map((line) => {
    if (line.trimStart().startsWith("#")) return line;
    const key = ASSIGNMENT.exec(line)?.[1];
    if (key === undefined || !remaining.has(key)) return line;
    const value = remaining.get(key) ?? "";
    remaining.delete(key);
    return `${key}=${value}`;
  });

  const appendedLines = Array.from(remaining, ([key, value]) => `${key}=${value}`);
  return [...updatedLines, ...appendedLines].join("\n") + "\n";
};

const assertSafeValue = (key: string, value: string): void => {
  if (/[\r\n]/.test(value)) {
    throw new Error(`Refusing to write ${key} to .env because its value contains a line break.`);
  }
};

export const environmentFileExists = (path: string): boolean => existsSync(path);

export const readEnvironmentFile = (path: string): Map<string, string> =>
  parseEnvironmentText(readFileSync(path, "utf8"));

/** Sets each key in the file atomically and leaves the file at mode 600. */
export const updateEnvironmentFile = (
  path: string,
  updates: Readonly<Record<string, string>>,
): void => {
  for (const [key, value] of Object.entries(updates)) assertSafeValue(key, value);
  const current = existsSync(path) ? readFileSync(path, "utf8") : "";
  const next = applyEnvironmentUpdates(current, updates);
  const temporaryPath = join(
    dirname(path),
    `.${basename(path)}.${process.pid}.${Date.now()}.tmp`,
  );
  writeFileSync(temporaryPath, next, { mode: 0o600 });
  chmodSync(temporaryPath, 0o600);
  renameSync(temporaryPath, path);
};

/** Reads a value and treats a missing key and an empty value the same way. */
export const valueOf = (values: EnvironmentValues, key: string): string =>
  (values.get(key) ?? "").trim();
