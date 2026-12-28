// Pins the parts of each blueprint's README, write-up, and site page that a
// reader relies on to judge it: the files that are the pattern itself with a
// line count that adds up, a table of what has run against real Twilio, an
// architecture diagram readable in both themes, and a link to the code of
// conduct. The counts are checked against the files, so a change to the code
// that moves the pattern fails here until the write-up follows it.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repositoryRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const siteDocsDirectory = join(repositoryRoot, "site", "src", "content", "docs");

export type BlueprintEntry = {
  directory: string;
  sitePage: string;
  kind: "platform" | "pattern";
};

export const BLUEPRINTS: BlueprintEntry[] = [
  { directory: "agent-connect-on-workers", sitePage: "agent-connect-on-cloudflare-workers", kind: "platform" },
  { directory: "multi-tenant-agent-connect", sitePage: "multi-tenant-agent-connect", kind: "pattern" },
  { directory: "outbound-reminders", sitePage: "outbound-reminders-and-rescheduling", kind: "pattern" },
  { directory: "per-conversation-receipts", sitePage: "per-conversation-receipts", kind: "pattern" },
  { directory: "supervision-loop", sitePage: "supervision-loop", kind: "pattern" },
  { directory: "human-approval-over-a2h", sitePage: "human-approval", kind: "pattern" },
];

export const PATTERN_HEADING = /^## The pattern in ([\d,]+) lines$/m;
export const REAL_TWILIO_HEADING = "## What has run against real Twilio";
export const CODE_OF_CONDUCT_URL = "https://github.com/busse/blueprints-for-twilio/blob/main/CODE_OF_CONDUCT.md";
export const NOT_ON_OTHER_PLATFORMS =
  /hasn't been run on top of the Amazon Bedrock AgentCore or Microsoft Azure platform blueprints/;

const MONTH = "(January|February|March|April|May|June|July|August|September|October|November|December)";

const STATUS_PATTERNS = [
  new RegExp(`^Run on a real account by a person, on ${MONTH} \\d{1,2}, \\d{4}\\b`),
  // A script ran it on a real account with no person watching each call. Kept
  // apart from a person's test, so a reader never takes one for the other.
  new RegExp(`^Run on a real account by a script, on ${MONTH} \\d{1,2}, \\d{4}\\b`),
  /^Run automatically against \S/,
  /^Not run\b/,
];

const readText = (path: string): string => readFileSync(path, "utf8");

/** The lines of a Markdown section, from its heading to the next heading at level 2. */
export const sectionAfter = (markdown: string, heading: string | RegExp): string[] => {
  const lines = markdown.split("\n");
  const start = lines.findIndex((line) =>
    typeof heading === "string" ? line === heading : heading.test(line),
  );
  if (start === -1) return [];
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => line.startsWith("## "));
  return end === -1 ? rest : rest.slice(0, end);
};

/** The body rows of the first table in a section, as trimmed cells. */
export const tableRows = (section: string[]): string[][] =>
  section
    .filter((line) => line.startsWith("|"))
    .slice(2)
    .map((line) =>
      line
        .slice(1, line.endsWith("|") ? -1 : undefined)
        .split("|")
        .map((cell) => cell.trim()),
    );

export type LineRange = { start: number; end: number };

/** Parses "1–66" or "12–40, 88" into ranges. Ranges use an en dash. */
export const parseLineRanges = (cell: string): LineRange[] =>
  cell.split(",").map((part) => {
    const match = /^\s*(\d+)(?:–(\d+))?\s*$/.exec(part);
    if (!match) throw new Error(`"${cell}" isn't a list of line ranges like 1–66, 80–90`);
    const start = Number(match[1]);
    const end = Number(match[2] ?? match[1]);
    if (end < start) throw new Error(`"${part.trim()}" ends before it starts`);
    return { start, end };
  });

export const countLines = (ranges: LineRange[]): number =>
  ranges.reduce((total, range) => total + range.end - range.start + 1, 0);

const fileLineCount = (path: string): number => readText(path).replace(/\n$/, "").split("\n").length;

