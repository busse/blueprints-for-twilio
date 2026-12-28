// Pins the pictures in the repository's Markdown. Every diagram is drawn by
// scripts/diagrams/ and must match its file. Every embedded image must exist
// next to the page that shows it, carry alt text, and sit under a sentence of
// prose. Every SVG needs a title, a description, and dark-mode colors. A
// picture the site and a blueprint share has the same contents in both, and
// the cost chart's figures must still be the ones the costs page publishes.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { COST_LINES } from "../scripts/diagrams/costs";
import { DIAGRAM_FILES } from "../scripts/diagrams/files";

const repositoryRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const readText = (path: string): string => readFileSync(join(repositoryRoot, path), "utf8");

const markdownUnder = (directory: string, recursive: boolean): string[] =>
  readdirSync(join(repositoryRoot, directory)).flatMap((name) => {
    const path = join(directory, name);
    if (statSync(join(repositoryRoot, path)).isDirectory()) return recursive ? markdownUnder(path, true) : [];
    return name.endsWith(".md") ? [path] : [];
  });

const blueprintDirectories = readdirSync(join(repositoryRoot, "blueprints")).filter((name) =>
  statSync(join(repositoryRoot, "blueprints", name)).isDirectory(),
);

const pages = [
  "README.md",
  ...markdownUnder("docs", false),
  ...blueprintDirectories.flatMap((name) => [
    ...markdownUnder(join("blueprints", name), false),
    ...(existsSync(join(repositoryRoot, "blueprints", name, "docs")) ? markdownUnder(join("blueprints", name, "docs"), false) : []),
  ]),
  ...markdownUnder(join("site", "src", "content", "docs"), true),
];

type Embed = { page: string; alt: string; source: string; line: number; before: string };

/** Markdown images outside fenced code, with the nearest non-blank line above each. */
const embedsIn = (page: string): Embed[] => {
  const lines = readText(page).split("\n");
  const embeds: Embed[] = [];
  let fenced = false;
  lines.forEach((line, index) => {
    if (line.startsWith("```")) fenced = !fenced;
    if (fenced) return;
    for (const match of line.matchAll(/!\[([^\]]*)\]\(([^)\s]+)\)/g)) {
      const source = match[2] ?? "";
      if (/^https?:/.test(source)) continue;
      const before = lines.slice(0, index).reverse().find((candidate) => candidate.trim() !== "") ?? "";
      embeds.push({ page, alt: match[1] ?? "", source, line: index + 1, before });
    }
  });
  return embeds;
};

const embeds = pages.flatMap(embedsIn);
const pathOf = (embed: Embed): string => join(dirname(embed.page), embed.source);

describe("the diagram definitions", () => {
  for (const file of DIAGRAM_FILES) {
    it(`${file.paths.join(" and ")} match what scripts/diagrams/ draws (run npm run diagrams)`, () => {
      const drawn = file.render();
      for (const path of file.paths) expect(readText(path), path).toBe(drawn);
    });
  }
});

