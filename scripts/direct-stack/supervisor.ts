// Runs Postgres, PostgREST, and Supabase Auth, and the gateway in front of
// them, until it's told to stop. stack.ts starts this in the background.
// When one program ends by itself, the others stop too, so the stack is
// either whole or down.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, openSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { applyMigrations, databaseUrl, connect, prepareAuth, prepareRoles } from "./database";
import { programEnvironment } from "./environment";
import { createGateway } from "./gateway";
import { roleKey, signingSecret } from "./keys";
import { PATHS, PORTS, programFolder, STACK_FOLDER } from "./settings";

const postgresFolder = join(programFolder("postgres"), "package/native");
const authFolder = programFolder("auth");
const secret = signingSecret();
const running: { name: string; child: ChildProcess }[] = [];
let stopping = false;

const hasEnded = (child: ChildProcess): boolean => child.exitCode !== null || child.signalCode !== null;

const end = async (child: ChildProcess): Promise<void> => {
  if (hasEnded(child)) return;
  const ended = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  // Postgres takes SIGINT as "end the open connections, then shut down cleanly".
  child.kill("SIGINT");
  const force = setTimeout(() => child.kill("SIGKILL"), 15_000);
  await ended;
  clearTimeout(force);
};

const stop = async (exitCode: number): Promise<void> => {
  if (stopping) return;
  stopping = true;
  rmSync(PATHS.status, { force: true });
  // Postgres started first, so it stops last.
  for (const { child } of [...running].reverse()) await end(child);
  rmSync(PATHS.processId, { force: true });
  process.exit(exitCode);
};

const run = (name: string, command: string, commandArguments: string[], settings: NodeJS.ProcessEnv = {}): void => {
  const log = openSync(join(PATHS.logs, `${name}.log`), "w");
  // Started in the stack's own folder, because Supabase Auth also reads a .env file from where it starts, and the repository's root has one.
  const child = spawn(command, commandArguments, { cwd: STACK_FOLDER, stdio: ["ignore", log, log], env: programEnvironment(settings) });
  running.push({ name, child });
  child.on("error", (error) => {
    console.error(`${name} did not start: ${error.message}`);
    void stop(1);
  });
  child.on("exit", (code) => {
    if (stopping) return;
    console.error(`${name} stopped by itself with exit code ${code}. See ${join(PATHS.logs, `${name}.log`)}.`);
    void stop(1);
  });
};

/** Runs a program that ends by itself, with its output in the log folder. */
const runToEnd = (name: string, command: string, commandArguments: string[], settings: NodeJS.ProcessEnv = {}): void => {
  const path = join(PATHS.logs, `${name}.log`);
  const log = openSync(path, "w");
  try {
    execFileSync(command, commandArguments, { cwd: STACK_FOLDER, stdio: ["ignore", log, log], env: programEnvironment(settings) });
  } catch {
    throw new Error(`${name} failed. See ${path}.`);
  } finally {
    closeSync(log);
  }
};

const authEnvironment: NodeJS.ProcessEnv = {
  API_EXTERNAL_URL: `http://127.0.0.1:${PORTS.api}/auth/v1`,
  DATABASE_URL: `${databaseUrl("supabase_auth_admin")}?sslmode=disable`,
  GOTRUE_API_HOST: "127.0.0.1",
  GOTRUE_DB_DRIVER: "postgres",
  GOTRUE_DB_MIGRATIONS_PATH: join(authFolder, "migrations"),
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
  GOTRUE_SITE_URL: "http://127.0.0.1:8787",
  PORT: String(PORTS.auth),
};

const waitUntilAnswering = async (url: string, name: string): Promise<void> => {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const answered = await fetch(url).then((response) => response.status < 500, () => false);
    if (answered) return;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`${name} did not answer within 30 seconds. See ${join(PATHS.logs, `${name}.log`)}.`);
};

const start = async (): Promise<void> => {
  const isNew = !existsSync(PATHS.prepared);
  if (isNew) {
    // Without the marker, an earlier first start was interrupted before the
    // database could be used, so there's nothing in it to keep.
    rmSync(PATHS.data, { recursive: true, force: true });
    runToEnd("initdb", join(postgresFolder, "bin/initdb"), ["-D", PATHS.data, "-U", "supabase_admin", "-A", "trust", "-E", "UTF8", "--locale=C"]);
  }
  run("postgres", join(postgresFolder, "bin/postgres"), [
    "-D", PATHS.data,
    "-p", String(PORTS.database),
    // This computer only, and no socket file.
    "-c", "listen_addresses=127.0.0.1",
    "-c", "unix_socket_directories=",
    "-c", "timezone=UTC",
  ]);
  await (await connect("supabase_admin")).end();
  if (isNew) await prepareRoles();
  runToEnd("auth-migrate", join(authFolder, "auth"), ["migrate"], authEnvironment);
  await prepareAuth();
  if (isNew) {
    await applyMigrations();
    writeFileSync(PATHS.prepared, new Date().toISOString());
  }

  run("auth", join(authFolder, "auth"), ["serve"], authEnvironment);
  writeFileSync(
    PATHS.restSettings,
    [
      `db-uri = "${databaseUrl("authenticator")}"`,
      'db-schemas = "public,graphql_public"',
      'db-extra-search-path = "public,extensions"',
      'db-anon-role = "anon"',
      "db-max-rows = 1000",
      `jwt-secret = "${secret}"`,
      'server-host = "127.0.0.1"',
      `server-port = ${PORTS.rest}`,
      "",
    ].join("\n"),
    { mode: 0o600 },
  );
  run("postgrest", join(programFolder("postgrest"), "postgrest"), [PATHS.restSettings], { DYLD_LIBRARY_PATH: join(postgresFolder, "lib") });

  await waitUntilAnswering(`http://127.0.0.1:${PORTS.auth}/health`, "auth");
  await waitUntilAnswering(`http://127.0.0.1:${PORTS.rest}/`, "postgrest");
  const gateway = createGateway();
  await new Promise<void>((resolve, reject) => {
    gateway.once("error", reject);
    gateway.listen(PORTS.api, "127.0.0.1", resolve);
  });
  if (stopping) return;
  // stack-env.sh reads this file. It has the names supabase status -o env uses.
  writeFileSync(
    PATHS.status,
    [`API_URL="http://127.0.0.1:${PORTS.api}"`, `ANON_KEY="${roleKey("anon", secret)}"`, `SERVICE_ROLE_KEY="${roleKey("service_role", secret)}"`, ""].join("\n"),
    { mode: 0o600 },
  );
  console.log("The direct stack is running.");
};

process.on("SIGINT", () => void stop(0));
process.on("SIGTERM", () => void stop(0));
start().catch((error: unknown) => {
  console.error((error as Error).message);
  void stop(1);
});