const checkDiagram = (path: string): void => {
  expect(existsSync(path), `${path} is missing`).toBe(true);
  const svg = readText(path);
  expect(svg).toMatch(/<svg[^>]*role="img"/);
  expect(svg).toMatch(/<svg[^>]*aria-labelledby="[^"]+"/);
  expect(svg).toMatch(/<title id="[^"]+">[^<]+<\/title>/);
  expect(svg).toMatch(/<desc id="[^"]+">[^<]+<\/desc>/);
  expect(svg).toMatch(/@media \(prefers-color-scheme: dark\)/);
  expect(svg).not.toMatch(/<script/i);
  expect(svg).not.toMatch(/(?:href|src)="https?:/);
};

describe("each blueprint's pattern section", () => {
  for (const blueprint of BLUEPRINTS) {
    const blueprintDirectory = join(repositoryRoot, "blueprints", blueprint.directory);

    for (const file of ["README.md", "WRITEUP.md"]) {
      it(`${blueprint.directory}/${file} names the pattern's lines, and they add up`, () => {
        const markdown = readText(join(blueprintDirectory, file));
        const heading = PATTERN_HEADING.exec(markdown);
        expect(heading, `${file} has no "## The pattern in N lines" heading`).not.toBeNull();
        const statedCount = Number((heading?.[1] ?? "").replace(/,/g, ""));
        const rows = tableRows(sectionAfter(markdown, PATTERN_HEADING));
        expect(rows.length).toBeGreaterThan(0);

        let total = 0;
        for (const row of rows) {
          const [, fileCell = "", linesCell = ""] = row;
          const path = /`([^`]+)`/.exec(fileCell)?.[1] ?? "";
          const absolutePath = join(blueprintDirectory, path);
          expect(existsSync(absolutePath), `${path} doesn't exist in ${blueprint.directory}`).toBe(true);
          const ranges = parseLineRanges(linesCell);
          const lastLine = Math.max(...ranges.map((range) => range.end));
          expect(lastLine, `${path} has fewer than ${lastLine} lines`).toBeLessThanOrEqual(
            fileLineCount(absolutePath),
          );
          total += countLines(ranges);
        }
        expect(total).toBe(statedCount);
      });
    }

    it(`${blueprint.directory} gives the same pattern table in its README and write-up`, () => {
      const rowsIn = (file: string) => tableRows(sectionAfter(readText(join(blueprintDirectory, file)), PATTERN_HEADING));
      expect(rowsIn("README.md")).toEqual(rowsIn("WRITEUP.md"));
    });
  }
});

describe("each blueprint's table of what has run against real Twilio", () => {
  for (const blueprint of BLUEPRINTS) {
    const pages = [
      join("blueprints", blueprint.directory, "README.md"),
      join("blueprints", blueprint.directory, "WRITEUP.md"),
      join("site", "src", "content", "docs", "blueprints", `${blueprint.sitePage}.md`),
    ];
    for (const page of pages) {
      it(`${page} has one, and every row has a status of the four kinds`, () => {
        const rows = tableRows(sectionAfter(readText(join(repositoryRoot, page)), REAL_TWILIO_HEADING));
        expect(rows.length, `${page} has no "${REAL_TWILIO_HEADING}" table`).toBeGreaterThan(1);
        for (const [, status = ""] of rows) {
          expect(
            STATUS_PATTERNS.some((pattern) => pattern.test(status)),
            `"${status}" in ${page} isn't one of the four statuses`,
          ).toBe(true);
        }
      });
    }
  }
});

