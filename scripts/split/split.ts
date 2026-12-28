// Generates a standalone repository tree for each blueprint in blueprints/,
// except the template. This repository stays the single source of truth.
// Each tree holds the blueprint folder's tracked files at its root, the
// repository's LICENSE, and a CI workflow that runs the blueprint's own
// make targets. Markdown links that point out of the folder by relative path
// are rewritten to absolute links into this repository, and a link checker
// runs over each tree before anything else happens to it.
//
// scripts/split/targets.json maps each folder to its repository name.
//
//   npx tsx scripts/split/split.ts --out <dir>
//   npx tsx scripts/split/split.ts --out <dir> --only supervision-loop
//   npx tsx scripts/split/split.ts --out <dir> --dry-run
//   npx tsx scripts/split/split.ts --out <dir> --dry-run --database-lock <dir>
//
// Without --dry-run, the script writes and checks the trees and stops. With
// --dry-run, it also runs make setup, make test, and make check in each tree,
// which proves each blueprint works outside this repository. A blueprint
// whose Makefile defines db-start gets make db-start before its tests and
// make db-stop after them. With --database-lock, the script holds that lock
// directory (created with mkdir, removed with rmdir) for as long as a stack
// runs. The dry run never pushes and never needs an account.

import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  rmdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export type SplitTarget = {
  folder: string;
  repository: string;
  /** Whether the split workflow pushes it. A blueprint that isn't ready yet stays in this repository only. */
  publish: boolean;
  /** The repository's description on GitHub, set by hand when it's created (docs/publishing.md). */
  description: string;
};

export type SplitTargets = {
  sourceRepository: string;
  sourceBranch: string;
  /** The topics each generated repository gets on GitHub. */
  topics: string[];
  blueprints: SplitTarget[];
};

export type LinkProblem = {
  file: string;
  target: string;
  reason: string;
};

export const sourceRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

export const targetsPath = join(sourceRoot, "scripts", "split", "targets.json");

export const loadTargets = (path: string = targetsPath): SplitTargets =>
  JSON.parse(readFileSync(path, "utf8")) as SplitTargets;

export const sourceRepositoryUrl = (targets: SplitTargets): string =>
  `https://github.com/${targets.sourceRepository}`;

