// Local overrides: settings that exist only in one person's local database,
// such as the phone number a tester calls from, set on one seeded
// policyholder. They live in .local-overrides.json, which git ignores, and
// never in the repo or the seed plan. npm run seed and the demo reset
// apply them again after they run, so a seed or a reset never loses them.
//
// .local-overrides.example.json shows the format. Values are never
// printed. Log lines name the firm and the policyholder only.

import { existsSync, readFileSync } from "node:fs";

import type { SupabaseClient } from "@supabase/supabase-js";

import { FORMER_DEMONSTRATION_NAMES } from "../src/seed/scenario";

export const LOCAL_OVERRIDES_FILE = ".local-overrides.json";

/** One seeded policyholder whose phone number is replaced locally. */
export type PolicyholderPhoneOverride = {
  /** The firm's slug, as in harbor-ridge. */
  firm: string;
  /** The policyholder's full name, as the seed plan and the console show it. */
  policyholder: string;
  /** The phone number in E.164 form. */
  phone: string;
};

export type LocalOverrides = { policyholderPhones: PolicyholderPhoneOverride[] };

const E164 = /^\+[1-9][0-9]{7,14}$/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Parses and checks the overrides file's text. Error messages name the
 * entry and the field, never the value.
 */
export const parseLocalOverrides = (text: string): LocalOverrides => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`${LOCAL_OVERRIDES_FILE} is not valid JSON`);
  }
  if (!isRecord(parsed)) throw new Error(`${LOCAL_OVERRIDES_FILE} must hold a JSON object`);
  const unknownKeys = Object.keys(parsed).filter((key) => key !== "policyholderPhones" && !key.startsWith("_"));
  if (unknownKeys.length > 0) {
    throw new Error(`${LOCAL_OVERRIDES_FILE} has unknown keys: ${unknownKeys.join(", ")}`);
  }
  const entries = parsed["policyholderPhones"] ?? [];
  if (!Array.isArray(entries)) throw new Error(`${LOCAL_OVERRIDES_FILE}: policyholderPhones must be a list`);
  const policyholderPhones = entries.map((entry: unknown, index): PolicyholderPhoneOverride => {
    const where = `${LOCAL_OVERRIDES_FILE}: policyholderPhones entry ${index + 1}`;
    if (!isRecord(entry)) throw new Error(`${where} must be an object`);
    const { firm, policyholder, phone } = entry;
    if (typeof firm !== "string" || firm === "") throw new Error(`${where} needs a firm slug`);
    if (typeof policyholder !== "string" || policyholder === "") throw new Error(`${where} needs a policyholder name`);
    if (typeof phone !== "string" || !E164.test(phone)) {
      throw new Error(`${where} needs a phone number in E.164 form, such as +12025550147`);
    }
    return { firm, policyholder, phone };
  });
  return { policyholderPhones };
};

/**
 * The names an entry matches. A demonstration persona's former name ("Demo
 * caller" and a name) and its plain name match each other for one release,
 * so a file written before the rename keeps working, before and after the
 * rename migration.
 */
export const policyholderNamesFor = (name: string): string[] => {
  const renamed = FORMER_DEMONSTRATION_NAMES[name];
  const former = Object.entries(FORMER_DEMONSTRATION_NAMES).find(([, plain]) => plain === name)?.[0];
  return [name, ...(renamed ? [renamed] : []), ...(former ? [former] : [])];
};

/** Reads the overrides file, or returns null when there's none. */
export const readLocalOverrides = (path: string = LOCAL_OVERRIDES_FILE): LocalOverrides | null =>
  existsSync(path) ? parseLocalOverrides(readFileSync(path, "utf8")) : null;

/**
 * Applies the overrides as the service role and returns one log line per
 * entry. A line never contains a phone number.
 */
export const applyLocalOverrides = async (service: SupabaseClient, overrides: LocalOverrides): Promise<string[]> => {
  const lines: string[] = [];
  for (const entry of overrides.policyholderPhones) {
    const label = `${entry.firm} policyholder ${entry.policyholder}`;
    const firm = await service.from("firms").select("id").eq("slug", entry.firm).maybeSingle();
    if (firm.error) throw new Error(`local override for ${label}: ${firm.error.message}`);
    if (!firm.data) {
      lines.push(`skipped the local phone for ${label}: no firm with that slug`);
      continue;
    }
    const updated = await service
      .from("policyholders")
      .update({ phone: entry.phone })
      .eq("firm_id", (firm.data as { id: string }).id)
      .in("full_name", policyholderNamesFor(entry.policyholder))
      .select("id");
    if (updated.error) throw new Error(`local override for ${label}: ${updated.error.message}`);
    const count = (updated.data ?? []).length;
    lines.push(
      count === 0
        ? `skipped the local phone for ${label}: no policyholder with that name`
        : `applied the local phone for ${label}`,
    );
  }
  return lines;
};