describe("each blueprint's architecture diagram", () => {
  for (const blueprint of BLUEPRINTS) {
    const blueprintDiagram = join(repositoryRoot, "blueprints", blueprint.directory, "docs", "architecture.svg");
    const siteDiagram = join(siteDocsDirectory, "blueprints", `${blueprint.sitePage}.svg`);

    it(`${blueprint.directory} has an accessible diagram that works in both themes`, () => {
      checkDiagram(blueprintDiagram);
    });

    it(`${blueprint.directory}'s write-up and site page show the same diagram`, () => {
      expect(readText(join(repositoryRoot, "blueprints", blueprint.directory, "WRITEUP.md"))).toMatch(
        /!\[[^\]]{40,}\]\(docs\/architecture\.svg\)/,
      );
      expect(readText(join(siteDocsDirectory, "blueprints", `${blueprint.sitePage}.md`))).toMatch(
        new RegExp(`!\\[[^\\]]{40,}\\]\\(\\./${blueprint.sitePage}\\.svg\\)`),
      );
      expect(readText(siteDiagram)).toBe(readText(blueprintDiagram));
    });
  }

  it("how-they-fit-together.md has an accessible diagram that works in both themes", () => {
    checkDiagram(join(siteDocsDirectory, "how-they-fit-together.svg"));
    expect(readText(join(siteDocsDirectory, "how-they-fit-together.md"))).toMatch(
      /!\[[^\]]{40,}\]\(\.\/how-they-fit-together\.svg\)/,
    );
  });
});

describe("where the pattern blueprints have run", () => {
  for (const blueprint of BLUEPRINTS.filter((entry) => entry.kind === "pattern")) {
    it(`${blueprint.directory}/WRITEUP.md names Cloudflare Workers and says it hasn't run on the other platform blueprints`, () => {
      const writeUp = readText(join(repositoryRoot, "blueprints", blueprint.directory, "WRITEUP.md"));
      expect(writeUp).toMatch(/shown on Cloudflare Workers/);
      expect(writeUp).toMatch(NOT_ON_OTHER_PLATFORMS);
    });
  }

  const pages = [
    ...BLUEPRINTS.flatMap((blueprint) => [
      join("blueprints", blueprint.directory, "README.md"),
      join("blueprints", blueprint.directory, "WRITEUP.md"),
      join("blueprints", blueprint.directory, "docs", "architecture.md"),
      join("site", "src", "content", "docs", "blueprints", `${blueprint.sitePage}.md`),
    ]),
    join("site", "src", "content", "docs", "blueprints", "index.md"),
    join("site", "src", "content", "docs", "how-they-fit-together.md"),
    join("blueprints", "template", "README.md"),
  ];
  for (const page of pages) {
    it(`${page} doesn't claim a pattern runs on any platform blueprint`, () => {
      expect(readText(join(repositoryRoot, page))).not.toMatch(/any platform blueprint/i);
    });
  }
});

describe("the code of conduct", () => {
  it("is the Contributor Covenant 2.1, reported through the issue tracker", () => {
    const codeOfConduct = readText(join(repositoryRoot, "CODE_OF_CONDUCT.md"));
    expect(codeOfConduct).toMatch(/^# Contributor Covenant Code of Conduct\n/);
    expect(codeOfConduct).toContain("version 2.1");
    expect(codeOfConduct).toContain("https://github.com/busse/blueprints-for-twilio/issues");
    expect(codeOfConduct).not.toContain("[INSERT CONTACT METHOD]");
  });

  it("is linked from the README's contributing section", () => {
    const section = sectionAfter(readText(join(repositoryRoot, "README.md")), "## Contributing").join("\n");
    expect(section).toContain("](CODE_OF_CONDUCT.md)");
  });

  for (const directory of [...BLUEPRINTS.map((blueprint) => blueprint.directory), "template"]) {
    it(`is linked from blueprints/${directory}/CONTRIBUTING.md`, () => {
      const contributing = readText(join(repositoryRoot, "blueprints", directory, "CONTRIBUTING.md"));
      expect(contributing).toContain(`](${CODE_OF_CONDUCT_URL})`);
    });
  }
});

describe("each blueprint's .env.example", () => {
  for (const directory of [...BLUEPRINTS.map((blueprint) => blueprint.directory), "template"]) {
    it(`blueprints/${directory} has one`, () => {
      expect(existsSync(join(repositoryRoot, "blueprints", directory, ".env.example"))).toBe(true);
    });
  }
});
