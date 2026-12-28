// Helpers for reading the built site in dist/. The link check and the tests
// use them. They read files only and make no network calls.

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const siteDirectory = resolve(fileURLToPath(new URL("..", import.meta.url)));
export const builtSiteDirectory = join(siteDirectory, "dist");

/** The notice every page carries, word for word. */
export const affiliationNotice =
  "This project is independent and is not affiliated with or endorsed by Twilio.";

export type BuiltFile = {
  /** Path relative to dist/, with forward slashes. */
  path: string;
  absolutePath: string;
};

/** Lists every file under dist/, sorted by path. */
export const listBuiltFiles = (directory: string = builtSiteDirectory): BuiltFile[] => {
  if (!existsSync(directory)) {
    throw new Error(`The built site was not found at ${directory}. Run npm run build first.`);
  }
  const walk = (current: string): string[] =>
    readdirSync(current).flatMap((name) => {
      const absolutePath = join(current, name);
      return statSync(absolutePath).isDirectory() ? walk(absolutePath) : [absolutePath];
    });
  return walk(directory)
    .map((absolutePath) => ({
      path: relative(directory, absolutePath).split(sep).join("/"),
      absolutePath,
    }))
    .sort((first, second) => first.path.localeCompare(second.path));
};

export const listBuiltPages = (directory: string = builtSiteDirectory): BuiltFile[] =>
  listBuiltFiles(directory).filter((file) => file.path.endsWith(".html"));

export const readBuiltFile = (file: BuiltFile): string => readFileSync(file.absolutePath, "utf8");

/** The page's markup with script and style elements removed. */
export const withoutScriptsAndStyles = (html: string): string =>
  html
    .replace(/<script\b[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[\s\S]*?<\/style>/gi, " ");

const characterReferences: Record<string, string> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#39;": "'",
  "&#x27;": "'",
  "&nbsp;": " ",
};

/** The text a reader sees, with tags removed and whitespace collapsed. */
export const visibleText = (html: string): string =>
  withoutScriptsAndStyles(html)
    .replace(/<[^>]+>/g, " ")
    .replace(/&[#a-z0-9]+;/gi, (reference) => characterReferences[reference.toLowerCase()] ?? " ")
    .replace(/\s+/g, " ")
    .trim();

/** Every href and src value in the page's markup. */
export const linkTargets = (html: string): string[] =>
  Array.from(
    withoutScriptsAndStyles(html).matchAll(/\s(?:href|src)="([^"]*)"/gi),
    (match) => match[1] ?? "",
  );

/** Every id attribute in the page's markup. */
export const elementIds = (html: string): Set<string> =>
  new Set(Array.from(html.matchAll(/\sid="([^"]*)"/gi), (match) => match[1] ?? ""));
