// Checks what search engines and AI tools read: a Markdown copy of every
// page, the llms.txt index, structured data, and the page tools. Each address
// they name must lead to a file that exists, here or in the repository.

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";

import { builtSiteDirectory, listBuiltPages, readBuiltFile, siteDirectory } from "../scripts/built-site.ts";
import { convertBody } from "../src/markdown.ts";
import { blueprints, choosingPrompt, independenceNotice, siteUrl } from "../src/site.ts";

const repositoryDirectory = resolve(siteDirectory, "..");
const built = (path: string): string => readFileSync(join(builtSiteDirectory, path), "utf8");
const pages = listBuiltPages().filter(({ path }) => path !== "404.html");
const markdownOf = (path: string): string =>
  path === "index.html" ? "index.md" : path.replace(/\/index\.html$/, ".md");
const withoutCode = (text: string): string => text.replace(/^```[\s\S]*?^```$/gm, "").replace(/`[^`\n]+`/g, "");

const assertAddressesExist = (text: string): void => {
  for (const [address] of text.matchAll(/https:\/\/(?:blueprints\.chrisbusse\.com|raw\.githubusercontent\.com\/busse\/blueprints-for-twilio\/main)[^\s)"`,]*/g)) {
    const clean = address.replace(/\.$/, "").split("#")[0] ?? "";
    if (clean.startsWith(siteUrl)) {
      const path = clean.slice(siteUrl.length);
      assert.ok(existsSync(join(builtSiteDirectory, path.endsWith("/") || path === "" ? `${path}/index.html` : path)), clean);
    } else {
      assert.ok(existsSync(join(repositoryDirectory, clean.split("/main/")[1] ?? "missing")), clean);
    }
  }
};

describe("each page for search engines and AI tools", () => {
  for (const page of pages) {
    it(page.path, () => {
      const html = readBuiltFile(page);
      const markdown = built(markdownOf(page.path));
      assert.ok(html.includes(`type="text/markdown"`) && html.includes(`href="${siteUrl}/${markdownOf(page.path)}"`));
      const description = /<meta name="description" content="([^"]*)"/.exec(html)?.[1] ?? "";
      assert.ok(description.length > 50 && description.length <= 170, `the description has ${description.length} characters`);
      const facts = JSON.parse(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(html)?.[1] ?? "null");
      assert.equal(facts["@context"], "https://schema.org");
      const tag = (property: string): string => new RegExp(`property="${property}" content="([^"]*)"`).exec(html)?.[1] ?? "";
      const picture = readFileSync(join(builtSiteDirectory, new URL(tag("og:image")).pathname));
      assert.deepEqual(
        [tag("og:image:width"), tag("og:image:height")],
        [String(picture.readUInt32BE(16)), String(picture.readUInt32BE(20))],
        "the tags give the picture's real size",
      );
      assert.ok(tag("og:title").includes("Blueprints for Twilio"));
      assert.ok(markdown.startsWith("# ") && markdown.includes(independenceNotice));
      assert.doesNotMatch(withoutCode(markdown), /<\/?(?:a|p|div|span|h[1-6]|li|ol|strong|article|aside|details|summary|video)\b|\]\(\//);
      assertAddressesExist(markdown);
      if (page.path !== "index.html") assert.ok(html.includes("Copy as Markdown") && html.includes("Build with AI"));
    });
  }
});

describe("the files for AI tools", () => {
  it("name every page and every blueprint, and only addresses that exist", () => {
    const index = built("llms.txt");
    for (const { path } of pages) assert.ok(index.includes(`${siteUrl}/${markdownOf(path)}`), path);
    for (const { folder } of blueprints) assert.ok(index.includes(`/blueprints/${folder}/AGENTS.md`), folder);
    assert.ok(index.includes(independenceNotice));
    assertAddressesExist(index);
    assertAddressesExist(built("llms-full.txt"));
  });

  it("list the same blueprints as ready as the home page does", () => {
    const home = built("index.html");
    for (const { page, isReady } of blueprints) {
      const card = home.split("<article").find((part) => part.includes(`/blueprints/${page}/`)) ?? "";
      assert.equal(!card.includes("Upcoming release"), isReady, page);
    }
  });

  it("let every crawler in and point to the sitemap", () => {
    assert.match(built("robots.txt"), /User-agent: \*\nAllow: \/\n/);
    assert.ok(built("robots.txt").includes(`${siteUrl}/sitemap-index.xml`));
  });
});

describe("each blueprint's limits", () => {
  for (const { page, folder } of blueprints) {
    it(`are at the start of the README, AGENTS.md, and page of ${folder}`, () => {
      const directory = join(repositoryDirectory, "blueprints", folder);
      const limitsIn = (text: string): number => {
        const section = /^## Know before you use it\n([\s\S]*?)^## /m.exec(text)?.[1] ?? "";
        return section.split("\n").filter((line) => line.startsWith("- ")).length;
      };
      const counts = [
        readFileSync(join(directory, "README.md"), "utf8"),
        readFileSync(join(directory, "AGENTS.md"), "utf8"),
        built(`blueprints/${page}.md`),
      ].map(limitsIn);
      assert.ok(counts.every((count) => count > 0 && count === counts[0]), counts.join(", "));
    });

    it(`say so when ${folder} doesn't include the Agent Connect SDK`, () => {
      const directory = join(repositoryDirectory, "blueprints", folder);
      const manifest = JSON.parse(readFileSync(join(directory, "package.json"), "utf8")) as { dependencies?: Record<string, string> };
      const hasSdk = "twilio-agent-connect" in (manifest.dependencies ?? {});
      assert.equal(!built(`blueprints/${page}.md`).includes("doesn't include the Agent Connect SDK"), hasSdk);
    });
  }
});

describe("the prompts", () => {
  it("read the same on the home page, on Build with AI, and in the code", () => {
    for (const path of ["index.md", "build-with-ai.md"]) assert.ok(built(path).includes(choosingPrompt), path);
  });

  it("ask for the developer's yes before money or changes", () => {
    for (const { page } of blueprints) assert.ok(built(`blueprints/${page}/index.html`).includes("Ask me before you create anything"), page);
  });
});

describe("the Markdown conversion", () => {
  it("leaves code as written and makes links absolute", () => {
    assert.equal(
      convertBody("See [costs](/costs/#bill) and `<host>`.\n\n```sh\nmake x DOMAIN=<host> # [a](/b/)\n```"),
      `See [costs](${siteUrl}/costs.md#bill) and \`<host>\`.\n\n\`\`\`sh\nmake x DOMAIN=<host> # [a](/b/)\n\`\`\``,
    );
  });
});
