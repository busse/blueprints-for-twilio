// Structural checks on blueprints/template/. They keep the template
// complete and self-contained, so a copy of the directory works on its own.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const templateRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "blueprints", "template");

const readTemplateFile = (relativePath: string): string =>
  readFileSync(join(templateRoot, relativePath), "utf8");

const listTemplateFiles = (directory: string): string[] =>
  readdirSync(join(templateRoot, directory), { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === "node_modules") return [];
    const path = `${directory}/${entry.name}`;
    return entry.isDirectory() ? listTemplateFiles(path) : [path];
  });

export const REQUIRED_TEMPLATE_FILES = [
  "README.md",
  "WRITEUP.md",
  "Makefile",
  "package.json",
  "package-lock.json",
  "tsconfig.json",
  ".env.example",
  ".gitignore",
  ".github/workflows/ci.yml",
  "test/claim.test.ts",
  "SECURITY.md",
  "COMPLIANCE.md",
  "CONTRIBUTING.md",
  "AGENTS.md",
  "docs/architecture.md",
  "docs/workshop-guide.md",
  "scripts/setup-twilio.ts",
  "scripts/destroy-twilio.ts",
  "scripts/status.ts",
];

/** In the order they appear in the README. */
export const REQUIRED_README_HEADINGS = [
  "Architecture",
  "Security and production readiness",
  "Key highlights",
  "Scenario",
  "Claim",
  "Blueprint type",
  "What it runs on",
  "Prerequisites",
  "Quick start",
  "Set up",
  "Try it",
  "Demo scenarios",
  "What the test proves",
  "Project structure",
  "References",
  "Affiliation",
  "License",
];

export const REQUIRED_MAKEFILE_TARGETS = [
  "help",
  "setup",
  "setup-environment",
  "setup-twilio",
  "status",
  "run-local",
  "deploy",
  "test",
  "check",
  "destroy",
  "destroy-twilio",
];

/** Variables whose values the scripts must never log directly. */
export const SECRET_IDENTIFIERS = [
  "TWILIO_AUTH_TOKEN",
  "TWILIO_API_SECRET",
  "TWILIO_API_KEY",
  "authToken",
  "apiSecret",
  "apiKey",
  "secret",
  "password",
];

