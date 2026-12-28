// The seed records its historical decisions through the service-role
// function proposal_decide_recorded and never touches the firm's session
// sign-off switch, so a seed or reset that fails partway can't leave a
// firm on session-only sign-off. test/stack/approvals.test.ts checks the
// database half.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (path: string): string => readFileSync(join(root, path), "utf8");

describe("the seed and the session sign-off switch", () => {
  it("never writes approval_settings", () => {
    for (const file of ["src/seed/runner.ts", "src/jobs/reset.ts", "scripts/seed.ts"]) {
      expect(read(file), file).not.toContain("approval_settings");
    }
  });

  it("records historical decisions through the service-role function, not the session path", () => {
    const runner = read("src/seed/runner.ts");
    expect(runner).toContain('service.rpc("proposal_decide_recorded"');
    expect(runner).not.toContain('"proposal_decide"');
  });

  it("grants proposal_decide_recorded to the service role only", () => {
    const migration = read("supabase/migrations/20261211200002_approval_signoff_fixes.sql");
    expect(migration).toMatch(/revoke execute on function public\.proposal_decide_recorded\([^)]*\) from public, anon, authenticated;/);
    expect(migration).toMatch(/grant execute on function public\.proposal_decide_recorded\([^)]*\) to service_role;/);
  });
});
