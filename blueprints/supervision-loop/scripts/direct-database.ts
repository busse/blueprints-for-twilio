// Runs this blueprint's local database without Docker, on a Mac with Apple
// silicon. It downloads the three parts of Supabase the blueprint uses
// (Postgres, PostgREST, and Supabase Auth), starts them on this blueprint's
// own ports, and applies the same migrations and seed as `supabase start`.
//
//   make db-start-direct      then every other target works as it does with Docker
//
// Everything it writes is in .direct-database/, which git ignores. It
// listens on this computer only, and any program on this computer can
// connect to it, so keep real data out of it.

import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { createConnection } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "pg";

import { blueprintRoot as BLUEPRINT_ROOT, DIRECT_FOLDER, DIRECT_STATUS, readDirectStatus } from "../fakes/local-stack";

const PORTS = { api: 54501, database: 54502, rest: 54505, auth: 54506 } as const;
const PROGRAMS = join(DIRECT_FOLDER, "programs");
const DATA = join(DIRECT_FOLDER, "database");
const LOGS = join(DIRECT_FOLDER, "logs");
const SECRET = join(DIRECT_FOLDER, "jwt-secret");
const THIS_FILE = fileURLToPath(import.meta.url);

type Download = { folder: string; url: string; algorithm: "sha256" | "sha512"; encoding: "hex" | "base64"; hash: string };

/** One pinned build of each program. A download whose hash differs is refused. */
const DOWNLOADS = {
  postgres: {
    folder: join(PROGRAMS, "postgres-17.12.0-beta.19"),
    url: "https://registry.npmjs.org/@embedded-postgres/darwin-arm64/-/darwin-arm64-17.12.0-beta.19.tgz",
    algorithm: "sha512",
    encoding: "base64",
    hash: "9JObUQ/ocZG31vGTi6dRppA98Y5SaYFs2xfyEtioMTs2V79aO+kb5l2U7ElnVNcmKr+/uXLzsVkAiNEwD81BMw==",
  },
  postgrest: {
    folder: join(PROGRAMS, "postgrest-16.8"),
    url: "https://github.com/PostgREST/postgrest/releases/download/v16.8/postgrest-v16.8-macos-aarch64.tar.xz",
    algorithm: "sha256",
    encoding: "hex",
    hash: "44d414776e6f3f2ee0082557e7bfbc63fbebe258431a6de6a71d4d010033bcad",
  },
  auth: {
    folder: join(PROGRAMS, "auth-2.200.0"),
    url: "https://github.com/supabase/auth/releases/download/v2.200.0/auth-v2.200.0-darwin-arm64.tar.gz",
    algorithm: "sha256",
    encoding: "hex",
    hash: "efd84a45ee53120da82cc469773c1cedd19c315dc4d271d57033b15b12b17a83",
  },
} as const satisfies Record<string, Download>;

const POSTGRES = join(DOWNLOADS.postgres.folder, "package/native");
const pause = (milliseconds: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, milliseconds));

const fetchProgram = async (name: string, download: Download): Promise<void> => {
  if (existsSync(download.folder)) return;
  console.log(`Downloading ${name}.`);
  const response = await fetch(download.url);
  if (!response.ok) throw new Error(`The download of ${name} failed with HTTP ${response.status}: ${download.url}`);
  const content = new Uint8Array(await response.arrayBuffer());
  if (createHash(download.algorithm).update(content).digest(download.encoding) !== download.hash) {
    throw new Error(`The download of ${name} doesn't match its expected hash, so it wasn't used: ${download.url}`);
  }
  // Unpacked beside its final place and then renamed, so an interrupted run
  // never leaves half a program behind.
  const partial = `${download.folder}.partial`;
  const archive = `${download.folder}.archive`;
  rmSync(partial, { recursive: true, force: true });
  mkdirSync(partial, { recursive: true });
  writeFileSync(archive, content);
  execFileSync("tar", ["-xf", archive, "-C", partial]);
  rmSync(archive);
  renameSync(partial, download.folder);
};

/**
 * The environment each program gets: these few variables from the shell, and
 * what the script sets. Nothing else is passed on. Supabase Auth, PostgREST,
 * and Postgres read GOTRUE_*, PGRST_*, and PG* variables, and one left over in
 * the shell would win over the script's own and could name another database.
 */
