// Accessibility and product copy on every rendered console page. The lint
// is dependency-free and reads markup only, so color contrast and keyboard
// behavior are checked by hand (docs/firm-console.md lists how).
import { describe, expect, it } from "vitest";

import { PROSE_CHECKS, scanMarkdown } from "../../scripts/check-prose";
import { CONSOLE_CSS } from "../../src/console/styles";
import { fakeFor, HARBOR, HARBOR_IDS } from "./fixtures";
import { lintHtml } from "./accessibility";
import { CONSOLE_PAGES, consoleTestApp, getPage, postPage, visibleText } from "./harness";

const PATHS = [
  ...CONSOLE_PAGES,
  `/console/approvals/${HARBOR_IDS.proposals.weekend}`,
  `/console/approvals/${HARBOR_IDS.proposals.overdueCancel}`,
  "/console/ledger",
];

const ROLES = ["odessa", "milo", "corin", "wren"] as const;

const pagesFor = async (key: string) => {
  const pages: { path: string; html: string }[] = [];
  for (const path of PATHS) {
    const page = await getPage(consoleTestApp(fakeFor(HARBOR, key)), path);
    pages.push({ path, html: page.html });
  }
  const refused = await postPage(consoleTestApp(fakeFor(HARBOR, key)), `/console/approvals/${HARBOR_IDS.proposals.overdueCancel}/approve`);
  pages.push({ path: "refused decision", html: refused.html });
  return pages;
};

describe("the accessibility lint", () => {
  it("catches each problem it looks for", () => {
    const broken =
      '<html><head></head><body><h2>Out of order</h2><h1>Title</h1><h1>Again</h1><h4>Skip</h4>' +
      '<input id="a"><select name="b"></select><img src="x"><button></button><a href="/"></a>' +
      '<table><thead><tr><th>Header</th></tr></thead></table><p id="x"></p><p id="x"></p></body></html>';
    const rules = new Set(lintHtml(broken).map((finding) => finding.rule));
    expect(rules).toEqual(
      new Set([
        "document-language",
        "one-main",
        "one-h1",
        "heading-order",
        "control-label",
        "image-alt",
        "button-name",
        "link-name",
        "header-scope",
        "unique-id",
      ]),
    );
  });
});

describe.each(ROLES)("pages for %s", (key) => {
  it("pass the accessibility lint", async () => {
    for (const page of await pagesFor(key)) {
      expect(lintHtml(page.html), page.path).toEqual([]);
    }
  });

  it("follow the product copy rules", async () => {
    const proseChecks = new Set(["Em dash", "Spaced en dash used as a dash", "Semicolon in prose", "Middle-dot chain", "Contrast slogan", "Avoid list", "Filler openers", "Exclamation points"]);
    expect(PROSE_CHECKS.filter((check) => proseChecks.has(check.name))).toHaveLength(proseChecks.size);
    for (const page of await pagesFor(key)) {
      const text = visibleText(page.html);
      const findings = scanMarkdown(page.path, text).filter((finding) => proseChecks.has(finding.check));
      expect(findings, page.path).toEqual([]);
      expect(text, page.path).not.toMatch(/\b(click|tap)\b/i);
    }
  });

  it("keep contractions out of every error", async () => {
    for (const page of await pagesFor(key)) {
      for (const match of page.html.matchAll(/role="alert">([\s\S]*?)<\/p>/g)) {
        expect(visibleText(match[1] ?? ""), page.path).not.toMatch(/n't\b|'(re|ll|ve|d|m)\b/);
      }
    }
  });
});

describe("the stylesheet", () => {
  it("shows focus and lays out for a phone width", () => {
    expect(CONSOLE_CSS).toContain(":focus-visible");
    expect(CONSOLE_CSS).toMatch(/@media \(max-width: 48rem\)/);
  });
});
