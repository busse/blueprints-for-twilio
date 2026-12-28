// A D1 database on this machine, through Miniflare: the same SQLite engine
// D1 runs on Cloudflare, with no account. The local commands keep it in
// .wrangler/state, so receipts survive between runs. The tests use one in
// memory. Migrations under migrations/ run in name order, once each.

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

export const blueprintRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
export const LOCAL_STATE_DIRECTORY = join(blueprintRoot, ".wrangler", "state", "d1");

/** Splits a migration into statements, keeping each trigger's BEGIN ... END; body whole. */
export const statementsOf = (sql: string): string[] => {
  const withoutComments = sql.replace(/--[^\n]*/g, "");
  const statements: string[] = [];
  let current = "";
  for (const piece of withoutComments.split(";")) {
    current += `${piece};`;
    const opened = (current.match(/\bBEGIN\b/g) ?? []).length;
    const closed = (current.match(/\bEND;/g) ?? []).length;
    if (opened === closed) {
      if (current.trim() !== ";") statements.push(current.trim());
      current = "";
    }
  }
  return statements;
};

const migrate = async (database: D1Database): Promise<void> => {
  await database.prepare("CREATE TABLE IF NOT EXISTS applied_migrations (name TEXT PRIMARY KEY)").run();
  const directory = join(blueprintRoot, "migrations");
  for (const name of readdirSync(directory).filter((file) => file.endsWith(".sql")).sort()) {
    if (await database.prepare("SELECT name FROM applied_migrations WHERE name = ?").bind(name).first()) continue;
    const statements = statementsOf(readFileSync(join(directory, name), "utf8"));
    await database.batch([...statements.map((statement) => database.prepare(statement)), database.prepare("INSERT INTO applied_migrations (name) VALUES (?)").bind(name)]);
  }
};

/** Opens the database, kept in `directory` when it persists, applies any new migrations, and returns it with a function that closes it. */
export const openDatabase = async (options: { persist: boolean; directory?: string }): Promise<{ database: D1Database; close: () => Promise<void> }> => {
  const miniflare = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      compatibilityDate: "2026-07-01",
      script: "export default { fetch: () => new Response(null, { status: 404 }) };",
      d1Databases: { RECEIPTS: "receipts-local" },
      ...(options.persist ? { resourcePersistencePath: options.directory ?? LOCAL_STATE_DIRECTORY } : {}),
    }),
  );
  const database = (await miniflare.getD1Database("RECEIPTS")) as unknown as D1Database;
  await migrate(database);
  return { database, close: () => miniflare.dispose() };
};