export const programEnvironment = (settings: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => {
  const { PATH, HOME, TMPDIR } = process.env;
  return { PATH, HOME, TMPDIR, LC_ALL: "C", ...settings };
};

const databaseUrl = (role: string): string => `postgres://${role}@127.0.0.1:${PORTS.database}/postgres`;

/** Runs SQL as a role, once Postgres answers. */
const runAs = async (role: string, ...statements: string[]): Promise<void> => {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const client = new Client({ connectionString: databaseUrl(role) });
    client.on("error", () => undefined);
    try {
      await client.connect();
    } catch (error) {
      if (Date.now() > deadline) throw error;
      await pause(200);
      continue;
    }
    try {
      for (const statement of statements) await client.query(statement);
      return;
    } finally {
      await client.end();
    }
  }
};

/** The roles, schemas, and default privileges a Supabase database starts with, as far as the migrations need them. */
const PREPARE_ROLES = `
create role postgres login createdb createrole replication bypassrls;
create role anon nologin noinherit;
create role authenticated nologin noinherit;
create role service_role nologin noinherit bypassrls;
create role authenticator login noinherit;
create role supabase_auth_admin login noinherit createrole;
grant anon, authenticated, service_role to authenticator;
grant anon, authenticated, service_role to postgres with admin option;
grant supabase_auth_admin to postgres;
alter database postgres owner to postgres;
alter schema public owner to postgres;
create schema extensions authorization postgres;
create schema auth authorization supabase_auth_admin;
grant usage on schema auth to postgres, anon, authenticated, service_role;
grant usage on schema public, extensions to anon, authenticated, service_role;
create extension pgcrypto schema extensions;
create extension "uuid-ossp" schema extensions;
alter role supabase_auth_admin set search_path = auth;
alter role postgres set search_path = "$user", public, extensions;
alter default privileges for role postgres in schema public grant all on functions to anon, authenticated, service_role;
alter default privileges for role postgres in schema public grant all on sequences to anon, authenticated, service_role;
`;

/** Runs after Supabase Auth has created its own tables. */
const PREPARE_AUTH = `
create or replace function auth.jwt() returns jsonb language sql stable as $$
  select coalesce(nullif(current_setting('request.jwt.claim', true), ''), nullif(current_setting('request.jwt.claims', true), ''))::jsonb
$$;
alter function auth.jwt() owner to supabase_auth_admin;
grant all on all tables in schema auth to postgres;
grant execute on all functions in schema auth to public;
`;

const encoded = (value: object): string => Buffer.from(JSON.stringify(value)).toString("base64url");
const roleKey = (role: string, secret: string): string => {
  const issued = Math.floor(Date.now() / 1000);
  const content = `${encoded({ alg: "HS256", typ: "JWT" })}.${encoded({ iss: "direct-database", role, iat: issued, exp: issued + 365 * 86_400 })}`;
  return `${content}.${createHmac("sha256", secret).update(content).digest("base64url")}`;
};

/** The one address the Worker talks to: /rest/v1 goes to PostgREST and /auth/v1 to Supabase Auth, as Supabase's own gateway does. */
const gateway = createServer((incoming, outgoing) => {
  const match = /^\/(rest|auth)\/v1(?=[/?]|$)/.exec(incoming.url ?? "/");
  if (!match) return void outgoing.writeHead(404).end();
  const rest = (incoming.url ?? "").slice(match[0].length);
  const headers = { ...incoming.headers };
  if (!headers.authorization && typeof headers["apikey"] === "string") headers.authorization = `Bearer ${headers["apikey"]}`;
  const forwarded = request(
    { host: "127.0.0.1", port: match[1] === "rest" ? PORTS.rest : PORTS.auth, method: incoming.method, path: rest.startsWith("/") ? rest : `/${rest}`, headers },
    (response) => {
      outgoing.writeHead(response.statusCode ?? 502, response.headers);
      response.pipe(outgoing);
    },
  );
  forwarded.on("error", () => {
    if (!outgoing.headersSent) outgoing.writeHead(502);
    outgoing.end();
  });
  outgoing.on("close", () => forwarded.destroy());
  incoming.pipe(forwarded);
});

