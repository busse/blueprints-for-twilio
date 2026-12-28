// Checks that every file in the repository, blueprints, site, and spikes
// included, holds fictional contact details only:
//
// - Phone numbers in E.164 or written as (NXX) NXX-XXXX or NXX-NXX-XXXX
//   must be North American numbers in the 555-0100 to 555-0199 range,
//   which is reserved for fiction.
// - Email addresses must use a reserved name (.example, .test, .invalid,
//   .localhost, or example.com, example.org, and example.net) or be a
//   no-reply identity.
//
// The scan covers tracked files and new files Git doesn't ignore, so a file
// is checked before its first commit.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repositoryRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const thisFile = "test/fictional-data.test.ts";

/** Lockfiles hold package metadata the repository doesn't write. */
const SKIPPED_FILES = /(^|\/)package-lock\.json$/;
const BINARY_EXTENSIONS = /\.(png|jpe?g|gif|webp|ico|pdf|woff2?|ttf|otf|zip|gz|wasm|sqlite|db|mp4)$/i;

const scannedFiles = (): string[] =>
  execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], {
    cwd: repositoryRoot,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  })
    .split("\0")
    .filter((path) => path !== "" && path !== thisFile && !SKIPPED_FILES.test(path) && !BINARY_EXTENSIONS.test(path));

const readText = (path: string): string | null => {
  try {
    const content = readFileSync(join(repositoryRoot, path), "utf8");
    return content.includes("\u0000") ? null : content;
  } catch {
    // A file listed by Git can be deleted in the working tree.
    return null;
  }
};

const FICTIONAL_LINE = /^01\d\d$/;

/** Whether a North American number's exchange and line are 555-0100 to 555-0199. */
export const isFictionalNorthAmericanNumber = (exchange: string, line: string): boolean =>
  exchange === "555" && FICTIONAL_LINE.test(line);

// A number cut short by a template substitution, such as +1555555010${index}, is a prefix and not a number.
const E164 = /(?<![\w+])\+(\d{8,15})(?!\d|\$\{)/g;
const WRITTEN_NORTH_AMERICAN = /(?<!\d)(?:\((\d{3})\) |(\d{3})-)(\d{3})-(\d{4})(?!\d)/g;

/** Every phone number in the text that's outside the fictional range. */
export const nonFictionalPhoneNumbers = (text: string): string[] => {
  const found: string[] = [];
  for (const match of text.matchAll(E164)) {
    const digits = match[1] ?? "";
    const northAmerican = digits.length === 11 && digits.startsWith("1");
    if (!northAmerican || !isFictionalNorthAmericanNumber(digits.slice(4, 7), digits.slice(7))) found.push(match[0]);
  }
  for (const match of text.matchAll(WRITTEN_NORTH_AMERICAN)) {
    if (!isFictionalNorthAmericanNumber(match[3] ?? "", match[4] ?? "")) found.push(match[0]);
  }
  return found;
};

const EMAIL = /[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})/g;
const RESERVED_TOP_LEVEL_DOMAINS = ["example", "test", "invalid", "localhost"];
const RESERVED_DOMAINS = ["example.com", "example.org", "example.net"];
const NO_REPLY_LOCAL_PART = /^no-?reply$/i;
const NO_REPLY_DOMAIN = /(^|\.)users\.noreply\.github\.com$/i;

/** Whether an address is on a reserved domain or is a no-reply identity. */
export const isAllowedEmail = (address: string): boolean => {
  const [localPart = "", domain = ""] = address.toLowerCase().split("@");
  return (
    RESERVED_TOP_LEVEL_DOMAINS.some((topLevel) => domain === topLevel || domain.endsWith(`.${topLevel}`)) ||
    RESERVED_DOMAINS.some((reserved) => domain === reserved || domain.endsWith(`.${reserved}`)) ||
    NO_REPLY_LOCAL_PART.test(localPart) ||
    NO_REPLY_DOMAIN.test(domain)
  );
};

/** Every email address in the text that isn't allowed. */
export const disallowedEmails = (text: string): string[] =>
  [...text.matchAll(EMAIL)].map((match) => match[0]).filter((address) => !isAllowedEmail(address));

describe("the detectors", () => {
  it("accepts numbers in 555-0100 to 555-0199 and refuses the rest", () => {
    expect(nonFictionalPhoneNumbers("+15555550100 +12915550199 (292) 555-0142 293-555-0101")).toEqual([]);
    expect(nonFictionalPhoneNumbers("+15555550000 +12915550200 +99912345678 (292) 555-1234 294-200-0000")).toEqual([
      "+15555550000",
      "+12915550200",
      "+99912345678",
      "(292) 555-1234",
      "294-200-0000",
    ]);
  });

  it("allows reserved domains and no-reply identities only", () => {
    expect(disallowedEmails("a@firm.example b@host.test noreply@anthropic.com c@example.com")).toEqual([]);
    expect(disallowedEmails("someone@unregistered-name-for-a-test.com x@example.co.uk")).toEqual(["someone@unregistered-name-for-a-test.com", "x@example.co.uk"]);
  });
});

describe("every file in the repository", () => {
  const files = scannedFiles();

  it("lists the files to scan", () => {
    expect(files.length).toBeGreaterThan(100);
  });

  it("holds phone numbers in the fictional range only", () => {
    const offenders = files.flatMap((path) => {
      const text = readText(path);
      return text === null ? [] : nonFictionalPhoneNumbers(text).map((number) => `${path}: ${number}`);
    });
    expect(offenders).toEqual([]);
  });

  it("holds email addresses on reserved domains, or no-reply identities, only", () => {
    const offenders = files.flatMap((path) => {
      const text = readText(path);
      return text === null ? [] : disallowedEmails(text).map((address) => `${path}: ${address}`);
    });
    expect(offenders).toEqual([]);
  });
});
