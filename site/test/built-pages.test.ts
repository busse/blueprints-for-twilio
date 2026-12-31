// Checks every page in the built site: it carries the non-affiliation
// notice and the trademark rights notice in readable text, sets "for Twilio"
// apart from the project's own word in the header, has exactly one h1, and
// has a title. It also checks that no built file uses Twilio's red.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { trademarkNotice } from "../src/notices.ts";
import {
  affiliationNotice,
  listBuiltFiles,
  listBuiltPages,
  readBuiltFile,
  visibleText,
  withoutScriptsAndStyles,
} from "../scripts/built-site.ts";

const pages = listBuiltPages();

describe("every built page", () => {
  it("includes the expected pages", () => {
    const paths = pages.map((page) => page.path);
    for (const expectedPath of [
      "index.html",
      "404.html",
      "build-with-ai/index.html",
      "demo-videos/index.html",
      "blueprints/index.html",
      "blueprints/multi-tenant-agent-connect/index.html",
      "blueprints/outbound-reminders-and-rescheduling/index.html",
      "blueprints/human-approval/index.html",
      "blueprints/supervision-loop/index.html",
      "blueprints/per-conversation-receipts/index.html",
      "blueprints/agent-connect-on-cloudflare-workers/index.html",
      "how-they-fit-together/index.html",
      "what-we-learned/index.html",
      "getting-started/index.html",
      "costs/index.html",
      "production/index.html",
      "versions/index.html",
      "contributing/index.html",
      "license/index.html",
    ]) {
      assert.ok(paths.includes(expectedPath), `${expectedPath} is missing from the built site`);
    }
  });

  for (const page of pages) {
    describe(page.path, () => {
      const html = readBuiltFile(page);

      it("carries the non-affiliation notice in readable text", () => {
        assert.ok(
          visibleText(html).includes(affiliationNotice),
          `${page.path} does not show the notice`,
        );
      });

      it("carries the trademark rights notice in readable text", () => {
        assert.ok(
          visibleText(html).includes(trademarkNotice),
          `${page.path} does not show the trademark notice`,
        );
      });

      it("sets the Twilio name apart from the project's own word in the header", () => {
        assert.match(
          html,
          /<span class="site-title-own-name"[^>]*>Blueprints<\/span>\s*<span class="site-title-relation"[^>]*>for Twilio<\/span>/,
          `${page.path} does not set "for Twilio" apart in the site title`,
        );
      });

      it("has exactly one h1", () => {
        const headingCount = withoutScriptsAndStyles(html).match(/<h1[\s>]/gi)?.length ?? 0;
        assert.equal(headingCount, 1, `${page.path} has ${headingCount} h1 elements`);
      });

      it("has a title", () => {
        const title = /<title>([^<]*)<\/title>/i.exec(html)?.[1]?.trim() ?? "";
        assert.ok(title.length > 0, `${page.path} has no title`);
      });
    });
  }
});

/** Twilio's red, as Twilio's own site uses it. The site must not imitate Twilio's colors. */
const twilioRed = /#f22f46\b/i;

describe("every built text file", () => {
  for (const file of listBuiltFiles().filter((builtFile) =>
    [".html", ".css", ".svg", ".js"].some((extension) => builtFile.path.endsWith(extension)),
  )) {
    it(`${file.path} doesn't use Twilio's red`, () => {
      assert.doesNotMatch(readBuiltFile(file), twilioRed, `${file.path} uses Twilio's red`);
    });
  }
});