/** The blueprint folders in blueprints/, without the template. */
export const blueprintFolders = (root: string = sourceRoot): string[] =>
  readdirSync(join(root, "blueprints"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name !== "template")
    .map((entry) => entry.name)
    .sort();

/**
 * The sentence every blueprint README carries near its top. It names the
 * folder in this repository as the source and tells readers where changes go.
 */
export const sourceNotice = (target: SplitTarget, targets: SplitTargets): string =>
  `The \`blueprints/${target.folder}\` folder of [${targets.sourceRepository}](${sourceRepositoryUrl(targets)}) ` +
  `is the source of this blueprint, and any standalone copy such as \`${target.repository}\` is generated from it, ` +
  `so send issues and pull requests to ${targets.sourceRepository}.`;

// ---------------------------------------------------------------------------
// Markdown links

/** A link target found in a Markdown line, with its position in the line. */
type FoundLink = { start: number; end: number; target: string };

const INLINE_LINK = /\]\(\s*(<[^>]*>|[^\s)]+)(\s+(?:"[^"]*"|'[^']*'))?\s*\)/g;
const REFERENCE_DEFINITION = /^(\s{0,3}\[[^\]]+\]:\s*)(<[^>]*>|\S+)/;
const HTML_ATTRIBUTE = /\b(?:href|src)="([^"]+)"/g;
const FENCE = /^\s{0,3}(`{3,}|~{3,})/;

const findLinksInLine = (line: string): FoundLink[] => {
  const found: FoundLink[] = [];
  for (const match of line.matchAll(INLINE_LINK)) {
    const raw = match[1] ?? "";
    const offset = (match.index ?? 0) + match[0].indexOf(raw);
    const bracketed = raw.startsWith("<");
    found.push({
      start: offset + (bracketed ? 1 : 0),
      end: offset + raw.length - (bracketed ? 1 : 0),
      target: bracketed ? raw.slice(1, -1) : raw,
    });
  }
  const definition = REFERENCE_DEFINITION.exec(line);
  if (definition) {
    const raw = definition[2] ?? "";
    const offset = (definition[1] ?? "").length;
    const bracketed = raw.startsWith("<");
    found.push({
      start: offset + (bracketed ? 1 : 0),
      end: offset + raw.length - (bracketed ? 1 : 0),
      target: bracketed ? raw.slice(1, -1) : raw,
    });
  }
  for (const match of line.matchAll(HTML_ATTRIBUTE)) {
    const raw = match[1] ?? "";
    const offset = (match.index ?? 0) + match[0].indexOf(raw);
    found.push({ start: offset, end: offset + raw.length, target: raw });
  }
  return found.sort((first, second) => first.start - second.start);
};

/** Calls `visit` for each link outside fenced code, and returns the text with each link replaced by its result. */
export const mapMarkdownLinks = (markdown: string, visit: (target: string, lineNumber: number) => string): string => {
  let fence: string | null = null;
  return markdown
    .split("\n")
    .map((line, index) => {
      const fenceMatch = FENCE.exec(line);
      if (fenceMatch) {
        const marker = fenceMatch[1] ?? "";
        if (fence === null) fence = marker;
        else if (marker.startsWith(fence[0] ?? "") && marker.length >= fence.length) fence = null;
        return line;
      }
      if (fence !== null) return line;
      let rewritten = "";
      let position = 0;
      for (const link of findLinksInLine(line)) {
        if (link.start < position) continue;
        rewritten += line.slice(position, link.start) + visit(link.target, index + 1);
        position = link.end;
      }
      return rewritten + line.slice(position);
    })
    .join("\n");
};

/** Every link target in a Markdown file outside fenced code, with its line number. */
export const markdownLinks = (markdown: string): Array<{ target: string; line: number }> => {
  const links: Array<{ target: string; line: number }> = [];
  mapMarkdownLinks(markdown, (target, line) => {
    links.push({ target, line });
    return target;
  });
  return links;
};

const SCHEME = /^[a-z][a-z0-9+.-]*:/i;

/** True for a link that names a path, either relative or from the repository root. */
export const isPathLink = (target: string): boolean =>
  target.length > 0 && !target.startsWith("#") && !target.startsWith("//") && !SCHEME.test(target);

const splitTarget = (target: string): { path: string; suffix: string } => {
  const index = target.search(/[?#]/);
  return index === -1 ? { path: target, suffix: "" } : { path: target.slice(0, index), suffix: target.slice(index) };
};

/**
 * Rewrites one link in a file of this repository. A link that stays inside
 * the blueprint folder is kept. A link that leaves it becomes an absolute
 * /tree/ or /blob/ link into the source repository.
 */
export const rewriteLink = (
  target: string,
  fileRepositoryPath: string,
  folder: string,
  targets: SplitTargets,
  root: string = sourceRoot,
): string => {
  if (!isPathLink(target)) return target;
  const { path, suffix } = splitTarget(target);
  const decoded = decodeURIComponent(path);
  const repositoryPath = decoded.startsWith("/")
    ? posix.normalize(decoded.slice(1))
    : posix.normalize(posix.join(posix.dirname(fileRepositoryPath), decoded));
  const folderPrefix = `blueprints/${folder}`;
  if (repositoryPath === folderPrefix || repositoryPath.startsWith(`${folderPrefix}/`)) {
    if (!decoded.startsWith("/")) return target;
    const inside = posix.relative(posix.dirname(fileRepositoryPath), repositoryPath) || ".";
    return `${inside}${decoded.endsWith("/") ? "/" : ""}${suffix}`;
  }
  const trimmed = repositoryPath.replace(/\/+$/, "");
  const base = sourceRepositoryUrl(targets);
  if (trimmed === "" || trimmed === ".") return `${base}${suffix}`;
  const absolutePath = join(root, trimmed);
  const isDirectory = existsSync(absolutePath) ? statSync(absolutePath).isDirectory() : decoded.endsWith("/");
  return `${base}/${isDirectory ? "tree" : "blob"}/${targets.sourceBranch}/${trimmed}${suffix}`;
};

export const rewriteMarkdown = (
  markdown: string,
  fileRepositoryPath: string,
  folder: string,
  targets: SplitTargets,
  root: string = sourceRoot,
): string => mapMarkdownLinks(markdown, (target) => rewriteLink(target, fileRepositoryPath, folder, targets, root));

// ---------------------------------------------------------------------------
// Link checking

/** The anchor GitHub gives a Markdown heading. */
export const headingSlug = (heading: string): string =>
  heading
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]+>/g, "")
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s/g, "-");

/** Every anchor a Markdown file defines: heading slugs, numbered for repeats, and explicit HTML ids. */
export const markdownAnchors = (markdown: string): Set<string> => {
  const anchors = new Set<string>();
  const counts = new Map<string, number>();
  let fence: string | null = null;
  for (const line of markdown.split("\n")) {
    const fenceMatch = FENCE.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1] ?? "";
      if (fence === null) fence = marker;
      else if (marker.startsWith(fence[0] ?? "") && marker.length >= fence.length) fence = null;
      continue;
    }
    if (fence !== null) continue;
    const heading = /^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
    if (heading) {
      const slug = headingSlug(heading[1] ?? "");
      const seen = counts.get(slug) ?? 0;
      anchors.add(seen === 0 ? slug : `${slug}-${seen}`);
      counts.set(slug, seen + 1);
    }
    for (const match of line.matchAll(/\b(?:id|name)="([^"]+)"/g)) anchors.add(match[1] ?? "");
  }
  return anchors;
};

const listFiles = (directory: string, base: string = directory): string[] =>
  readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === "node_modules" || entry.name === ".git") return [];
    const path = join(directory, entry.name);
    return entry.isDirectory() ? listFiles(path, base) : [relative(base, path).split(sep).join("/")];
  });

/** Why a link into the source repository is broken, or null when it isn't. */
export const repositoryLinkProblem = (target: string, targets: SplitTargets, root: string = sourceRoot): string | null => {
  const rest = splitTarget(target.slice(sourceRepositoryUrl(targets).length)).path;
  if (rest === "" || rest === "/" || rest === "/issues" || rest === "/pulls") return null;
  const match = new RegExp(`^/(tree|blob)/${targets.sourceBranch}/(.+?)/?$`).exec(rest);
  if (!match) return `not a /tree/${targets.sourceBranch}/ or /blob/${targets.sourceBranch}/ path`;
  const [, kind, path = ""] = match;
  if (path.split("/").includes("..")) return "the path leaves the repository";
  const absolutePath = join(root, decodeURIComponent(path));
  if (!existsSync(absolutePath)) return `${path} doesn't exist in the source repository`;
  const isDirectory = statSync(absolutePath).isDirectory();
  if (kind === "tree" && !isDirectory) return `${path} is a file, so the link needs /blob/`;
  if (kind === "blob" && isDirectory) return `${path} is a directory, so the link needs /tree/`;
  return null;
};

