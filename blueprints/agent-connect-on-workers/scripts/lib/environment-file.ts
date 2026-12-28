// Reads and updates the .env file that the setup and destroy scripts share.
// Each update rewrites one KEY=value line and leaves every other line,
// including comments, as it was. Values are written without quotes, and
// the parser treats everything after the first "=" as the value, so an
// inline comment would become part of the value.
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";

export type EnvironmentValues = Readonly<Record<string, string>>;

/** Where the scripts read and write the .env text. Tests pass an in-memory store. */
export type EnvironmentStore = {
  read: () => string;
  write: (text: string) => void;
};

const ASSIGNMENT = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/;

const unquote = (value: string): string => {
  const trimmed = value.trim();
  const quote = trimmed[0];
  if ((quote === '"' || quote === "'") && trimmed.length >= 2 && trimmed.endsWith(quote)) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
};

/** Parses KEY=value lines. Blank lines and lines that start with # are skipped. */
export const parseEnvironment = (text: string): EnvironmentValues =>
  Object.fromEntries(
    text
      .split(/\r?\n/)
      .filter((line) => !/^\s*(#|$)/.test(line))
      .flatMap((line) => {
        const match = ASSIGNMENT.exec(line);
        return match ? [[match[1] ?? "", unquote(match[2] ?? "")]] : [];
      }),
  );

/** Returns the text with KEY set to value. Appends the key when it is missing. */
export const setEnvironmentValue = (text: string, key: string, value: string): string => {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
    throw new Error(`Refusing to write an invalid variable name to .env: ${key}`);
  }
  if (/[\r\n]/.test(value)) {
    throw new Error(`Refusing to write a value with a line break to .env for ${key}.`);
  }
  const lines = text.split("\n");
  const index = lines.findIndex((line) => ASSIGNMENT.exec(line)?.[1] === key);
  if (index >= 0) {
    return lines.map((line, lineIndex) => (lineIndex === index ? `${key}=${value}` : line)).join("\n");
  }
  const separator = text === "" || text.endsWith("\n") ? "" : "\n";
  return `${text}${separator}${key}=${value}\n`;
};

/** Writes several values in one pass and returns the new text. */
export const setEnvironmentValues = (text: string, values: EnvironmentValues): string =>
  Object.entries(values).reduce((current, [key, value]) => setEnvironmentValue(current, key, value), text);

/** A store over a file on disk. Writes go to a temporary file first, then replace .env. */
export const createFileEnvironmentStore = (path: string): EnvironmentStore => ({
  read: () => (existsSync(path) ? readFileSync(path, "utf8") : ""),
  write: (text) => {
    const temporaryPath = `${path}.tmp-${process.pid}`;
    writeFileSync(temporaryPath, text, { mode: 0o600 });
    chmodSync(temporaryPath, 0o600);
    renameSync(temporaryPath, path);
  },
});

/** A store held in memory, for tests. */
export const createMemoryEnvironmentStore = (initialText: string): EnvironmentStore & { text: () => string } => {
  let current = initialText;
  return {
    read: () => current,
    write: (text) => {
      current = text;
    },
    text: () => current,
  };
};

/** Updates the store and returns the parsed values after the update. */
export const updateEnvironment = (store: EnvironmentStore, values: EnvironmentValues): EnvironmentValues => {
  const updatedText = setEnvironmentValues(store.read(), values);
  store.write(updatedText);
  return parseEnvironment(updatedText);
};
