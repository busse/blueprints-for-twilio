// Where the direct stack keeps its files, the ports it uses, and the exact
// downloads it runs. The ports match supabase/config.toml, so everything
// that talks to the working stack finds this one in the same place.
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const REPOSITORY_ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
export const STACK_FOLDER = resolve(process.env["DIRECT_STACK_FOLDER"] ?? join(REPOSITORY_ROOT, ".direct-stack"));

const port = (name: string, fallback: number): number => Number(process.env[name] ?? fallback);

export const PORTS = {
  api: port("DIRECT_STACK_API_PORT", 54461),
  database: port("DIRECT_STACK_DATABASE_PORT", 54462),
  rest: port("DIRECT_STACK_REST_PORT", 54465),
  auth: port("DIRECT_STACK_AUTH_PORT", 54466),
} as const;

export const PATHS = {
  downloads: join(STACK_FOLDER, "programs"),
  data: join(STACK_FOLDER, "database"),
  prepared: join(STACK_FOLDER, "prepared"),
  secret: join(STACK_FOLDER, "jwt-secret"),
  status: join(STACK_FOLDER, "status.env"),
  processId: join(STACK_FOLDER, "process-id"),
  restSettings: join(STACK_FOLDER, "postgrest.conf"),
  logs: join(STACK_FOLDER, "logs"),
  migrations: join(REPOSITORY_ROOT, "supabase/migrations"),
} as const;

export type Download = {
  name: "postgres" | "postgrest" | "auth";
  version: string;
  url: string;
  hashAlgorithm: "sha256" | "sha512";
  hash: string;
  hashEncoding: "hex" | "base64";
};

/**
 * One pinned build of each program, for a Mac with Apple silicon. To move
 * to a newer version, change its URL and hash together. A download whose
 * hash differs is refused.
 */
export const DOWNLOADS: readonly Download[] = [
  {
    name: "postgres",
    version: "17.12.0-beta.19",
    url: "https://registry.npmjs.org/@embedded-postgres/darwin-arm64/-/darwin-arm64-17.12.0-beta.19.tgz",
    hashAlgorithm: "sha512",
    hash: "9JObUQ/ocZG31vGTi6dRppA98Y5SaYFs2xfyEtioMTs2V79aO+kb5l2U7ElnVNcmKr+/uXLzsVkAiNEwD81BMw==",
    hashEncoding: "base64",
  },
  {
    name: "postgrest",
    version: "16.8",
    url: "https://github.com/PostgREST/postgrest/releases/download/v16.8/postgrest-v16.8-macos-aarch64.tar.xz",
    hashAlgorithm: "sha256",
    hash: "44d414776e6f3f2ee0082557e7bfbc63fbebe258431a6de6a71d4d010033bcad",
    hashEncoding: "hex",
  },
  {
    name: "auth",
    version: "2.200.0",
    url: "https://github.com/supabase/auth/releases/download/v2.200.0/auth-v2.200.0-darwin-arm64.tar.gz",
    hashAlgorithm: "sha256",
    hash: "efd84a45ee53120da82cc469773c1cedd19c315dc4d271d57033b15b12b17a83",
    hashEncoding: "hex",
  },
];

export const programFolder = (name: Download["name"]): string => {
  const download = DOWNLOADS.find((candidate) => candidate.name === name);
  if (!download) throw new Error(`No download is named ${name}.`);
  return join(PATHS.downloads, `${download.name}-${download.version}`);
};
