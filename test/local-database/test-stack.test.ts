// The working database a person tests with and the test stack the
// automated suites use stay apart. These checks read the files that keep
// them apart. The suites' own marker check (scripts/test-database.ts) is
// exercised by every stack suite run.
import { readFileSync, readdirSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { TEST_DATABASE_PURPOSE, TEST_DATABASE_SCHEMA } from "../../scripts/test-database";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (path: string): string => readFileSync(join(root, path), "utf8");
const scripts = (JSON.parse(read("package.json")) as { scripts: Record<string, string> }).scripts;

/** Config lines without comments or blank lines. */
const settingsOf = (text: string): string[] =>
  text.split("\n").filter((line) => line.trim() !== "" && !line.trimStart().startsWith("#"));

describe("the test stack", () => {
  const working = settingsOf(read("supabase/config.toml"));
  const test = settingsOf(read("supabase/test-stack/supabase/config.toml"));

  it("matches the working stack's config except for its id, ports, API schemas, and seed file", () => {
    expect(test.length).toBe(working.length);
    const differences = working
      .map((line, index) => [line, test[index]!] as const)
      .filter(([left, right]) => left !== right)
      .map(([, right]) => right.split("=")[0]!.trim());
    expect([...new Set(differences)].sort()).toEqual(["port", "project_id", "schemas", "shadow_port", "sql_paths"]);
  });

  it("uses its own project id and ports outside the working stack's block", () => {
    expect(test).toContain('project_id = "visitline-test"');
    const ports = test.filter((line) => /^(shadow_)?port = /.test(line)).map((line) => Number(line.split("=")[1]));
    for (const port of ports) expect(port >= 54510 && port <= 54519, String(port)).toBe(true);
  });

  it("builds the same schema, since its migrations folder is the working stack's", () => {
    expect(realpathSync(join(root, "supabase/test-stack/supabase/migrations"))).toBe(
      realpathSync(join(root, "supabase/migrations")),
    );
    expect(readdirSync(join(root, "supabase/test-stack/supabase/migrations")).length).toBeGreaterThan(0);
  });

  it("exposes the marker schema and writes the marker row the suites check", () => {
    expect(test).toContain(`schemas = ["public", "graphql_public", "${TEST_DATABASE_SCHEMA}"]`);
    const marker = read("supabase/test-stack/supabase/test-database-marker.sql");
    expect(marker).toContain(`insert into ${TEST_DATABASE_SCHEMA}.marker (purpose) values ('${TEST_DATABASE_PURPOSE}');`);
    expect(read("supabase/seed.sql")).not.toContain(TEST_DATABASE_SCHEMA);
  });
});

describe("the scripts", () => {
  it("reset only the test stack, and only in the stack suite runner", () => {
    const runner = read("scripts/run-stack-tests.sh");
    const resets = runner.split("\n").filter((line) => /^\s*supabase db reset/.test(line));
    expect(resets).toEqual(['supabase db reset --workdir "$test_stack"']);
    expect(runner).toContain('test_stack="$repository_root/supabase/test-stack"');
    expect(runner).toContain("export SUPABASE_STACK=test");
    for (const [name, command] of Object.entries(scripts)) {
      expect(command, name).not.toMatch(/db reset/);
    }
  });

  it("have no rebuild script to run by habit, and migrate in place", () => {
    expect(scripts["db:rebuild"]).toBeUndefined();
    expect(scripts["db:reset"]).toBeUndefined();
    expect(scripts["db:migrate"]).toBe("scripts/migrate.sh");
    const commands = read("scripts/migrate.sh").split("\n").filter((line) => line.trim() !== "" && !line.startsWith("#"));
    expect(commands.at(-1)).toBe("exec supabase migration up --local --include-all");
    expect(commands.join("\n")).not.toMatch(/reset|wipe/);
  });

  it("seed the test stack only through the marker check", () => {
    expect(read("scripts/run-stack-tests.sh")).toContain("seed.ts\" --test-database");
    const seed = read("scripts/seed.ts");
    expect(seed).toContain("if (testDatabase) await waitForTestDatabase(supabaseUrl, serviceRoleKey);");
    expect(read("test/stack/harness.ts")).toContain("await requireTestDatabase(supabaseUrl, serviceRoleKey);");
  });

  it("ask before the demo reset unless told not to", () => {
    expect(scripts["demo:reset"]).toBe("scripts/stack-env.sh npx tsx scripts/seed.ts --reset");
    expect(read("Makefile")).toContain("npm run demo:reset -- $(if $(filter 1 yes true,$(YES)),--yes,)");
    expect(read("scripts/seed.ts")).toContain('Type "reset" to continue: ');
  });
});