const isSourceRepositoryLink = (target: string, targets: SplitTargets): boolean => {
  const base = sourceRepositoryUrl(targets);
  return target.startsWith(base) && /^(?:$|[/#?])/.test(target.slice(base.length));
};

/**
 * Checks every link in every Markdown file of a generated tree, with no
 * network request. A path link must name a file or directory inside the
 * tree, and a fragment on a Markdown target must name one of its anchors. A
 * link into the source repository must name a path that exists there. Other
 * external links aren't checked.
 */
export const checkTreeLinks = (treeDirectory: string, targets: SplitTargets, root: string = sourceRoot): LinkProblem[] => {
  const problems: LinkProblem[] = [];
  const anchorCache = new Map<string, Set<string>>();
  const anchorsOf = (path: string): Set<string> => {
    const cached = anchorCache.get(path);
    if (cached) return cached;
    const anchors = markdownAnchors(readFileSync(path, "utf8"));
    anchorCache.set(path, anchors);
    return anchors;
  };

  for (const file of listFiles(treeDirectory).filter((path) => path.endsWith(".md"))) {
    const absoluteFile = join(treeDirectory, file);
    for (const { target, line } of markdownLinks(readFileSync(absoluteFile, "utf8"))) {
      const where = `${file}:${line}`;
      if (isSourceRepositoryLink(target, targets)) {
        const problem = repositoryLinkProblem(target, targets, root);
        if (problem !== null) problems.push({ file: where, target, reason: problem });
        continue;
      }
      if (target.startsWith("#")) {
        if (!anchorsOf(absoluteFile).has(decodeURIComponent(target.slice(1)))) {
          problems.push({ file: where, target, reason: "no such heading in this file" });
        }
        continue;
      }
      if (!isPathLink(target)) continue;
      const { path, suffix } = splitTarget(target);
      const decoded = decodeURIComponent(path);
      if (decoded.startsWith("/")) {
        problems.push({ file: where, target, reason: "a root-relative link, which depends on where the repository is hosted" });
        continue;
      }
      const resolved = resolve(dirname(absoluteFile), decoded);
      const inside = relative(treeDirectory, resolved);
      if (inside.startsWith("..") || isAbsolute(inside)) {
        problems.push({ file: where, target, reason: "the link leaves the repository" });
        continue;
      }
      if (!existsSync(resolved)) {
        problems.push({ file: where, target, reason: `${inside} doesn't exist` });
        continue;
      }
      const fragment = suffix.startsWith("#") ? suffix.slice(1) : suffix.split("#")[1];
      if (fragment && resolved.endsWith(".md") && !anchorsOf(resolved).has(decodeURIComponent(fragment))) {
        problems.push({ file: where, target, reason: `no heading for #${fragment} in ${inside}` });
      }
    }
  }
  return problems;
};

// ---------------------------------------------------------------------------
// Trees

export const hasDatabaseStack = (makefile: string): boolean => /^db-start:/m.test(makefile);

const SETUP_NODE = [
  "      - uses: actions/checkout@9c091bb21b7c1c1d1991bb908d89e4e9dddfe3e0 # v7.0.0",
  "      - uses: actions/setup-node@1d0ff469b7ec7b3cb9d8673fde0c81c44821de2a # v4.2.0",
  "        with:",
  "          node-version: 24",
  "          cache: npm",
];

const SETUP_SUPABASE = [
  "      - uses: supabase/setup-cli@46f7f98c7f948ad727d22c1e67fab04c223a0520 # v3.0.0",
  "        with:",
  "          version: 2.109.0",
];

/** The CI workflow of a generated repository. It runs the blueprint's own make targets and nothing else. */
export const generatedWorkflow = (target: SplitTarget, targets: SplitTargets, withDatabase: boolean): string =>
  [
    "name: ci",
    "",
    `# Generated by scripts/split/split.ts in ${targets.sourceRepository} from its`,
    `# blueprints/${target.folder} folder. Change it there. It runs the blueprint's`,
    "# own make setup, make test, and make check, with no account and no secret.",
    ...(withDatabase
      ? ["# The tests need the blueprint's own local Supabase stack, so the job starts", "# it first and stops it at the end."]
      : []),
    "on:",
    "  push:",
    "    branches: [main]",
    "  pull_request:",
    "",
    "permissions:",
    "  contents: read",
    "",
    "jobs:",
    "  check:",
    "    runs-on: ubuntu-latest",
    "    steps:",
    ...SETUP_NODE,
    ...(withDatabase ? SETUP_SUPABASE : []),
    "      - run: make setup",
    ...(withDatabase ? ["      - run: make db-start"] : []),
    "      - run: make test",
    "      - run: make check",
    ...(withDatabase ? ["      - if: always()", "        run: make db-stop"] : []),
    "",
  ].join("\n");

/** The blueprint folder's tracked files, as paths relative to the folder. Files deleted on disk are skipped. */
export const trackedFiles = (folder: string, root: string = sourceRoot): string[] =>
  execFileSync("git", ["-C", root, "ls-files", "-z", "--", `blueprints/${folder}`], { encoding: "utf8" })
    .split("\0")
    .filter((path) => path !== "" && existsSync(join(root, path)))
    .map((path) => path.slice(`blueprints/${folder}/`.length));

/** Writes one blueprint's standalone tree to `treeDirectory`, replacing anything there. */
export const writeTree = (
  target: SplitTarget,
  treeDirectory: string,
  targets: SplitTargets,
  root: string = sourceRoot,
): void => {
  const folderDirectory = join(root, "blueprints", target.folder);
  const readme = readFileSync(join(folderDirectory, "README.md"), "utf8");
  if (!readme.includes(sourceNotice(target, targets))) {
    throw new Error(
      `blueprints/${target.folder}/README.md doesn't carry the source notice. Add this sentence near its top:\n${sourceNotice(target, targets)}`,
    );
  }

  rmSync(treeDirectory, { recursive: true, force: true });
  for (const file of trackedFiles(target.folder, root)) {
    const destination = join(treeDirectory, file);
    mkdirSync(dirname(destination), { recursive: true });
    if (file.endsWith(".md")) {
      const source = readFileSync(join(folderDirectory, file), "utf8");
      writeFileSync(destination, rewriteMarkdown(source, `blueprints/${target.folder}/${file}`, target.folder, targets, root));
    } else {
      copyFileSync(join(folderDirectory, file), destination);
    }
  }

  copyFileSync(join(root, "LICENSE"), join(treeDirectory, "LICENSE"));
  const makefile = readFileSync(join(folderDirectory, "Makefile"), "utf8");
  mkdirSync(join(treeDirectory, ".github", "workflows"), { recursive: true });
  writeFileSync(
    join(treeDirectory, ".github", "workflows", "ci.yml"),
    generatedWorkflow(target, targets, hasDatabaseStack(makefile)),
  );
};

// ---------------------------------------------------------------------------
// Dry run

/**
 * A directory above the output folder that would let Node.js resolve a
 * package the blueprint doesn't install itself, or null when there's none.
 */
export const leakingAncestor = (directory: string): string | null => {
  let current = resolve(directory);
  for (;;) {
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
    // existsSync follows symbolic links, so a dangling link doesn't count.
    if (existsSync(join(current, "node_modules")) || existsSync(join(current, "package.json"))) return current;
  }
};

/** Environment variables a dry run never passes on, so no real credential reaches a blueprint. */
const WITHHELD_ENVIRONMENT = /^(TWILIO_|CLOUDFLARE_|SUPABASE_|ANTHROPIC_|OPENAI_|AWS_|AZURE_|GITHUB_TOKEN$|GH_TOKEN$|SPLIT_PUSH_TOKEN$)/;

const dryRunEnvironment = (): NodeJS.ProcessEnv => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !WITHHELD_ENVIRONMENT.test(name))),
  CI: "true",
  TAC_ANALYTICS_DISABLED: "true",
  WRANGLER_SEND_METRICS: "false",
});