/** Runs the three programs until it's told to stop. When one ends by itself, the rest stop too. */
const serve = async (): Promise<void> => {
  const running: ChildProcess[] = [];
  let stopping = false;
  const stopAll = async (code: number): Promise<void> => {
    if (stopping) return;
    stopping = true;
    rmSync(DIRECT_STATUS, { force: true });
    // Postgres started first, so it stops last. It takes SIGINT as "end the open connections, then shut down cleanly".
    for (const child of [...running].reverse()) {
      if (child.exitCode !== null || child.signalCode !== null) continue;
      const ended = new Promise((resolve) => child.once("exit", resolve));
      child.kill("SIGINT");
      const force = setTimeout(() => child.kill("SIGKILL"), 15_000);
      await ended;
      clearTimeout(force);
    }
    process.exit(code);
  };
  const run = (name: string, command: string, commandArguments: string[], settings: NodeJS.ProcessEnv = {}): void => {
    if (stopping) return;
    const log = openSync(join(LOGS, `${name}.log`), "w");
    // Started in .direct-database, because Supabase Auth also reads a .env file from where it starts, and the blueprint's own folder can have one.
    const child = spawn(command, commandArguments, { cwd: DIRECT_FOLDER, stdio: ["ignore", log, log], env: programEnvironment(settings) });
    closeSync(log);
    running.push(child);
    child.on("error", (error) => console.error(`${name} did not start: ${error.message}`));
    child.on("exit", (code) => {
      if (stopping) return;
      console.error(`${name} stopped by itself with exit code ${code}. See ${join(LOGS, `${name}.log`)}.`);
      void stopAll(1);
    });
  };
  /** Runs a program that ends by itself, with its output in the log folder. */
  const runToEnd = (name: string, command: string, commandArguments: string[], settings: NodeJS.ProcessEnv = {}): void => {
    const path = join(LOGS, `${name}.log`);
    const log = openSync(path, "w");
    try {
      execFileSync(command, commandArguments, { cwd: DIRECT_FOLDER, stdio: ["ignore", log, log], env: programEnvironment(settings) });
    } catch {
      throw new Error(`${name} failed. See ${path}.`);
    } finally {
      closeSync(log);
    }
  };
  const waitFor = async (name: string, url: string): Promise<void> => {
    const deadline = Date.now() + 30_000;
    while (!(await fetch(url).then((response) => response.status < 500, () => false))) {
      if (Date.now() > deadline) throw new Error(`${name} did not answer in 30 seconds. See ${join(LOGS, `${name}.log`)}.`);
      await pause(200);
    }
  };
  process.on("SIGINT", () => void stopAll(0));
  process.on("SIGTERM", () => void stopAll(0));

  try {
    // Kept between starts, so a Worker that is already running can still use its keys after make db-reset.
    if (!existsSync(SECRET)) writeFileSync(SECRET, randomBytes(32).toString("hex"), { mode: 0o600 });
    const secret = readFileSync(SECRET, "utf8").trim();
    runToEnd("initdb", join(POSTGRES, "bin/initdb"), ["-D", DATA, "-U", "supabase_admin", "-A", "trust", "-E", "UTF8", "--locale=C"]);
    // Checked again, because the downloads take a while and another program can take a port in the meantime.
    await refuseTakenPorts();
    run("postgres", join(POSTGRES, "bin/postgres"), [
      "-D", DATA, "-p", String(PORTS.database),
      "-c", "listen_addresses=127.0.0.1", "-c", "unix_socket_directories=", "-c", "timezone=UTC",
    ]);
    await runAs("supabase_admin", PREPARE_ROLES);
    const authEnvironment: NodeJS.ProcessEnv = {
      API_EXTERNAL_URL: `http://127.0.0.1:${PORTS.api}/auth/v1`,
      DATABASE_URL: `${databaseUrl("supabase_auth_admin")}?sslmode=disable`,
      GOTRUE_API_HOST: "127.0.0.1",
      GOTRUE_DB_DRIVER: "postgres",
      GOTRUE_DB_MIGRATIONS_PATH: join(DOWNLOADS.auth.folder, "migrations"),
      // The same choices as [auth] in supabase/config.toml.
      GOTRUE_DISABLE_SIGNUP: "true",
      GOTRUE_EXTERNAL_EMAIL_ENABLED: "true",
      GOTRUE_JWT_ADMIN_ROLES: "service_role",
      GOTRUE_JWT_AUD: "authenticated",
      GOTRUE_JWT_DEFAULT_GROUP_NAME: "authenticated",
      GOTRUE_JWT_EXP: "3600",
      GOTRUE_JWT_SECRET: secret,
      GOTRUE_LOG_LEVEL: "warn",
      GOTRUE_MAILER_AUTOCONFIRM: "true",
      GOTRUE_PASSWORD_MIN_LENGTH: "12",
      GOTRUE_SITE_URL: "http://127.0.0.1:8794",
      PORT: String(PORTS.auth),
    };
    const auth = join(DOWNLOADS.auth.folder, "auth");
    runToEnd("auth-migrate", auth, ["migrate"], authEnvironment);
    await runAs("supabase_admin", PREPARE_AUTH);
    const migrations = join(BLUEPRINT_ROOT, "supabase/migrations");
    const files = [...readdirSync(migrations).filter((file) => file.endsWith(".sql")).sort().map((file) => join(migrations, file)), join(BLUEPRINT_ROOT, "supabase/seed.sql")];
    for (const file of files) {
      await runAs("postgres", readFileSync(file, "utf8")).catch((error: Error) => {
        throw new Error(`${file} failed: ${error.message}`);
      });
    }
    run("auth", auth, ["serve"], authEnvironment);
    const settings = join(DIRECT_FOLDER, "postgrest.conf");
    writeFileSync(
      settings,
      [
        `db-uri = "${databaseUrl("authenticator")}"`, 'db-schemas = "public"', 'db-extra-search-path = "public,extensions"', 'db-anon-role = "anon"',
        "db-max-rows = 100", `jwt-secret = "${secret}"`, 'server-host = "127.0.0.1"', `server-port = ${PORTS.rest}`, "",
      ].join("\n"),
      { mode: 0o600 },
    );
    run("postgrest", join(DOWNLOADS.postgrest.folder, "postgrest"), [settings], { DYLD_LIBRARY_PATH: join(POSTGRES, "lib") });
    await waitFor("auth", `http://127.0.0.1:${PORTS.auth}/health`);
    await waitFor("postgrest", `http://127.0.0.1:${PORTS.rest}/`);
    await new Promise<void>((resolve, reject) => {
      gateway.once("error", reject);
      gateway.listen(PORTS.api, "127.0.0.1", resolve);
    });
    if (stopping) return;
    writeFileSync(
      DIRECT_STATUS,
      JSON.stringify({ processId: process.pid, API_URL: `http://127.0.0.1:${PORTS.api}`, ANON_KEY: roleKey("anon", secret), SERVICE_ROLE_KEY: roleKey("service_role", secret), JWT_SECRET: secret }),
      { mode: 0o600 },
    );
  } catch (error) {
    console.error((error as Error).message);
    await stopAll(1);
  }
};

