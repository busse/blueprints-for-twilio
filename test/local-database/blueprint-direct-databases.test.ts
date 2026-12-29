// make db-start-direct in the four blueprints that use a database server.
// Each has its own copy of the script, so it works when it's copied out
// alone. These checks keep the copies the same, apart from each blueprint's
// ports and addresses. They start no program and download nothing.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "blueprints");
const read = (blueprint: string, path: string): string => readFileSync(join(root, blueprint, path), "utf8");
const SCRIPT = "scripts/direct-database.ts";
const PORTS_LINE = /^const PORTS = \{ api: (\d+), database: (\d+), rest: (\d+), auth: (\d+) \} as const;$/m;
const SITE_URL_LINE = /^ +GOTRUE_SITE_URL: "(.+)",$/m;

/** The script without the three lines that differ on purpose. */
const sharedText = (blueprint: string): string =>
  read(blueprint, SCRIPT).replace(PORTS_LINE, "PORTS").replace(SITE_URL_LINE, "SITE_URL").replace(/^import \{ .*DIRECT_FOLDER.*$/m, "IMPORT");

const portsOf = (blueprint: string): number[] => (PORTS_LINE.exec(read(blueprint, SCRIPT)) ?? []).slice(1).map(Number);

const blueprints = ["human-approval-over-a2h", "multi-tenant-agent-connect", "outbound-reminders", "supervision-loop"];

afterEach(() => {
  vi.unstubAllEnvs();
});

describe.each(blueprints)("the database without Docker in %s", (blueprint) => {
  it("is the same script as in human approval, apart from its ports, its address, and one import", () => {
    expect(sharedText(blueprint)).toBe(sharedText("human-approval-over-a2h"));
  });

  it("uses the ports and the site address in its Supabase config", () => {
    const config = read(blueprint, "supabase/config.toml");
    const [api = 0, database = 0, rest = 0, auth = 0] = portsOf(blueprint);
    expect(config).toMatch(new RegExp(`\\[api\\][^[]*?\\nport = ${api}\\n`));
    expect(config).toMatch(new RegExp(`\\[db\\][^[]*?\\nport = ${database}\\n`));
    expect(config).toContain(`\nsite_url = "${SITE_URL_LINE.exec(read(blueprint, SCRIPT))?.[1]}"\n`);
    // The other two stay in the blueprint's own ten ports, and the config names neither.
    for (const port of [rest, auth]) {
      expect(Math.floor(port / 10)).toBe(Math.floor(api / 10));
      expect(config).not.toContain(`port = ${port}\n`);
    }
  });

  it("gives the programs none of the shell's own settings", async () => {
    for (const name of ["GOTRUE_DB_DATABASE_URL", "DATABASE_URL", "PGRST_DB_URI", "PGHOST", "PGPORT", "PGDATA", "PGOPTIONS"]) vi.stubEnv(name, "another-database");
    const script = (await import(join(root, blueprint, SCRIPT))) as { programEnvironment: (settings?: Record<string, string>) => Record<string, string | undefined> };
    const { PATH, HOME, TMPDIR } = process.env;
    expect(script.programEnvironment({ GOTRUE_LOG_LEVEL: "warn" })).toEqual({ PATH, HOME, TMPDIR, LC_ALL: "C", GOTRUE_LOG_LEVEL: "warn" });
    // Every program starts with that environment. tar and ps only read what the script names.
    const text = read(blueprint, SCRIPT);
    expect(text.match(/process\.env\b/g)).toHaveLength(1);
    const starts = text.split("\n").filter((line) => /\b(spawn|execFileSync)\((?!"(tar|ps)")/.test(line));
    expect(starts).toHaveLength(3);
    for (const line of starts) expect(line).toContain("env: programEnvironment(");
  });

  it("starts the programs away from the blueprint's own folder, because Supabase Auth reads a .env file from where it starts", () => {
    const starts = read(blueprint, SCRIPT).split("\n").filter((line) => /\b(spawn|execFileSync)\(command\b/.test(line));
    expect(starts).toHaveLength(2);
    for (const line of starts) expect(line).toContain("cwd: DIRECT_FOLDER,");
  });

  it("has its make target, and keeps its files out of git", () => {
    expect(read(blueprint, "Makefile")).toMatch(/^db-start-direct: ## /m);
    expect(read(blueprint, ".gitignore")).toMatch(/^\.direct-database\/$/m);
  });
});

it("gives each blueprint its own ports", () => {
  const ports = blueprints.flatMap(portsOf);
  expect(ports).toHaveLength(16);
  expect(new Set(ports).size).toBe(16);
});