type StepResult = { step: string; status: number; seconds: number };

const runStep = (step: string, treeDirectory: string, logPath: string): StepResult => {
  const started = Date.now();
  writeFileSync(logPath, `\n$ ${step}\n`, { flag: "a" });
  const result = spawnSync("bash", ["-c", `${step} >> "${logPath}" 2>&1`], {
    cwd: treeDirectory,
    env: dryRunEnvironment(),
    stdio: "inherit",
  });
  return { step, status: result.status ?? 1, seconds: Math.round((Date.now() - started) / 1000) };
};

const takeLock = (lockDirectory: string): void => {
  for (;;) {
    try {
      mkdirSync(lockDirectory);
      return;
    } catch {
      spawnSync("sleep", ["20"]);
    }
  }
};

export type DryRunResult = {
  folder: string;
  linkProblems: LinkProblem[];
  steps: StepResult[];
  passed: boolean;
};

const dryRunOne = (
  target: SplitTarget,
  outDirectory: string,
  targets: SplitTargets,
  databaseLock: string | null,
): DryRunResult => {
  const treeDirectory = join(outDirectory, target.folder);
  const logPath = join(outDirectory, `${target.folder}.log`);
  writeTree(target, treeDirectory, targets);
  writeFileSync(logPath, `Dry run of ${target.repository} in ${treeDirectory}\n`);
  const linkProblems = checkTreeLinks(treeDirectory, targets);
  if (linkProblems.length > 0) return { folder: target.folder, linkProblems, steps: [], passed: false };

  // A fresh repository, as a clone of the generated one would be.
  for (const gitArguments of [
    ["init", "-q", "-b", "main"],
    ["add", "-A"],
    ["-c", "user.name=split dry run", "-c", "user.email=split@example.invalid", "commit", "-q", "-m", "Generated tree"],
  ]) {
    execFileSync("git", ["-C", treeDirectory, ...gitArguments]);
  }

  const withDatabase = hasDatabaseStack(readFileSync(join(treeDirectory, "Makefile"), "utf8"));
  const steps: StepResult[] = [];
  const run = (step: string): boolean => {
    const result = runStep(step, treeDirectory, logPath);
    steps.push(result);
    console.log(`  ${result.status === 0 ? "pass" : "FAIL"}  ${step} (${result.seconds}s)`);
    return result.status === 0;
  };

  if (!run("make setup")) return { folder: target.folder, linkProblems, steps, passed: false };
  if (!withDatabase) {
    const passed = run("make test") && run("make check");
    return { folder: target.folder, linkProblems, steps, passed };
  }

  if (databaseLock !== null) takeLock(databaseLock);
  try {
    const passed = run("make db-start") && run("make test") && run("make check");
    const stopped = run("make db-stop");
    return { folder: target.folder, linkProblems, steps, passed: passed && stopped };
  } finally {
    if (databaseLock !== null) rmdirSync(databaseLock);
  }
};

