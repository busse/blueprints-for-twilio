// Each blueprint has its own version. These tests keep the places that name
// it the same: package.json, package-lock.json, the README, the changelog,
// and the table in the root README.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(import.meta.dirname, "..");
const read = (path: string): string => readFileSync(join(root, path), "utf8");
const blueprints = ["agent-connect-on-workers", "human-approval-over-a2h", "multi-tenant-agent-connect", "outbound-reminders", "per-conversation-receipts", "supervision-loop"];

describe.each(blueprints)("the version of %s", (blueprint) => {
  const { version } = JSON.parse(read(`blueprints/${blueprint}/package.json`)) as { version: string };

  it("is the same everywhere", () => {
    const lock = JSON.parse(read(`blueprints/${blueprint}/package-lock.json`)) as { version: string; packages: Record<string, { version?: string }> };
    expect(version).toMatch(/^\d+\.\d+\.\d+$/);
    expect([lock.version, lock.packages[""]?.version]).toEqual([version, version]);
    expect(read(`blueprints/${blueprint}/README.md`)).toContain(`This is version ${version}. [CHANGELOG.md](CHANGELOG.md)`);
    expect(read("README.md")).toContain(`| [${blueprint}](blueprints/${blueprint}/CHANGELOG.md) | ${version} |`);
  });

  it("is the newest one in its changelog, which goes back to the first", () => {
    const versions = [...read(`blueprints/${blueprint}/CHANGELOG.md`).matchAll(/^## (\d+\.\d+\.\d+), \w+ \d+, \d{4}$/gm)].map(([, found]) => found);
    expect(versions[0]).toBe(version);
    expect(versions.at(-1)).toBe("0.1.0");
  });
});
