import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  findMarkdownFiles,
  formatFinding,
  runProseCheck,
  scanMarkdown,
  stripInlineCode,
} from "../scripts/check-prose";

const checksIn = (text: string): string[] =>
  scanMarkdown("sample.md", text).map((finding) => finding.check);

describe("each check in the style guide table", () => {
  it.each([
    ["Em dash", "The job runs — then stops."],
    ["Spaced en dash used as a dash", "The job runs – then stops."],
    ["Semicolon in prose", "The job runs; then it stops."],
    ["Middle-dot chain", "Firms · roles · audit"],
    ["Contrast slogan", "Tests prove it, not slides."],
    ["Contrast slogan", "This is not just a scaffold."],
    ["Contrast slogan", "It is not only fast."],
    ["Contrast slogan", "It isn't a demo, it's a product."],
    ["Avoid list", "Run the seed and simply wait."],
    ["Avoid list", "A seamlessly integrated job."],
    ["Filler openers", "So, the job runs."],
    ["Filler openers", "- Basically, it works."],
    ["Filler openers", "Please note the port range."],
    ["Title Case headings", "## How To Run The Tests"],
    ["Colon titles", "## Visitline: a working app"],
    ["Bold lead-in bullets", "- **Isolation** is tested."],
    ["Exclamation points", "It works!"],
  ])("%s matches %j", (check, text) => {
    expect(checksIn(text)).toContain(check);
  });

  it("matches the avoid list without regard to case", () => {
    expect(checksIn("Just run it.")).toEqual(["Avoid list"]);
  });

  it("matches avoid-list words only as whole words", () => {
    expect(checksIn("The adjustment was justified.")).toEqual([]);
  });

  it("reports every match on a line, each with its own entry", () => {
    expect(checksIn("One; two; three.")).toEqual([
      "Semicolon in prose",
      "Semicolon in prose",
    ]);
  });
});

describe("what the checks leave alone", () => {
  it("passes plain prose that follows the guide", () => {
    const text = [
      "# How to run the tests",
      "",
      "Run the unit tests with `npm test`. They need no database.",
      "",
      "- Start the local stack.",
      "- Seed it, then run the stack suites.",
    ].join("\n");
    expect(scanMarkdown("sample.md", text)).toEqual([]);
  });

  it("skips fenced code blocks, including their contents", () => {
    const text = ["```sh", "npm test; echo done!", "```", "After the fence."].join("\n");
    expect(scanMarkdown("sample.md", text)).toEqual([]);
  });

  it("skips tilde fences and does not close a fence on the other fence character", () => {
    const text = ["~~~", "a; b", "```", "still code!", "~~~", "Prose."].join("\n");
    expect(scanMarkdown("sample.md", text)).toEqual([]);
  });

  it("skips inline code spans", () => {
    expect(checksIn("Set `A=1; B=2` before you start.")).toEqual([]);
    expect(checksIn("Use ``a`b;c`` here.")).toEqual([]);
  });

  it("skips link targets, images, and HTML comments", () => {
    expect(checksIn("See [the guide](https://example.com/a;b!c).")).toEqual([]);
    expect(checksIn("![diagram](diagram.png)")).toEqual([]);
    expect(checksIn("<!-- a note; with a semicolon! -->")).toEqual([]);
  });

  it("does not count HTML entities as semicolons", () => {
    expect(checksIn("Firms &amp; roles")).toEqual([]);
  });

  it("allows a heading with two capitalized product names after the first word", () => {
    expect(checksIn("## Run Supabase and Wrangler locally")).toEqual([]);
  });
});

describe("findings and output", () => {
  it("records file and 1-based line numbers", () => {
    const findings = scanMarkdown("notes.md", "Fine.\n\nNot fine!");
    expect(findings).toEqual([
      { file: "notes.md", line: 3, check: "Exclamation points", match: "!" },
    ]);
    expect(formatFinding(findings[0]!)).toBe('notes.md:3  [Exclamation points]  "!"');
  });

  it("strips inline code before checks run", () => {
    expect(stripInlineCode("a `b;c` d")).toBe("a   d");
  });
});

describe("the command", () => {
  const makeRepository = (): string => {
    const root = mkdtempSync(join(tmpdir(), "prose-check-"));
    mkdirSync(join(root, "docs"));
    mkdirSync(join(root, "node_modules", "package"), { recursive: true });
    writeFileSync(join(root, "README.md"), "# Readme\n\nIt works!\n");
    writeFileSync(join(root, "docs", "notes.md"), "# Notes\n\nPlain text.\n");
    writeFileSync(join(root, "docs", "writing-style-guide.md"), "Em dash — here.\n");
    writeFileSync(join(root, "node_modules", "package", "README.md"), "Ignored; always.\n");
    return root;
  };

  it("finds Markdown files and excludes the style guide and node_modules", () => {
    expect(findMarkdownFiles(makeRepository())).toEqual(["README.md", "docs/notes.md"]);
  });

  it("exits 0 with matches by default and prints each one", () => {
    const lines: string[] = [];
    expect(runProseCheck([], makeRepository(), (line) => lines.push(line))).toBe(0);
    expect(lines[0]).toBe('README.md:3  [Exclamation points]  "!"');
    expect(lines.at(-1)).toContain("1 matches in 1 of 2 Markdown files.");
  });

  it("exits 1 with matches under --strict", () => {
    expect(runProseCheck(["--strict"], makeRepository(), () => {})).toBe(1);
  });

  it("exits 0 under --strict when there are no matches", () => {
    expect(runProseCheck(["--strict", "docs/notes.md"], makeRepository(), () => {})).toBe(0);
  });
});
