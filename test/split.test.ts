// Tests for scripts/split/split.ts, which generates one standalone
// repository tree per blueprint, and checks that the files the blueprints
// share by design haven't drifted apart or away from the template.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import {
  blueprintFolders,
  checkTreeLinks,
  generatedWorkflow,
  hasDatabaseStack,
  headingSlug,
  leakingAncestor,
  loadTargets,
  markdownAnchors,
  markdownLinks,
  parseArguments,
  rewriteLink,
  rewriteMarkdown,
  sourceNotice,
  sourceRoot,
  trackedFiles,
  writeTree,
} from "../scripts/split/split";

const targets = loadTargets();
const base = "https://github.com/busse/blueprints-for-twilio";
const readSource = (path: string): string => readFileSync(join(sourceRoot, path), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "split-test-"));

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

describe("the target mapping", () => {
  it("names the source repository and its branch", () => {
    expect(targets.sourceRepository).toBe("busse/blueprints-for-twilio");
    expect(targets.sourceBranch).toBe("main");
  });

  it("has one target for every blueprint folder except the template", () => {
    expect(targets.blueprints.map((target) => target.folder).sort()).toEqual(blueprintFolders());
    expect(blueprintFolders()).not.toContain("template");
    expect(blueprintFolders()).toHaveLength(6);
  });

  it("names each repository busse/blueprint-<folder>", () => {
    for (const target of targets.blueprints) expect(target.repository).toBe(`busse/blueprint-${target.folder}`);
  });

  it("publishes the first release's four, and holds back the two upcoming releases", () => {
    const foldersWhere = (publish: boolean) => targets.blueprints.filter((target) => target.publish === publish).map((target) => target.folder);
    expect(foldersWhere(true)).toEqual(["agent-connect-on-workers", "human-approval-over-a2h", "multi-tenant-agent-connect", "per-conversation-receipts"]);
    expect(foldersWhere(false)).toEqual(["outbound-reminders", "supervision-loop"]);
  });

  it("says in every description that it's for Twilio and independent, within GitHub's 350 characters", () => {
    for (const { description } of targets.blueprints) {
      expect(description).toMatch(/^For Twilio: .+ Independent, not affiliated with Twilio\.$/);
      expect(description.length).toBeLessThanOrEqual(350);
    }
    expect(targets.topics).toContain("twilio");
  });

  it("marks the two upcoming releases in their own README", () => {
    for (const target of targets.blueprints) {
      const readme = readSource(`blueprints/${target.folder}/README.md`);
      expect(readme.includes("This blueprint is an upcoming release."), target.folder).toBe(!target.publish);
    }
  });
});

describe("link rewriting", () => {
  const rewrite = (target: string, file = "blueprints/outbound-reminders/README.md"): string =>
    rewriteLink(target, file, "outbound-reminders", targets);

  it("keeps links that stay inside the blueprint folder", () => {
    expect(rewrite("docs/architecture.md")).toBe("docs/architecture.md");
    expect(rewrite("../README.md", "blueprints/outbound-reminders/docs/architecture.md")).toBe("../README.md");
    expect(rewrite("WRITEUP.md#deploy-it")).toBe("WRITEUP.md#deploy-it");
  });

  it("keeps external links, fragments, and mail links", () => {
    for (const target of ["https://www.twilio.com/docs", "#claim", "mailto:someone@example.com", "//example.com/x"]) {
      expect(rewrite(target)).toBe(target);
    }
  });

  it("rewrites a link to a sibling blueprint to an absolute /tree/ link", () => {
    expect(rewrite("../agent-connect-on-workers/")).toBe(`${base}/tree/main/blueprints/agent-connect-on-workers`);
    expect(rewrite("../../agent-connect-on-workers/", "blueprints/outbound-reminders/docs/architecture.md")).toBe(
      `${base}/tree/main/blueprints/agent-connect-on-workers`,
    );
  });

  it("rewrites a link to a file in the main repository to an absolute /blob/ link with its fragment", () => {
    expect(rewrite("../../docs/reminders.md#top")).toBe(`${base}/blob/main/docs/reminders.md#top`);
    expect(rewrite("../../README.md")).toBe(`${base}/blob/main/README.md`);
    expect(rewrite("../..")).toBe(base);
  });

  it("treats a root-relative link as a path in the main repository", () => {
    expect(rewrite("/docs/reminders.md")).toBe(`${base}/blob/main/docs/reminders.md`);
    expect(rewrite("/blueprints/outbound-reminders/WRITEUP.md")).toBe("WRITEUP.md");
  });

  it("rewrites inline links, reference definitions, and HTML attributes, and leaves fenced code alone", () => {
    const markdown = [
      "See [the demo](../../README.md \"title\") and ![a diagram](<../agent-connect-on-workers/>).",
      "[sibling]: ../multi-tenant-agent-connect/",
      '<a href="../../docs/reminders.md">reminders</a>',
      "```md",
      "[kept](../../README.md)",
      "```",
    ].join("\n");
    expect(rewriteMarkdown(markdown, "blueprints/outbound-reminders/README.md", "outbound-reminders", targets)).toBe(
      [
        `See [the demo](${base}/blob/main/README.md "title") and ![a diagram](<${base}/tree/main/blueprints/agent-connect-on-workers>).`,
        `[sibling]: ${base}/tree/main/blueprints/multi-tenant-agent-connect`,
        `<a href="${base}/blob/main/docs/reminders.md">reminders</a>`,
        "```md",
        "[kept](../../README.md)",
        "```",
      ].join("\n"),
    );
  });
});

