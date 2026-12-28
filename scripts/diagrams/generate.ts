// Writes every diagram in the repository from the definitions in this folder.
// Run `npm run diagrams` after changing a definition. With --check it writes
// nothing and exits with 1 when a file on disk differs from what the
// definitions draw, which test/diagrams.test.ts also checks.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { DIAGRAM_FILES } from "./files";

const repositoryRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const checkOnly = process.argv.includes("--check");

const stale: string[] = [];
for (const file of DIAGRAM_FILES) {
  const contents = file.render();
  for (const path of file.paths) {
    const absolute = join(repositoryRoot, path);
    const current = existsSync(absolute) ? readFileSync(absolute, "utf8") : "";
    if (current === contents) continue;
    if (checkOnly) stale.push(path);
    else {
      writeFileSync(absolute, contents);
      console.log(`wrote ${path}`);
    }
  }
}

if (checkOnly && stale.length > 0) {
  console.error(`These diagrams differ from their definitions. Run npm run diagrams:\n${stale.join("\n")}`);
  process.exit(1);
}
