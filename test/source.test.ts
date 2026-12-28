// Structural checks on the shape of the code. They keep rules in the
// domain modules and the database, and keep the service role out of the
// request path.
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { APPOINTMENT_STATUSES } from "../src/domain/appointments";
import { PROPOSAL_STATUSES } from "../src/domain/proposals";
import { MEMBER_ROLES } from "../src/domain/roles";
import { APPROVAL_JOBS_CRON } from "../src/approvals/jobs";

const repositoryRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

const read = (relativePath: string): string =>
  readFileSync(join(repositoryRoot, relativePath), "utf8");

/** Comments may name rules. Only executable text is searched. */
const stripComments = (source: string): string =>
  source.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:])\/\/[^\n]*/g, "$1");

const listFiles = (directory: string): string[] =>
  readdirSync(join(repositoryRoot, directory), { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? listFiles(`${directory}/${entry.name}`)
      : [`${directory}/${entry.name}`],
  );

const router = stripComments(read("src/index.tsx"));
const WRITE_MODEL_FILES = listFiles("src/views").filter((file) => file.endsWith(".ts"));
const writeModels = WRITE_MODEL_FILES.map((file) => [file, stripComments(read(file))] as const);
const RULE_WORDS = [...MEMBER_ROLES, ...APPOINTMENT_STATUSES, ...PROPOSAL_STATUSES];

/** A whole quoted token, so prose that mentions a word is not a match. */
const quoted = (word: string) => new RegExp(`(["'\`])${word}\\1`);

describe("handlers do not inline business rules", () => {
  it.each(RULE_WORDS)("the router never names %s", (word) => {
    expect(quoted(word).test(router), `src/index.tsx hard-codes "${word}"`).toBe(false);
  });

  it.each(RULE_WORDS)("no write model names %s", (word) => {
    for (const [file, source] of writeModels) {
      expect(quoted(word).test(source), `${file} hard-codes "${word}"`).toBe(false);
    }
  });

  it("no write model judges a change before the database does", () => {
    for (const [file, source] of writeModels) {
      for (const twin of ["isTransitionAllowed", "nextStatuses", "checkPolicy", "isDecidable"]) {
        expect(source, `${file} calls ${twin}`).not.toContain(twin);
      }
    }
  });
});

describe("no firm id comes from a request", () => {
  it("the router never mentions firm_id", () => {
    expect(router).not.toContain("firm_id");
  });

  it("any firm id a write model sends comes from the signed-in profile", () => {
    for (const [, source] of writeModels) {
      for (const assignment of source.match(/p_firm_id:[^,\n]*/g) ?? []) {
        expect(assignment.replace(/\s+/g, " ").trim()).toBe("p_firm_id: profile.firm.id");
      }
    }
  });
});

describe("nothing renders what the CSP will drop", () => {
  it.each(listFiles("src/ui").filter((file) => file.endsWith(".tsx")))(
    "%s uses classes and no style attribute",
    (file) => {
      expect(read(file)).not.toContain("style=");
      expect(read(file)).not.toContain("<script");
    },
  );

  it("the policy forbids inline style and script", () => {
    expect(router).toContain("style-src 'self'");
    expect(router).toContain("default-src 'none'");
    expect(router).not.toContain("unsafe-");
  });
});

describe("the service role stays out of the request path", () => {
  it("only the job plane and the seed engine name the service-role binding", () => {
    const allowed = new Set(["src/worker.ts", "src/jobs/reset.ts", "src/jobs/demo-reset.ts", "src/seed/runner.ts"]);
    const offenders = listFiles("src").filter(
      (file) => !allowed.has(file) && read(file).includes("SERVICE_ROLE"),
    );
    expect(offenders).toEqual([]);
  });

  it("the app's bindings have no service field", () => {
    expect(read("src/env.ts").toLowerCase()).not.toContain("service");
  });

  it("the app router never imports the job plane", () => {
    expect(router).not.toContain("jobs/reset");
    expect(router).not.toContain("jobs/demo-reset");
    expect(router).not.toContain("./worker");
  });
});

/**
 * Returns the header of every function a migration creates: the text from
 * `create function` up to the opening `$$` of its body.
 */
const functionHeaders = (sql: string): string[] =>
  Array.from(
    sql.matchAll(/create\s+(?:or\s+replace\s+)?function\s+([\s\S]*?)\$\$/gi),
    (match) => match[0],
  );

const HARDENED_PATH = /set\s+search_path\s*=\s*public\s*,\s*pg_temp\s+as\s+\$\$$/i;

const unhardenedDefiners = (sql: string): string[] =>
  functionHeaders(sql)
    .filter((header) => /security\s+definer/i.test(header))
    .filter((header) => !HARDENED_PATH.test(header))
    .map((header) => header.split("(")[0] ?? header);

describe("SECURITY DEFINER functions pin their search path", () => {
  const migrations = listFiles("supabase/migrations").filter((file) => file.endsWith(".sql"));

  it("finds SECURITY DEFINER functions to check", () => {
    const definers = migrations
      .flatMap((file) => functionHeaders(read(file)))
      .filter((header) => /security\s+definer/i.test(header));
    expect(definers.length).toBeGreaterThanOrEqual(20);
  });

  it.each(migrations)("%s sets search_path = public, pg_temp on every one", (file) => {
    expect(unhardenedDefiners(read(file))).toEqual([]);
  });

  it("flags a SECURITY DEFINER function without pg_temp in its path", () => {
    const sample = [
      "create or replace function public.example() returns void",
      "language sql security definer set search_path = public as $$ select 1 $$;",
      "create function public.safe() returns void",
      "language sql security definer set search_path = public, pg_temp as $$ select 1 $$;",
      "create function public.invoker() returns void language sql as $$ select 1 $$;",
    ].join("\n");
    expect(unhardenedDefiners(sample)).toEqual(["create or replace function public.example"]);
  });
});

describe("deployment configuration", () => {
  const wranglerConfig = read("wrangler.toml");
  const activeLines = wranglerConfig
    .split("\n")
    .filter((line) => !line.trim().startsWith("#"));

  it("registers only the approvals cron, and no route, custom domain, or account id", () => {
    const active = activeLines.join("\n");
    expect(active.match(/^\s*crons\s*=.*$/gm)).toEqual([`crons = ["${APPROVAL_JOBS_CRON}"]`]);
    expect(active).not.toMatch(/^\s*routes?\s*=/m);
    expect(active).not.toMatch(/^\s*account_id\s*=/m);
    expect(active).not.toMatch(/custom_domain/);
  });

  it("has no workflow with a schedule trigger, and deploys the Worker only from the guarded deploy workflow", () => {
    for (const file of listFiles(".github/workflows")) {
      const workflow = read(file);
      expect(workflow, file).not.toMatch(/^\s*schedule\s*:/m);
      expect(workflow, file).not.toMatch(/wrangler deploy(?! --dry-run)/);
      if (file !== ".github/workflows/deploy.yml") expect(workflow, file).not.toContain("scripts/deploy/");
    }
  });

  it("runs the Pages workflow's jobs only in the public repository, for the site's own host", () => {
    const workflow = read(".github/workflows/pages.yml");
    const jobsSection = workflow.split(/^jobs:\n/m)[1] ?? "";
    const jobNames = Array.from(jobsSection.matchAll(/^ {2}([a-z-]+):\n/gm), (match) => match[1]);
    expect(jobNames).toEqual(["build", "deploy"]);
    const guard = "    if: github.repository == 'busse/blueprints-for-twilio'\n";
    for (const job of jobsSection.split(/^ {2}[a-z-]+:\n/m).slice(1)) expect(job.startsWith(guard)).toBe(true);
    expect(read("site/public/CNAME")).toBe("blueprints.chrisbusse.com\n");
    expect(read("site/src/site.ts")).toContain('"https://blueprints.chrisbusse.com"');
  });
});
