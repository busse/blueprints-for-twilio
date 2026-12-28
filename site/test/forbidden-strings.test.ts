// Checks that the built site never uses words the writing style guide rules
// out. One phrase is refused in every built file, scripts and styles
// included. The avoid-list words are refused in every page's markup outside
// scripts and styles, which is where the site's own words are.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  listBuiltFiles,
  listBuiltPages,
  readBuiltFile,
  withoutScriptsAndStyles,
} from "../scripts/built-site.ts";

/** Refused anywhere in the built output, ignoring case. */
export const forbiddenEverywhere = [/reference product/i];

/** The style guide's avoid list. Each is refused as a whole word in page markup. */
export const avoidListWords = [
  "just",
  "simply",
  "easily",
  "easy",
  "simple",
  "seamless",
  "seamlessly",
  "robust",
  "powerful",
  "cutting-edge",
  "best-in-class",
  "world-class",
  "game-changing",
  "next-generation",
  "leverage",
  "utilize",
  "unlock",
  "empower",
  "elevate",
  "supercharge",
  "transform",
  "revolutionize",
  "delve",
  "deep dive",
  "landscape",
  "ecosystem",
  "journey",
  "realm",
  "tapestry",
  "crucial",
  "vital",
  "honest",
  "honestly",
  "genuinely",
  "truly",
  "showcase",
];

const textFileExtensions = [".html", ".js", ".css", ".json", ".xml", ".txt", ".svg"];

describe("the built site", () => {
  for (const file of listBuiltFiles().filter((builtFile) =>
    textFileExtensions.some((extension) => builtFile.path.endsWith(extension)),
  )) {
    it(`${file.path} contains no forbidden phrase`, () => {
      const content = readBuiltFile(file);
      for (const pattern of forbiddenEverywhere) {
        assert.doesNotMatch(content, pattern, `${file.path} matches ${pattern}`);
      }
    });
  }

  for (const page of listBuiltPages()) {
    it(`${page.path} uses no word from the avoid list`, () => {
      const markup = withoutScriptsAndStyles(readBuiltFile(page));
      for (const word of avoidListWords) {
        const pattern = new RegExp(`\\b${word}\\b`, "i");
        assert.doesNotMatch(markup, pattern, `${page.path} uses "${word}"`);
      }
    });
  }
});