/** The text of each logging call in a source file, from the call to its closing parenthesis. */
export const loggingCalls = (source: string): string[] =>
  Array.from(source.matchAll(/\b(?:console\.\w+|logger\.\w+|write)\(/g), (match) => {
    let depth = 0;
    const start = match.index ?? 0;
    for (let index = start + match[0].length - 1; index < source.length; index += 1) {
      if (source[index] === "(") depth += 1;
      if (source[index] === ")") depth -= 1;
      if (depth === 0) return source.slice(start, index + 1);
    }
    return source.slice(start);
  });

/** Logging calls that interpolate or pass a secret variable. */
export const secretLoggingCalls = (source: string): string[] =>
  loggingCalls(source).filter((call) =>
    SECRET_IDENTIFIERS.some((identifier) =>
      new RegExp(`(\\$\\{[^}]*\\b${identifier}\\b|[(,+]\\s*[\\w.]*\\b${identifier}\\b\\s*[),+])`).test(call),
    ),
  );

/** Assignments in .env.example, as [name, value]. */
export const environmentAssignments = (text: string): Array<[string, string]> =>
  Array.from(text.matchAll(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/gm), (match) => [match[1] ?? "", match[2] ?? ""]);

export const REQUIRED_WRITEUP_HEADINGS = [
  "What we built",
  "How the pieces connect",
  "Design decisions",
  "Deploy it",
  "What to try",
];

export const NON_AFFILIATION_NOTICE =
  "This project is independent and is not affiliated with or endorsed by Twilio.";

const secondLevelHeadings = (markdown: string): string[] =>
  Array.from(markdown.matchAll(/^## (.+?)\s*$/gm), (match) => match[1] ?? "");

/** Relative import specifiers in a TypeScript source file. */
export const relativeImports = (source: string): string[] =>
  Array.from(source.matchAll(/from\s+["'](\.{1,2}\/[^"']*)["']/g), (match) => match[1] ?? "");

describe("the blueprint template has every required file", () => {
  it.each(REQUIRED_TEMPLATE_FILES)("%s exists", (file) => {
    expect(existsSync(join(templateRoot, file))).toBe(true);
  });

  it("has at least one source file in src/", () => {
    expect(listTemplateFiles("src").filter((file) => file.endsWith(".ts")).length).toBeGreaterThan(0);
  });
});

describe("the template README", () => {
  const readme = readTemplateFile("README.md");
  const headings = secondLevelHeadings(readme);

  it.each(REQUIRED_README_HEADINGS)("has a %j section", (heading) => {
    expect(headings).toContain(heading);
  });

  it("puts the required sections in order", () => {
    const positions = REQUIRED_README_HEADINGS.map((heading) => headings.indexOf(heading));
    expect(positions).toEqual([...positions].sort((first, second) => first - second));
  });

  it("has a Mermaid diagram in Architecture that links docs/architecture.md", () => {
    const architecture = readme.split(/^## Architecture\s*$/m)[1]?.split(/^## /m)[0] ?? "";
    expect(architecture).toContain("```mermaid");
    expect(architecture).toContain("(docs/architecture.md)");
  });

  it("gives the quick start as one block of make commands", () => {
    const quickStart = readme.split(/^## Quick start\s*$/m)[1]?.split(/^## /m)[0] ?? "";
    const block = quickStart.match(/```sh\n([\s\S]*?)```/)?.[1] ?? "";
    for (const target of ["setup-environment", "setup-twilio", "run-local", "test", "destroy"]) {
      // A target may take make variables, such as make setup-twilio DOMAIN=<host>.
      expect(block, target).toMatch(new RegExp(`^make ${target}(\\s+[A-Z_]+=\\S+)*\\s+# \\S`, "m"));
    }
  });

  it("names the MIT license and ships its LICENSE file", () => {
    expect(readme).toMatch(/released under the MIT license/i);
    expect(readTemplateFile("LICENSE")).toMatch(/^MIT License\n\nCopyright \(c\) 2026 /);
  });

  it("carries the non-affiliation notice", () => {
    expect(readme).toContain(NON_AFFILIATION_NOTICE);
    expect(readTemplateFile("AGENTS.md")).toContain(NON_AFFILIATION_NOTICE);
    expect(readTemplateFile("CONTRIBUTING.md")).toContain(NON_AFFILIATION_NOTICE);
  });

  it("says the company name is a placeholder", () => {
    expect(readme).toMatch(/is a placeholder fictional company/);
  });
});

describe("the template write-up outline", () => {
  const writeup = readTemplateFile("WRITEUP.md");

  it.each(REQUIRED_WRITEUP_HEADINGS)("has a %j section", (heading) => {
    expect(secondLevelHeadings(writeup)).toContain(heading);
  });

  it("has at least one decision heading under Design decisions", () => {
    const designSection = writeup.split(/^## Design decisions\s*$/m)[1]?.split(/^## /m)[0] ?? "";
    expect(designSection).toMatch(/^### \S/m);
  });

  it("carries the non-affiliation notice", () => {
    expect(writeup).toContain(NON_AFFILIATION_NOTICE);
  });
});

describe("the template workflow", () => {
  const workflow = readTemplateFile(".github/workflows/ci.yml");

  it("has no schedule trigger", () => {
    expect(workflow).not.toMatch(/^\s*schedule\s*:/m);
  });

  it("has no deploy step and reads no secrets", () => {
    expect(workflow).not.toMatch(/deploy/i);
    expect(workflow).not.toMatch(/secrets\./);
  });

  it("triggers on push and pull_request only", () => {
    const triggerBlock = workflow.split(/^on:\s*$/m)[1]?.split(/^\S/m)[0] ?? "";
    const triggers = Array.from(triggerBlock.matchAll(/^ {2}(\w+)\s*:/gm), (match) => match[1]);
    expect(triggers).toEqual(["push", "pull_request"]);
  });

  it("grants read-only contents permission and nothing else", () => {
    expect(workflow).toMatch(/^permissions:\n {2}contents: read\n(?! )/m);
  });

  it("runs the type check and the claim test through make", () => {
    expect(workflow).toContain("make setup");
    expect(workflow).toContain("make check");
  });
});

describe("the template Makefile", () => {
  const makefile = readTemplateFile("Makefile");
  const definedTargets = Array.from(makefile.matchAll(/^([a-zA-Z0-9_-]+):(?!=)/gm), (match) => match[1] ?? "");

  it.each(REQUIRED_MAKEFILE_TARGETS)("defines %s", (target) => {
    expect(definedTargets).toContain(target);
  });

  it("gives every target a one-line description for make help", () => {
    for (const target of definedTargets) {
      expect(makefile, target).toMatch(new RegExp(`^${target}:[^\\n]*## \\S`, "m"));
    }
  });

  it("declares every target phony and makes help the default", () => {
    const phony = makefile.match(/^\.PHONY:(.*)$/m)?.[1]?.trim().split(/\s+/) ?? [];
    expect([...phony].sort()).toEqual([...definedTargets].sort());
    expect(makefile).toMatch(/^\.DEFAULT_GOAL := help$/m);
  });

  it("refuses to run account targets in CI", () => {
    for (const target of ["setup-twilio", "run-local", "deploy", "destroy-twilio"]) {
      const recipe = makefile.split(new RegExp(`^${target}:.*$`, "m"))[1]?.split(/^\S/m)[0] ?? "";
      expect(recipe, target).toContain("$(REFUSE_IN_CI)");
    }
  });
});

describe("the template .env.example", () => {
  const assignments = environmentAssignments(readTemplateFile(".env.example"));

  it("has empty values, except the telemetry switch", () => {
    const filled = assignments.filter(([name, value]) => value !== "" && name !== "TAC_ANALYTICS_DISABLED");
    expect(filled).toEqual([]);
  });

  it("turns the SDK telemetry off", () => {
    expect(assignments).toContainEqual(["TAC_ANALYTICS_DISABLED", "true"]);
  });

  it("lists the section 1 values before the [auto] ones", () => {
    const names = assignments.map(([name]) => name);
    expect(names.indexOf("TWILIO_AUTH_TOKEN")).toBeLessThan(names.indexOf("TWILIO_API_KEY"));
    expect(readTemplateFile(".env.example")).toMatch(/\[auto\]/);
  });
});

describe("the template scripts never log a secret", () => {
  const scriptFiles = listTemplateFiles("scripts").filter((file) => file.endsWith(".ts"));

  it.each(scriptFiles)("%s logs no secret variable", (file) => {
    expect(secretLoggingCalls(readTemplateFile(file))).toEqual([]);
  });

  it("flags a log line that prints a secret", () => {
    expect(secretLoggingCalls("logger.info(`key ${environment.TWILIO_API_SECRET}`);")).toHaveLength(1);
    expect(secretLoggingCalls("console.log(authToken);")).toHaveLength(1);
    expect(secretLoggingCalls('logger.info("Saved the API key.");')).toEqual([]);
  });
});

describe("the template workshop guide", () => {
  const guide = readTemplateFile("docs/workshop-guide.md");
  const minutes = Array.from(guide.matchAll(/^## .*\((\d+) minutes?\)\s*$/gm), (match) => Number(match[1]));

  it("gives each step a time estimate that adds up to under 60 minutes", () => {
    expect(minutes.length).toBeGreaterThanOrEqual(5);
    expect(minutes.reduce((total, value) => total + value, 0)).toBeLessThan(60);
  });

  it("has a troubleshooting section", () => {
    expect(secondLevelHeadings(guide)).toContain("Troubleshooting");
  });
});

describe("the template is self-contained", () => {

  it("type checks in strict mode", () => {
    const config = JSON.parse(readTemplateFile("tsconfig.json")) as {
      compilerOptions?: { strict?: boolean };
    };
    expect(config.compilerOptions?.strict).toBe(true);
  });

  it("depends on no local path outside the template", () => {
    const manifest = JSON.parse(readTemplateFile("package.json")) as Record<string, unknown>;
    const dependencyVersions = ["dependencies", "devDependencies"].flatMap((field) =>
      Object.values((manifest[field] ?? {}) as Record<string, string>),
    );
    for (const version of dependencyVersions) {
      expect(version).not.toMatch(/^(file:|link:|\.)/);
    }
  });

  it.each(
    [...listTemplateFiles("src"), ...listTemplateFiles("test"), ...listTemplateFiles("scripts")].filter((file) =>
      file.endsWith(".ts"),
    ),
  )(
    "%s imports nothing from outside the template",
    (file) => {
      const fileDirectory = dirname(join(templateRoot, file));
      for (const specifier of relativeImports(readTemplateFile(file))) {
        const target = relative(templateRoot, resolve(fileDirectory, specifier));
        expect(target.startsWith(".."), `${file} imports ${specifier}`).toBe(false);
      }
    },
  );

  it("flags an import that leaves the template", () => {
    expect(relativeImports('import { a } from "../../src/db";')).toEqual(["../../src/db"]);
  });
});

// The same structural checks on each blueprint cut from the template, plus
// the ones a finished blueprint must pass: no "Fill in" marker is left, and
// the company is no longer the template's placeholder.
const BLUEPRINTS = ["agent-connect-on-workers"];

describe.each(BLUEPRINTS)("the %s blueprint", (blueprint) => {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..", "blueprints", blueprint);
  const read = (relativePath: string): string => readFileSync(join(root, relativePath), "utf8");
  const list = (directory: string): string[] =>
    readdirSync(join(root, directory), { withFileTypes: true }).flatMap((entry) => {
      if (entry.name === "node_modules" || entry.name === ".wrangler") return [];
      const path = `${directory}/${entry.name}`;
      return entry.isDirectory() ? list(path) : [path];
    });

  it.each(REQUIRED_TEMPLATE_FILES)("has %s", (file) => {
    expect(existsSync(join(root, file))).toBe(true);
  });

  it("keeps the README sections in the template's order", () => {
    const headings = secondLevelHeadings(read("README.md"));
    const positions = REQUIRED_README_HEADINGS.map((heading) => headings.indexOf(heading));
    expect(positions).not.toContain(-1);
    expect(positions).toEqual([...positions].sort((first, second) => first - second));
  });

  it("has every write-up section and at least one decision", () => {
    const writeup = read("WRITEUP.md");
    for (const heading of REQUIRED_WRITEUP_HEADINGS) expect(secondLevelHeadings(writeup)).toContain(heading);
    expect(writeup.split(/^## Design decisions\s*$/m)[1]?.split(/^## /m)[0] ?? "").toMatch(/^### \S/m);
  });

  it("carries the non-affiliation notice, the MIT license, and its own LICENSE file", () => {
    expect(read("README.md")).toContain(NON_AFFILIATION_NOTICE);
    expect(read("WRITEUP.md")).toContain(NON_AFFILIATION_NOTICE);
    expect(read("AGENTS.md")).toContain(NON_AFFILIATION_NOTICE);
    expect(read("CONTRIBUTING.md")).toContain(NON_AFFILIATION_NOTICE);
    expect(read("README.md")).toMatch(/released under the MIT license/i);
    expect(read("LICENSE")).toBe(readFileSync(join(root, "..", "..", "LICENSE"), "utf8"));
  });

  it("has no Fill in marker and no placeholder company", () => {
    const files = [".", "docs", "src", "test", "scripts", ".github"].flatMap((directory) =>
      directory === "." ? readdirSync(root).filter((name) => /\.(md|ts|json|toml|example)$|^Makefile$|^\.env\.example$/.test(name)) : list(directory),
    );
    for (const file of files) {
      expect(read(file), file).not.toContain("Fill in");
      expect(read(file), file).not.toMatch(/Example Lantern Works|example-lantern/);
    }
  });

  it("defines every required Makefile target, each with a description, all phony", () => {
    const makefile = read("Makefile");
    const defined = Array.from(makefile.matchAll(/^([a-zA-Z0-9_-]+):(?!=)/gm), (match) => match[1] ?? "");
    for (const target of REQUIRED_MAKEFILE_TARGETS) expect(defined).toContain(target);
    for (const target of defined) expect(makefile, target).toMatch(new RegExp(`^${target}:[^\\n]*## \\S`, "m"));
    const phony = makefile.match(/^\.PHONY:(.*)$/m)?.[1]?.trim().split(/\s+/) ?? [];
    expect([...phony].sort()).toEqual([...defined].sort());
    for (const target of ["setup-twilio", "update-webhooks", "tunnel", "run-local", "deploy", "destroy-twilio"]) {
      const recipe = makefile.split(new RegExp(`^${target}:.*$`, "m"))[1]?.split(/^\S/m)[0] ?? "";
      expect(recipe, target).toContain("$(REFUSE_IN_CI)");
    }
  });

  it("has a workflow on push and pull_request only, read-only, with no schedule, deploy step, or secrets", () => {
    const workflow = read(".github/workflows/ci.yml");
    expect(workflow).not.toMatch(/^\s*schedule\s*:/m);
    expect(workflow).not.toMatch(/deploy/i);
    expect(workflow).not.toMatch(/secrets\./);
    expect(workflow).toMatch(/^permissions:\n {2}contents: read\n(?! )/m);
    expect(workflow).toContain("make check");
  });

  it("keeps .env.example empty except the telemetry switch", () => {
    const assignments = environmentAssignments(read(".env.example"));
    expect(assignments.filter(([name, value]) => value !== "" && name !== "TAC_ANALYTICS_DISABLED")).toEqual([]);
    expect(assignments).toContainEqual(["TAC_ANALYTICS_DISABLED", "true"]);
  });

  it("has a wrangler.toml with no routes, domains, or account id", () => {
    expect(read("wrangler.toml")).not.toMatch(/^\s*(routes?|account_id|workers_dev|zone_\w+|custom_domain)\s*=/m);
  });

  it("gives the workshop guide timed steps under 60 minutes and a troubleshooting section", () => {
    const guide = read("docs/workshop-guide.md");
    const minutes = Array.from(guide.matchAll(/^## .*\((\d+) minutes?\)\s*$/gm), (match) => Number(match[1]));
    expect(minutes.length).toBeGreaterThanOrEqual(5);
    expect(minutes.reduce((total, value) => total + value, 0)).toBeLessThan(60);
    expect(secondLevelHeadings(guide)).toContain("Troubleshooting");
  });

  it.each(["src", "test", "scripts"])("imports nothing from outside the blueprint in %s, and logs no secret from scripts", (directory) => {
    for (const file of list(directory).filter((path) => path.endsWith(".ts"))) {
      for (const specifier of relativeImports(read(file))) {
        expect(relative(root, resolve(dirname(join(root, file)), specifier)).startsWith(".."), `${file} imports ${specifier}`).toBe(false);
      }
      if (directory === "scripts") expect(secretLoggingCalls(read(file)), file).toEqual([]);
    }
  });
});
