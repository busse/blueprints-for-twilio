// Keeps the site's blueprint pages in step with the blueprints in the
// repository. Every directory under blueprints/, other than the template,
// must have a page whose summary names that directory and doesn't call the
// blueprint unbuilt. Every page whose summary names a blueprint directory
// must point at one that exists.

import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import { siteDirectory } from "../scripts/built-site.ts";

const repositoryBlueprintsDirectory = join(siteDirectory, "..", "blueprints");
const blueprintPagesDirectory = join(siteDirectory, "src", "content", "docs", "blueprints");

export type BlueprintPage = {
  file: string;
  /** The summary box at the top of the page, which carries the state. */
  summary: string;
  /** Blueprint directories the summary names, such as agent-connect-on-workers. */
  namedDirectories: string[];
};

export const readBlueprintPages = (directory: string): BlueprintPage[] =>
  readdirSync(directory)
    .filter((file) => file.endsWith(".md") && file !== "index.md")
    .map((file) => {
      const markdown = readFileSync(join(directory, file), "utf8");
      const summary = /<div class="blueprint-summary">[\s\S]*?<\/div>/.exec(markdown)?.[0] ?? "";
      const namedDirectories = Array.from(
        summary.matchAll(/blueprints\/([a-z0-9-]+)\//g),
        (match) => match[1] ?? "",
      );
      return { file, summary, namedDirectories };
    });

export const listRepositoryBlueprints = (directory: string): string[] =>
  readdirSync(directory)
    .filter((name) => name !== "template")
    .filter((name) => statSync(join(directory, name)).isDirectory())
    .sort();

const unbuiltPattern = /not built|not yet cut/i;

const pages = readBlueprintPages(blueprintPagesDirectory);

describe("the site's blueprint pages", () => {
  it("found the repository's blueprints directory", () => {
    assert.ok(existsSync(repositoryBlueprintsDirectory), `${repositoryBlueprintsDirectory} is missing`);
  });

  it("each have a summary with a state", () => {
    for (const page of pages) {
      assert.notEqual(page.summary, "", `${page.file} has no blueprint summary`);
    }
  });

  for (const blueprint of listRepositoryBlueprints(repositoryBlueprintsDirectory)) {
    it(`include a page for blueprints/${blueprint}/ that doesn't call it unbuilt`, () => {
      const matchingPages = pages.filter((page) => page.namedDirectories.includes(blueprint));
      assert.equal(matchingPages.length, 1, `expected one page naming blueprints/${blueprint}/`);
      const [page] = matchingPages;
      assert.doesNotMatch(page?.summary ?? "", unbuiltPattern, `${page?.file} calls it unbuilt`);
    });
  }

  for (const page of pages) {
    for (const blueprint of page.namedDirectories) {
      it(`${page.file} names blueprints/${blueprint}/, which exists`, () => {
        assert.ok(
          existsSync(join(repositoryBlueprintsDirectory, blueprint)),
          `${page.file} says blueprints/${blueprint}/ exists, but it doesn't`,
        );
      });
    }
  }
});