describe("the link checker", () => {
  it("makes GitHub's heading anchors", () => {
    expect(headingSlug("Deploy it")).toBe("deploy-it");
    expect(headingSlug("Why we key sessions on `profile_id`")).toBe("why-we-key-sessions-on-profile_id");
    expect(headingSlug("Set up (10 minutes)")).toBe("set-up-10-minutes");
    expect([...markdownAnchors("# Notes\n## Notes\n```\n# not a heading\n```\n")]).toEqual(["notes", "notes-1"]);
  });

  it("finds broken, escaping, and root-relative links, missing anchors, and bad links into the main repository", () => {
    const tree = join(scratch, "broken-tree");
    mkdirSync(join(tree, "docs"), { recursive: true });
    writeFileSync(join(tree, "WRITEUP.md"), "# Write-up\n\n## Deploy it\n");
    writeFileSync(
      join(tree, "README.md"),
      [
        "[fine](WRITEUP.md#deploy-it) [fine too](docs/) [external](https://example.com/missing)",
        "[missing](docs/nothing.md) [escapes](../outside.md) [rooted](/docs/)",
        "[no anchor](WRITEUP.md#nothing) [here](#nowhere)",
        `[main repo](${base}/blob/main/README.md) [wrong kind](${base}/blob/main/docs) [gone](${base}/blob/main/nothing.md)`,
      ].join("\n"),
    );
    const problems = checkTreeLinks(tree, targets).map((problem) => problem.target);
    expect(problems).toEqual([
      "docs/nothing.md",
      "../outside.md",
      "/docs/",
      "WRITEUP.md#nothing",
      "#nowhere",
      `${base}/blob/main/docs`,
      `${base}/blob/main/nothing.md`,
    ]);
  });

  it("lists links outside fenced code only", () => {
    expect(markdownLinks("[a](x.md)\n~~~\n[b](y.md)\n~~~\n[c](z.md)").map((link) => link.target)).toEqual(["x.md", "z.md"]);
  });
});

describe("the command line", () => {
  it("needs an output folder and knows its options", () => {
    expect(() => parseArguments([])).toThrow(/--out/);
    expect(() => parseArguments(["--out", "x", "--push"])).toThrow(/Unknown option/);
    expect(parseArguments(["--out", "x", "--only", "supervision-loop", "--dry-run"])).toMatchObject({
      only: ["supervision-loop"],
      dryRun: true,
      databaseLock: null,
    });
  });

  it("refuses a dry run under a folder whose packages a tree could borrow", () => {
    expect(leakingAncestor(join(sourceRoot, "blueprints", "x"))).toBe(sourceRoot);
  });
});

