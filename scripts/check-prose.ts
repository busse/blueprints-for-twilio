// Looks for a short list of writing habits in
// the Markdown files in this repository. Fenced code blocks, inline code
// spans, link targets, and HTML comments are skipped. Indented code blocks
// are not detected and are scanned as prose.
//
// A match needs a human look and is not automatically wrong, so the script
// exits 0 by default. Pass --strict to exit 1 when there is any match.
//
//   npm run check:prose
//   npm run check:prose -- --strict
//   npm run check:prose -- README.md docs/notes.md

import { readFileSync, readdirSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

export type ProseFinding = {
  file: string;
  line: number;
  check: string;
  match: string;
};

/** One Markdown line, with code and link targets removed from `prose`. */
export type ProseLine = {
  raw: string;
  prose: string;
  heading: string | null;
  listItem: string | null;
};

export type ProseCheck = {
  name: string;
  find: (line: ProseLine) => string[];
};

/** The style guide contains every banned pattern as an example. */
export const EXCLUDED_FILES = ["docs/writing-style-guide.md"];

const EXCLUDED_DIRECTORIES = new Set([
  "node_modules",
  // The built site, whose Markdown copies come from pages checked at their source.
  "dist",
  ".git",
  ".wrangler",
  ".direct-stack",
  ".temp",
  ".branches",
  // Local git worktrees under .claude/ hold full copies of the repository,
  // style guide included.
  ".claude",
]);

const HEADING = /^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/;
const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s+(.*)$/;
const FENCE = /^\s{0,3}(`{3,}|~{3,})/;

const allMatches = (text: string, pattern: RegExp): string[] =>
  Array.from(text.matchAll(pattern), (match) => match[0]);

/** Removes inline code spans, link targets, autolinks, and HTML comments. */
export const stripInlineCode = (text: string): string =>
  text
    .replace(/<!--.*?-->/g, " ")
    .replace(/(`+)[^`]*?\1/g, " ")
    .replace(/\]\([^)]*\)/g, "]")
    .replace(/<https?:\/\/[^>]*>/g, " ");

const toProseLine = (raw: string): ProseLine => {
  const prose = stripInlineCode(raw);
  const headingMatch = HEADING.exec(prose);
  const listMatch = LIST_ITEM.exec(raw);
  return {
    raw,
    prose,
    heading: headingMatch ? (headingMatch[1] ?? "") : null,
    listItem: listMatch ? (listMatch[1] ?? "") : null,
  };
};

/** The line's text with any heading, list, or blockquote marker removed. */
const lineBody = (line: ProseLine): string =>
  line.prose.replace(/^\s*(?:>\s*)*(?:#{1,6}\s+|[-*+]\s+|\d+[.)]\s+)?/, "");

const capitalizedLaterWords = (heading: string): number =>
  heading
    .split(/\s+/)
    .filter((word) => word.length > 0)
    .slice(1)
    .filter((word) => /^[A-Z]/.test(word)).length;

export const PROSE_CHECKS: ProseCheck[] = [
  { name: "Em dash", find: (line) => allMatches(line.prose, /—/g) },
  { name: "Spaced en dash used as a dash", find: (line) => allMatches(line.prose, / – /g) },
  {
    name: "Semicolon in prose",
    find: (line) => allMatches(line.prose.replace(/&#?[a-z0-9]+;/gi, " "), /;/g),
  },
  { name: "Middle-dot chain", find: (line) => allMatches(line.prose, / · /g) },
  {
    name: "Contrast slogan",
    find: (line) => allMatches(line.prose, /, not |not just|not only|isn['’]t .* it['’]s/gi),
  },
  {
    name: "Avoid list",
    find: (line) =>
      allMatches(
        line.prose,
        /\b(just|simply|easily|seamless(ly)?|robust|leverage|utilize|unlock|empower|delve|crucial|landscape|ecosystem|journey|honest(ly)?|genuinely|truly)\b/gi,
      ),
  },
  {
    name: "Filler openers",
    find: (line) => [
      ...allMatches(lineBody(line), /^(So|In fact|Basically|Essentially),/gi),
      ...allMatches(line.prose, /please note|it['’]s worth noting/gi),
    ],
  },
  {
    name: "Title Case headings",
    find: (line) =>
      line.heading !== null && capitalizedLaterWords(line.heading) >= 3 ? [line.heading] : [],
  },
  {
    name: "Colon titles",
    find: (line) =>
      line.heading !== null && /^[^:]+: /.test(line.heading) ? [line.heading] : [],
  },
  {
    name: "Bold lead-in bullets",
    find: (line) =>
      line.listItem !== null && line.listItem.startsWith("**") ? [line.listItem] : [],
  },
  {
    name: "Exclamation points",
    find: (line) => allMatches(line.prose.replace(/!\[|<!/g, " "), /!/g),
  },
];

/** Scans one Markdown document. Line numbers start at 1. */
export const scanMarkdown = (file: string, text: string): ProseFinding[] => {
  const findings: ProseFinding[] = [];
  let openFence: string | null = null;

  text.split(/\r?\n/).forEach((raw, index) => {
    const fence = FENCE.exec(raw)?.[1];
    if (openFence !== null) {
      if (fence && fence[0] === openFence[0] && fence.length >= openFence.length) {
        openFence = null;
      }
      return;
    }
    if (fence) {
      openFence = fence;
      return;
    }

    const line = toProseLine(raw);
    for (const check of PROSE_CHECKS) {
      for (const match of check.find(line)) {
        findings.push({ file, line: index + 1, check: check.name, match });
      }
    }
  });

  return findings;
};

/** Lists Markdown files under a root, as paths relative to it with forward slashes. */
export const findMarkdownFiles = (root: string): string[] => {
  const walk = (directory: string): string[] =>
    readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
      if (entry.isDirectory()) {
        return EXCLUDED_DIRECTORIES.has(entry.name) ? [] : walk(join(directory, entry.name));
      }
      return entry.isFile() && entry.name.endsWith(".md") ? [join(directory, entry.name)] : [];
    });
  return walk(root)
    .map((path) => relative(root, path).split(sep).join("/"))
    .filter((path) => !EXCLUDED_FILES.includes(path))
    .sort();
};

export const formatFinding = (finding: ProseFinding): string =>
  `${finding.file}:${finding.line}  [${finding.check}]  ${JSON.stringify(finding.match)}`;

/** Runs the check and returns the process exit code. */
export const runProseCheck = (
  argumentList: string[],
  root: string,
  write: (line: string) => void,
): number => {
  const strict = argumentList.includes("--strict");
  const requestedFiles = argumentList.filter((argument) => !argument.startsWith("--"));
  const files = requestedFiles.length > 0 ? requestedFiles : findMarkdownFiles(root);

  const findings = files.flatMap((file) =>
    scanMarkdown(file, readFileSync(resolve(root, file), "utf8")),
  );
  for (const finding of findings) write(formatFinding(finding));

  const filesWithMatches = new Set(findings.map((finding) => finding.file)).size;
  write(
    `${findings.length} matches in ${filesWithMatches} of ${files.length} Markdown files. ` +
      "Each match needs a human look and is not automatically wrong.",
  );
  return strict && findings.length > 0 ? 1 : 0;
};

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (invokedDirectly) {
  process.exitCode = runProseCheck(process.argv.slice(2), process.cwd(), (line) =>
    console.log(line),
  );
}