// ---------------------------------------------------------------------------
// Command line

type Options = { out: string; only: string[]; dryRun: boolean; databaseLock: string | null };

export const parseArguments = (argumentList: string[]): Options => {
  const options: Options = { out: "", only: [], dryRun: false, databaseLock: null };
  for (let index = 0; index < argumentList.length; index += 1) {
    const argument = argumentList[index];
    const value = (): string => {
      const next = argumentList[index + 1];
      if (next === undefined || next.startsWith("--")) throw new Error(`${argument} needs a value.`);
      index += 1;
      return next;
    };
    if (argument === "--out") options.out = resolve(value());
    else if (argument === "--only") options.only.push(value());
    else if (argument === "--dry-run") options.dryRun = true;
    else if (argument === "--database-lock") options.databaseLock = resolve(value());
    else throw new Error(`Unknown option ${argument}.`);
  }
  if (options.out === "") throw new Error("Set --out to the folder the trees go in.");
  return options;
};

const main = (): void => {
  const options = parseArguments(process.argv.slice(2));
  const targets = loadTargets();
  const unknown = options.only.filter((folder) => !targets.blueprints.some((target) => target.folder === folder));
  if (unknown.length > 0) throw new Error(`No target for ${unknown.join(", ")} in scripts/split/targets.json.`);
  const selected = targets.blueprints.filter((target) => options.only.length === 0 || options.only.includes(target.folder));

  if (!relative(sourceRoot, options.out).startsWith("..")) {
    throw new Error("Set --out to a folder outside this repository, so no tree can use this repository's files.");
  }
  mkdirSync(options.out, { recursive: true });

  if (!options.dryRun) {
    let failed = false;
    for (const target of selected) {
      const treeDirectory = join(options.out, target.folder);
      writeTree(target, treeDirectory, targets);
      const problems = checkTreeLinks(treeDirectory, targets);
      for (const problem of problems) console.log(`${target.folder}/${problem.file}  ${problem.target}  (${problem.reason})`);
      console.log(`${target.folder}: wrote ${treeDirectory}, ${problems.length} broken links.`);
      failed ||= problems.length > 0;
    }
    process.exitCode = failed ? 1 : 0;
    return;
  }

  const ancestor = leakingAncestor(options.out);
  if (ancestor !== null) {
    throw new Error(
      `${ancestor} has a node_modules folder or a package.json, so a tree under it could use packages it doesn't install. Choose another --out.`,
    );
  }
  const results: DryRunResult[] = [];
  for (const target of selected) {
    console.log(`${target.folder}`);
    const result = dryRunOne(target, options.out, targets, options.databaseLock);
    for (const problem of result.linkProblems) console.log(`  broken link ${problem.file}  ${problem.target}  (${problem.reason})`);
    results.push(result);
  }
  console.log("\nDry run results");
  for (const result of results) {
    const failedStep = result.steps.find((step) => step.status !== 0);
    const detail =
      result.linkProblems.length > 0
        ? `${result.linkProblems.length} broken links`
        : failedStep
          ? `${failedStep.step} failed, see ${join(options.out, `${result.folder}.log`)}`
          : result.steps.map((step) => step.step).join(", ");
    console.log(`  ${result.passed ? "pass" : "FAIL"}  ${result.folder}  ${detail}`);
  }
  process.exitCode = results.every((result) => result.passed) ? 0 : 1;
};

const invokedDirectly = process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (invokedDirectly) {
  try {
    main();
  } catch (error) {
    console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