const portIsTaken = (port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });

/** Ends programs left running when the process that started them was killed. They're found by the folder they were started from. */
const endLeftovers = async (): Promise<number> => {
  const leftovers = (): number[] =>
    execFileSync("ps", ["-axo", "pid=,command="], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
      .split("\n")
      .map((line) => /^\s*(\d+)\s+(.*)$/.exec(line))
      .filter((match) => match?.[2]?.startsWith(`${PROGRAMS}/`))
      .map((match) => Number(match?.[1]));
  const found = leftovers();
  for (const processId of found) {
    try {
      process.kill(processId, "SIGINT");
    } catch {
      // It ended by itself in the meantime.
    }
  }
  const deadline = Date.now() + 20_000;
  while (leftovers().length > 0) {
    if (Date.now() > deadline) throw new Error(`These programs did not stop: ${leftovers().join(", ")}.`);
    await pause(200);
  }
  return found.length;
};

const refuseTakenPorts = async (): Promise<void> => {
  for (const port of Object.values(PORTS)) {
    if (await portIsTaken(port)) {
      throw new Error(`Port ${port} is in use. This blueprint's Docker stack or another copy of this blueprint may be running. Use that one, or stop it with make db-stop in its folder.`);
    }
  }
};

const start = async (): Promise<void> => {
  if (readDirectStatus()) return console.log("The database is already running without Docker.");
  if (process.platform !== "darwin" || process.arch !== "arm64") {
    throw new Error("Running without Docker works on a Mac with Apple silicon only. On this computer, start Docker and run make db-start.");
  }
  await endLeftovers();
  await refuseTakenPorts();
  mkdirSync(PROGRAMS, { recursive: true, mode: 0o700 });
  mkdirSync(LOGS, { recursive: true });
  for (const [name, download] of Object.entries(DOWNLOADS)) await fetchProgram(name, download);
  // Each start builds the database again from the migrations and the seed, as make db-stop and make db-start do with Docker.
  rmSync(DATA, { recursive: true, force: true });
  rmSync(DIRECT_STATUS, { force: true });
  const logPath = join(LOGS, "direct-database.log");
  const log = openSync(logPath, "w");
  let interrupted = false;
  const interrupt = (): void => void (interrupted = true);
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  for (const signal of signals) process.on(signal, interrupt);
  const server = spawn(process.execPath, ["--import", "tsx", THIS_FILE, "serve"], { cwd: BLUEPRINT_ROOT, detached: true, stdio: ["ignore", log, log], env: programEnvironment() });
  server.unref();
  const hasEnded = (): boolean => server.exitCode !== null || server.signalCode !== null;
  const deadline = Date.now() + 90_000;
  while (interrupted || !readDirectStatus()) {
    const tookTooLong = Date.now() > deadline;
    if (interrupted || hasEnded() || tookTooLong) {
      // The server runs in the background, so it has to be stopped here, with everything it started.
      if (!hasEnded()) server.kill("SIGTERM");
      const forceAt = Date.now() + 40_000;
      while (!hasEnded()) {
        if (Date.now() > forceAt) server.kill("SIGKILL");
        await pause(200);
      }
      await endLeftovers();
      rmSync(DATA, { recursive: true, force: true });
      rmSync(DIRECT_STATUS, { force: true });
      if (interrupted) throw new Error("Interrupted. The database was stopped.");
      throw new Error(`The database did not start${tookTooLong ? " in 90 seconds" : ""}. The logs are in ${LOGS}.\n${readFileSync(logPath, "utf8").trim()}`.trim());
    }
    await pause(200);
  }
  for (const signal of signals) process.off(signal, interrupt);
  console.log(`The database is running without Docker, at http://127.0.0.1:${PORTS.api}, with the migrations and the seed applied.`);
};

const stop = async (): Promise<void> => {
  const status = readDirectStatus();
  if (status) {
    process.kill(status.processId, "SIGTERM");
    const deadline = Date.now() + 40_000;
    while ((await portIsTaken(PORTS.database)) || readDirectStatus()) {
      if (Date.now() > deadline) throw new Error(`The database did not stop. Its process id is ${status.processId}.`);
      await pause(200);
    }
  }
  const wasRunning = (await endLeftovers()) > 0 || status !== null;
  const hadData = existsSync(DATA);
  rmSync(DATA, { recursive: true, force: true });
  rmSync(DIRECT_STATUS, { force: true });
  if (!wasRunning) {
    console.log(hadData ? "The database wasn't running. The data it left behind is deleted." : "Nothing to stop. The database that runs without Docker isn't running.");
    return;
  }
  console.log("The database stopped, and its data is deleted. The downloaded programs stay for the next start.");
};

const commands: Record<string, () => Promise<void>> = {
  start,
  stop,
  serve,
  reset: async () => {
    await stop();
    await start();
  },
};

/** False when a test imports this file. */
const isRunDirectly = process.argv[1] !== undefined && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(THIS_FILE);

if (isRunDirectly) {
  const command = commands[process.argv[2] ?? ""];
  if (!command) {
    console.error("Usage: tsx scripts/direct-database.ts start|stop|reset");
    process.exit(2);
  }
  await command().catch((error: Error) => {
    console.error(`Error: ${error.message}`);
    process.exit(1);
  });
}