describe("every embedded image", () => {
  it("found pictures to check", () => {
    expect(embeds.length).toBeGreaterThan(30);
  });

  for (const embed of embeds) {
    const label = `${embed.page}:${embed.line} ${embed.source}`;
    it(`${label} exists, has alt text, and follows a sentence`, () => {
      expect(existsSync(join(repositoryRoot, pathOf(embed))), `${pathOf(embed)} is missing`).toBe(true);
      expect(embed.alt.length, "alt text says what the picture shows").toBeGreaterThanOrEqual(40);
      expect(embed.before, "a heading sits right above the picture, with no sentence on what to look at").not.toMatch(/^#/);
    });

    if (embed.source.endsWith(".svg")) {
      it(`${label} has a title, a description, and dark-mode colors`, () => {
        const svg = readText(pathOf(embed));
        expect(svg).toMatch(/<svg[^>]*role="img"/);
        expect(svg).toMatch(/<svg[^>]*aria-labelledby="[^"]+"/);
        expect(svg).toMatch(/<title id="[^"]+">[^<]+<\/title>/);
        expect(svg).toMatch(/<desc id="[^"]+">[^<]{80,}<\/desc>/);
        expect(svg).toMatch(/@media \(prefers-color-scheme: dark\)/);
        expect(svg).not.toMatch(/<script/i);
        expect(svg).not.toMatch(/(?:href|src)="https?:/);
      });
    }

    if (embed.source.endsWith(".png")) {
      it(`${label} is a screenshot under 120 KB`, () => {
        expect(statSync(join(repositoryRoot, pathOf(embed))).size).toBeLessThan(120_000);
      });
    }
  }
});

describe("pictures the site shares with a blueprint or the docs", () => {
  const siteEmbeds = embeds.filter((embed) => embed.page.startsWith("site/"));
  const otherEmbeds = embeds.filter((embed) => !embed.page.startsWith("site/"));
  const fileName = (path: string): string => path.split("/").pop() ?? "";
  const pairs = siteEmbeds.flatMap((siteEmbed) =>
    otherEmbeds
      .filter((other) => {
        const siteName = fileName(siteEmbed.source);
        const otherName = fileName(other.source);
        if (siteName === otherName) return true;
        const blueprint = /^blueprints\/([^/]+)\//.exec(other.page)?.[1];
        return blueprint !== undefined && siteName.endsWith(`-${otherName}`) && readText(pathOf(siteEmbed)) === readText(pathOf(other));
      })
      .map((other) => [pathOf(siteEmbed), pathOf(other)] as const),
  );

  it("found shared pictures", () => {
    expect(pairs.length).toBeGreaterThan(10);
  });

  for (const [sitePath, otherPath] of new Map(pairs.map((pair) => [pair.join(" "), pair])).values()) {
    it(`${sitePath} has the same contents as ${otherPath}`, () => {
      expect(readFileSync(join(repositoryRoot, sitePath)).equals(readFileSync(join(repositoryRoot, otherPath)))).toBe(true);
    });
  }

  it("each blueprint's README, write-up, and site page show the same pictures", () => {
    for (const directory of blueprintDirectories.filter((name) => name !== "template")) {
      const pictures = (page: string): string[] =>
        embeds
          .filter((embed) => embed.page === page)
          .map((embed) => readText(pathOf(embed)))
          .sort();
      const readme = pictures(join("blueprints", directory, "README.md"));
      expect(readme.length, `${directory}/README.md shows no picture`).toBeGreaterThanOrEqual(2);
      expect(pictures(join("blueprints", directory, "WRITEUP.md"))).toEqual(readme);
      const sitePage = siteEmbeds.find((embed) => readme.includes(readText(pathOf(embed))))?.page;
      expect(sitePage, `no site page shows ${directory}'s pictures`).toBeDefined();
      expect(pictures(sitePage ?? "")).toEqual(readme);
    }
  });
});

describe("the cost chart", () => {
  const section = (path: string): string => {
    const markdown = readText(path);
    const start = markdown.indexOf("### Two days against the bill");
    return markdown.slice(start, markdown.indexOf("\n### ", start + 1));
  };

  it("draws only figures the costs page publishes", () => {
    const published = section("docs/receipts-and-costs.md");
    for (const line of COST_LINES) {
      for (const figure of [line.bill, line.twoCalls].filter((value) => value !== "$0")) {
        expect(published, `${figure} for ${line.name}`).toContain(figure);
      }
    }
  });
});

describe("the system picture", () => {
  it("is on the README and the site's page about how the parts fit together, with the same contents", () => {
    const readmeEmbed = embedsIn("README.md").find((embed) => embed.source.endsWith("system.svg"));
    const siteEmbed = embedsIn(join("site", "src", "content", "docs", "how-they-fit-together.md")).find((embed) => embed.source.endsWith("system.svg"));
    expect(readmeEmbed).toBeDefined();
    expect(siteEmbed).toBeDefined();
    expect(readText(pathOf(readmeEmbed as Embed))).toBe(readText(pathOf(siteEmbed as Embed)));
    expect(relative(repositoryRoot, join(repositoryRoot, pathOf(readmeEmbed as Embed)))).toBe(join("docs", "images", "system.svg"));
  });
});
