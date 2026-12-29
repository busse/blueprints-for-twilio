// Checks that the README and the documentation site's home page open with the
// blueprints, name who made them, and say the same thing about what a person
// has tested, in a section of its own.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repositoryRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (path: string): string => readFileSync(join(repositoryRoot, path), "utf8");

const readme = read("README.md");
const homePage = read("site/src/content/docs/index.md");
const testedHeading = "## What a person has tested\n";
const testedBox = '<aside class="tested-box"';
const author = "https://www.linkedin.com/in/chrisbusse";

/** The days in December 2026 that a text names, in "December 10, 2026" and "December 10, 11, and 24, 2026" alike. */
export const testedDays = (text: string): number[] => {
  const days = [...text.matchAll(/December ([\d, and]+), 2026/g)].flatMap((match) => (match[1] ?? "").match(/\d+/g) ?? []);
  return [...new Set(days.map(Number))].sort((first, second) => first - second);
};

describe("the README's first screen and the site's home page", () => {
  const readmeOpening = readme.slice(0, readme.indexOf(testedHeading));
  const homeOpening = homePage.slice(0, homePage.indexOf(testedBox));
  const readmeTested = readme.slice(readme.indexOf(testedHeading)).split("\n\n")[1] ?? "";
  const homeTested = homePage.slice(homePage.indexOf(testedBox), homePage.indexOf("</aside>"));

  it("say what has been tested in a section of its own, after the blueprints", () => {
    expect(readme).toContain(testedHeading);
    expect(homePage).toContain(testedBox);
    expect(homeOpening).toContain('class="blueprint-cards"');
    expect(testedDays(readmeOpening)).toEqual([]);
    // The home page dates its bill comparison (10) and its timed run with an AI tool (28). Nothing else is dated there.
    expect(testedDays(homeOpening)).toEqual([10, 28]);
  });

  it("name the same days of testing by a person", () => {
    expect(testedDays(homeTested)).toEqual([10, 11, 24, 25]);
    expect(testedDays(readmeTested)).toEqual(testedDays(homeTested));
  });

  it("say that no blueprint has run on a real account as its own project", () => {
    expect(homeTested).toContain("No blueprint has run on a real Twilio account as its own project.");
    expect(readmeTested).toContain("That includes each blueprint as its own project");
  });

  it("name who made it, with a link", () => {
    expect(readmeOpening).toContain(author);
    expect(homeOpening).toContain(author);
    expect(readmeOpening).toContain("By the Bussetech Software Studio");
    expect(homeOpening).toContain("by the Bussetech Software Studio");
  });
});
