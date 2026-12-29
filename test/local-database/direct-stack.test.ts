// The working database without Docker (scripts/direct-stack). These checks
// start no program and download nothing.
import { createHash, createHmac } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import { pendingMigrations } from "../../scripts/direct-stack/database";
import { hashMatches } from "../../scripts/direct-stack/downloads";
import { programEnvironment, supervisorEnvironment } from "../../scripts/direct-stack/environment";
import { routeFor } from "../../scripts/direct-stack/gateway";
import { roleKey } from "../../scripts/direct-stack/keys";
import { DOWNLOADS, PORTS, STACK_FOLDER } from "../../scripts/direct-stack/settings";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (path: string): string => readFileSync(join(root, path), "utf8");

describe("the direct stack's settings", () => {
  it("use the working stack's API and database ports", () => {
    const config = read("supabase/config.toml");
    expect(config).toMatch(new RegExp(`\\[api\\][^[]*?\\nport = ${PORTS.api}\\n`));
    expect(config).toMatch(new RegExp(`\\[db\\][^[]*?\\nport = ${PORTS.database}\\n`));
  });

  it("stay clear of the test stack's ports", () => {
    for (const port of Object.values(PORTS)) expect(port >= 54460 && port <= 54469, String(port)).toBe(true);
  });

  it("pin every download to a version and a full hash", () => {
    for (const download of DOWNLOADS) {
      expect(download.url).toMatch(/^https:\/\//);
      expect(download.url).toContain(download.version);
      expect(Buffer.from(download.hash, download.hashEncoding)).toHaveLength(download.hashAlgorithm === "sha256" ? 32 : 64);
    }
  });

  it("keep the database and its keys out of git", () => {
    expect(read(".gitignore")).toMatch(/^\.direct-stack\/$/m);
  });
});

describe("the direct stack's programs", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("get none of the shell's own settings", () => {
    for (const name of ["GOTRUE_DB_DATABASE_URL", "DATABASE_URL", "PGRST_DB_URI", "PGHOST", "PGPORT", "PGDATA", "PGOPTIONS", "TWILIO_AUTH_TOKEN"]) {
      vi.stubEnv(name, "another-database");
    }
    const { PATH, HOME, TMPDIR } = process.env;
    const fromTheShell = { PATH, HOME, TMPDIR, LC_ALL: "C" };
    expect(programEnvironment({ GOTRUE_LOG_LEVEL: "warn" })).toEqual({ ...fromTheShell, GOTRUE_LOG_LEVEL: "warn" });
    expect(supervisorEnvironment()).toEqual({
      ...fromTheShell,
      DIRECT_STACK_FOLDER: STACK_FOLDER,
      DIRECT_STACK_API_PORT: String(PORTS.api),
      DIRECT_STACK_DATABASE_PORT: String(PORTS.database),
      DIRECT_STACK_REST_PORT: String(PORTS.rest),
      DIRECT_STACK_AUTH_PORT: String(PORTS.auth),
    });
  });

  it("all start with that environment", () => {
    const folder = "scripts/direct-stack";
    const lines = readdirSync(join(root, folder)).flatMap((file) => read(`${folder}/${file}`).split("\n"));
    // tar and ps only read what the stack names.
    const starts = lines.filter((line) => /\b(spawn|execFileSync)\((?!"(tar|ps)")/.test(line));
    expect(starts).toHaveLength(3);
    for (const line of starts) expect(line).toMatch(/env: (program|supervisor)Environment\(/);
  });

  it("start away from the repository's own folder, because Supabase Auth reads a .env file from where it starts", () => {
    const starts = read("scripts/direct-stack/supervisor.ts").split("\n").filter((line) => /\b(spawn|execFileSync)\(/.test(line));
    expect(starts).toHaveLength(2);
    for (const line of starts) expect(line).toContain("cwd: STACK_FOLDER,");
  });
});

describe("a download", () => {
  const content = Buffer.from("the program");
  const hash = createHash("sha256").update(content).digest("hex");

  it("is used only when its hash matches", () => {
    expect(hashMatches(content, { hash, hashAlgorithm: "sha256", hashEncoding: "hex" })).toBe(true);
    expect(hashMatches(Buffer.from("another program"), { hash, hashAlgorithm: "sha256", hashEncoding: "hex" })).toBe(false);
  });
});

describe("the gateway", () => {
  it("sends each address to its program without the prefix", () => {
    expect(routeFor("/rest/v1/firms?select=id")).toEqual({ port: PORTS.rest, path: "/firms?select=id" });
    expect(routeFor("/auth/v1/token?grant_type=password")).toEqual({ port: PORTS.auth, path: "/token?grant_type=password" });
    expect(routeFor("/rest/v1/")).toEqual({ port: PORTS.rest, path: "/" });
    expect(routeFor("/rest/v1?select=id")).toEqual({ port: PORTS.rest, path: "/?select=id" });
  });

  it("refuses any other address", () => {
    expect(routeFor("/")).toBeNull();
    expect(routeFor("/rest/v10/firms")).toBeNull();
    expect(routeFor("/storage/v1/object")).toBeNull();
  });
});

describe("the migrations still to apply", () => {
  it("are the unrecorded ones, oldest first", () => {
    const files = ["20260102000000_second.sql", "notes.md", "20260101000000_first.sql", "20260103000000_third_part.sql"];
    expect(pendingMigrations(files, ["20260102000000"])).toEqual([
      { version: "20260101000000", name: "first", file: "20260101000000_first.sql" },
      { version: "20260103000000", name: "third_part", file: "20260103000000_third_part.sql" },
    ]);
  });

  it("stop when the database is ahead of the checkout", () => {
    expect(() => pendingMigrations(["20260101000000_first.sql"], ["20260101000000", "20260105000000"])).toThrow(/20260105000000/);
  });

  it("include every file in supabase/migrations", () => {
    const files = readdirSync(join(root, "supabase/migrations")).filter((file) => file.endsWith(".sql"));
    expect(pendingMigrations(files, [])).toHaveLength(files.length);
  });
});

describe("a role's key", () => {
  it("is signed with the stack's own secret and names the role", () => {
    const [header, payload, signature] = roleKey("anon", "a secret", 1_000_000).split(".") as [string, string, string];
    expect(signature).toBe(createHmac("sha256", "a secret").update(`${header}.${payload}`).digest("base64url"));
    expect(JSON.parse(Buffer.from(payload, "base64url").toString())).toMatchObject({ role: "anon", iat: 1_000 });
  });
});
