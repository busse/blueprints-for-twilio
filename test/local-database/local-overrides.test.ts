// The git-ignored local overrides file the seed and the demo reset apply
// again after they run.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { parseLocalOverrides, policyholderNamesFor } from "../../scripts/local-overrides";
import { buildScenario, demonstrationPersonaOf, FORMER_DEMONSTRATION_NAMES } from "../../src/seed/scenario";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (path: string): string => readFileSync(join(root, path), "utf8");

describe("local overrides", () => {
  it("are ignored by git, and the checked-in example is not", () => {
    const ignored = read(".gitignore").split("\n");
    expect(ignored).toContain(".local-overrides.json");
    expect(ignored).not.toContain(".local-overrides.example.json");
  });

  it("have an example that parses and names a seeded policyholder in a seeded firm", () => {
    const example = parseLocalOverrides(read(".local-overrides.example.json"));
    expect(example.policyholderPhones.length).toBeGreaterThan(0);
    const plan = buildScenario();
    for (const entry of example.policyholderPhones) {
      const firm = plan.firms.find((candidate) => candidate.slug === entry.firm);
      expect(firm, entry.firm).toBeDefined();
      expect(firm!.policyholders.map((holder) => holder.fullName)).toContain(entry.policyholder);
      expect(entry.phone).toMatch(/^\+1[2-9][0-9]{2}55501[0-9]{2}$/);
    }
  });

  it("match a demonstration persona by its former name and its plain name, for one release", () => {
    expect(policyholderNamesFor("Demo caller Avery Lindqvist")).toEqual(["Demo caller Avery Lindqvist", "Avery Lindqvist"]);
    expect(policyholderNamesFor("Avery Lindqvist")).toEqual(["Avery Lindqvist", "Demo caller Avery Lindqvist"]);
    expect(policyholderNamesFor("Jory Ambleside")).toEqual(["Jory Ambleside"]);
  });

  it("rename every former persona name to the plan's name, in the migration as in the seed", () => {
    const plan = buildScenario();
    const migration = read("supabase/migrations/20261218090001_plain_demonstration_persona_names.sql");
    expect(Object.values(FORMER_DEMONSTRATION_NAMES).sort()).toEqual(plan.firms.map((firm) => demonstrationPersonaOf(firm).policyholder.fullName).sort());
    for (const firm of plan.firms) {
      const name = demonstrationPersonaOf(firm).policyholder.fullName;
      const former = Object.entries(FORMER_DEMONSTRATION_NAMES).find(([, plain]) => plain === name)![0];
      expect(migration).toContain(`('${firm.slug}', '${former}', '${name}')`);
    }
  });

  it("accept an empty file body and an empty list", () => {
    expect(parseLocalOverrides("{}")).toEqual({ policyholderPhones: [] });
    expect(parseLocalOverrides('{"policyholderPhones": []}')).toEqual({ policyholderPhones: [] });
  });

  it("refuse a malformed phone number without repeating it", () => {
    const text = JSON.stringify({
      policyholderPhones: [{ firm: "harbor-ridge", policyholder: "Jory Ambleside", phone: "202-555-0147x" }],
    });
    expect(() => parseLocalOverrides(text)).toThrow(/entry 1 needs a phone number in E\.164 form/);
    try {
      parseLocalOverrides(text);
    } catch (error) {
      expect(String(error)).not.toContain("202-555-0147x");
    }
  });

  it("refuse unknown keys, missing fields, and text that isn't JSON", () => {
    expect(() => parseLocalOverrides('{"phones": []}')).toThrow(/unknown keys: phones/);
    expect(() => parseLocalOverrides('{"policyholderPhones": [{"firm": "harbor-ridge"}]}')).toThrow(/policyholder name/);
    expect(() => parseLocalOverrides("not json")).toThrow(/not valid JSON/);
  });
});