describe.each(targets.blueprints)("the generated tree for $folder", (target) => {
  const tree = join(scratch, target.folder);
  writeTree(target, tree, targets);
  const readTree = (path: string): string => readFileSync(join(tree, path), "utf8");
  const withDatabase = hasDatabaseStack(readSource(`blueprints/${target.folder}/Makefile`));

  it("passes the link checker", () => {
    expect(checkTreeLinks(tree, targets)).toEqual([]);
  });

  it("holds the folder's tracked files at its root, and no dependency, build output, or local secret", () => {
    for (const file of trackedFiles(target.folder)) expect(existsSync(join(tree, file)), file).toBe(true);
    for (const name of ["node_modules", ".env", ".dev.vars", ".wrangler", ".local"]) {
      expect(existsSync(join(tree, name)), name).toBe(false);
    }
    expect(existsSync(join(tree, "Makefile"))).toBe(true);
  });

  it("carries the repository's LICENSE and the source notice in its README", () => {
    expect(readTree("LICENSE")).toBe(readSource("LICENSE"));
    expect(readTree("README.md")).toContain(sourceNotice(target, targets));
  });

  it("puts the source notice near the top of the folder's README", () => {
    const readme = readSource(`blueprints/${target.folder}/README.md`);
    const firstSection = readme.indexOf("\n## ");
    expect(readme.indexOf(sourceNotice(target, targets))).toBeGreaterThan(0);
    expect(readme.indexOf(sourceNotice(target, targets))).toBeLessThan(firstSection);
  });

  it("has a CI workflow that runs make setup, make test, and make check, read-only and with no secret", () => {
    const workflow = readTree(".github/workflows/ci.yml");
    expect(workflow).toBe(generatedWorkflow(target, targets, withDatabase));
    const steps = Array.from(workflow.matchAll(/run: (make [\w-]+)/g), (match) => match[1]);
    expect(steps).toEqual(
      withDatabase
        ? ["make setup", "make db-start", "make test", "make check", "make db-stop"]
        : ["make setup", "make test", "make check"],
    );
    expect(workflow).toMatch(/^permissions:\n {2}contents: read\n(?! )/m);
    expect(workflow).not.toMatch(/secrets\.|deploy|schedule/);
  });

  it("has no relative Markdown link that leaves the tree", () => {
    for (const file of readdirSync(tree).filter((name) => name.endsWith(".md"))) {
      for (const { target: link } of markdownLinks(readTree(file))) expect(link, `${file} ${link}`).not.toMatch(/^\.\.\//);
    }
  });
});

describe("the split workflow", () => {
  const workflow = readSource(".github/workflows/split.yml");
  const guard = "if: github.repository == 'busse/blueprints-for-twilio' && vars.SPLIT_ENABLED == 'true'";

  it("guards every job so it does nothing until it's switched on", () => {
    const jobs = workflow.split(/^jobs:\s*$/m)[1] ?? "";
    const jobNames = Array.from(jobs.matchAll(/^ {2}([\w-]+):\s*$/gm), (match) => match[1]);
    expect(jobNames).toEqual(["plan", "push"]);
    for (const job of jobs.split(/^ {2}[\w-]+:\s*$/m).slice(1)) expect(job).toContain(`    ${guard}\n`);
  });

  it("runs on a push to main that touches blueprints/, or by hand", () => {
    expect(workflow).toMatch(/^on:\n {2}push:\n {4}branches: \[main\]\n {4}paths:\n {6}- "blueprints\/\*\*"\n {2}workflow_dispatch:\n/m);
  });

  it("reads only the SPLIT_PUSH_TOKEN secret and the mapping file", () => {
    expect(Array.from(workflow.matchAll(/secrets\.(\w+)/g), (match) => match[1])).toEqual(["SPLIT_PUSH_TOKEN"]);
    expect(workflow).toContain("jq -c '[.blueprints[] | select(.publish)]' scripts/split/targets.json");
    expect(workflow).toMatch(/^permissions:\n {2}contents: read\n(?! )/m);
  });
});

// Files the blueprints share by design. A difference between them is drift.
describe("files the blueprints share by design", () => {
  const folders = [...blueprintFolders(), "template"];
  const read = (folder: string, path: string): string => readSource(`blueprints/${folder}/${path}`);
  const reportSection = (folder: string): string =>
    read(folder, "SECURITY.md").split(/^## Report a problem\s*$/m)[1]?.split(/^## /m)[0]?.replace(/<!--[\s\S]*?-->/g, "").trim() ?? "";
  const headings = (markdown: string): string[] => Array.from(markdown.matchAll(/^#{1,2} (.+?)\s*$/gm), (match) => match[1] ?? "");

  it.each(folders)("%s has the repository's LICENSE, byte for byte", (folder) => {
    expect(read(folder, "LICENSE")).toBe(readSource("LICENSE"));
  });

  it("has the same CODE_OF_CONDUCT.md in every blueprint that has one, and in the template", () => {
    const present = folders.filter((folder) => existsSync(join(sourceRoot, "blueprints", folder, "CODE_OF_CONDUCT.md")));
    if (present.length === 0) return;
    expect(present).toEqual(folders);
    for (const folder of present) expect(read(folder, "CODE_OF_CONDUCT.md")).toBe(read("template", "CODE_OF_CONDUCT.md"));
  });

  it("words the SECURITY.md report section the same way in every blueprint", () => {
    const sections = blueprintFolders().map(reportSection);
    expect(new Set(sections).size).toBe(1);
    expect(sections[0]).toMatch(/^Don't open a public issue for a security problem\./);
  });

  it("keeps the template's SECURITY.md headings and its report rule in every blueprint", () => {
    const templateSecurity = read("template", "SECURITY.md");
    for (const folder of blueprintFolders()) expect(headings(read(folder, "SECURITY.md")), folder).toEqual(headings(templateSecurity));
    const firstSentence = reportSection("template").split(". ")[0] ?? "";
    expect(firstSentence).toBe("Don't open a public issue for a security problem");
    for (const folder of blueprintFolders()) expect(reportSection(folder)).toContain(firstSentence);
  });

  it.each(blueprintFolders())("%s ships every standard file the template ships", (folder) => {
    for (const file of [
      "README.md",
      "WRITEUP.md",
      "SECURITY.md",
      "COMPLIANCE.md",
      "CONTRIBUTING.md",
      "AGENTS.md",
      "Makefile",
      "package.json",
      "package-lock.json",
      "tsconfig.json",
      ".gitignore",
      ".github/workflows/ci.yml",
      "docs/architecture.md",
      "docs/workshop-guide.md",
      "test/claim.test.ts",
    ]) {
      expect(existsSync(join(sourceRoot, "blueprints", folder, file)), file).toBe(true);
      expect(existsSync(join(sourceRoot, "blueprints", "template", file)), `template ${file}`).toBe(true);
    }
  });

  it.each(blueprintFolders())("%s ignores everything the template ignores", (folder) => {
    const ignored = read(folder, ".gitignore").split("\n");
    for (const entry of read("template", ".gitignore").split("\n").filter(Boolean)) expect(ignored, entry).toContain(entry);
  });

  it.each(blueprintFolders())("%s pins the same actions as the template and the generated workflows", (folder) => {
    const pins = (workflow: string): string[] => Array.from(workflow.matchAll(/uses: (\S+)/g), (match) => match[1] ?? "");
    const templatePins = pins(read("template", ".github/workflows/ci.yml"));
    const generatedPins = pins(generatedWorkflow({ folder, repository: `busse/blueprint-${folder}`, publish: true, description: "" }, targets, true));
    for (const pin of pins(read(folder, ".github/workflows/ci.yml"))) expect(generatedPins).toContain(pin);
    for (const pin of templatePins) expect(generatedPins).toContain(pin);
  });

  it.each(folders)("%s carries the non-affiliation notice in README, CONTRIBUTING, and AGENTS", (folder) => {
    const notice = "This project is independent and is not affiliated with or endorsed by Twilio.";
    for (const file of ["README.md", "CONTRIBUTING.md", "AGENTS.md"]) expect(read(folder, file), file).toContain(notice);
  });
});
