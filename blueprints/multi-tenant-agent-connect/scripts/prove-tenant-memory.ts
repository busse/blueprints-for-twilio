// make prove-tenant-memory: proves on your own Twilio account that one
// firm's Twilio Conversation Memory store can't read what another firm's
// store holds. memory-isolation-proof.ts, next to this file, holds the proof
// and cites the Twilio pages it follows.
//
// It reads the same values the Worker does, from .env in this directory:
// TWILIO_API_KEY, TWILIO_API_SECRET, and each firm's
// TWILIO_CONVERSATION_CONFIGURATION_ID_<FIRM>. Each firm's store is the one
// its Conversation Orchestrator configuration names (memoryStoreId), so a
// real run first reads the two configurations. The default is a dry run that
// prints every call and sends nothing. --real (REAL=1 through make) sends
// them, and never uses the auth token.
//
//   npx tsx scripts/prove-tenant-memory.ts
//   npx tsx scripts/prove-tenant-memory.ts --real --firms juniper-row,ashgrove

import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { CONFIGURATION_KEY_PREFIX, keySuffixToSlug } from "../src/tenants";
import { EXIT_NOT_PROVEN, maskForOutput, runMemoryIsolationProof, type ProofDependencies, type ProofFirm, type ProofHttp } from "./memory-isolation-proof";

const CONFIGURATIONS_URL = "https://conversations.twilio.com/v2/ControlPlane/Configurations";

/** Parses KEY=value lines. Comments and blank lines are skipped, and quotes around a value are removed. */
export const parseEnvironment = (text: string): Map<string, string> =>
  new Map(
    text.split(/\r?\n/).flatMap((line) => {
      const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/.exec(line);
      if (line.trimStart().startsWith("#") || match?.[1] === undefined) return [];
      const value = (match[2] ?? "").trim().replace(/^(["'])(.*)\1$/, "$2");
      return [[match[1], value] as const];
    }),
  );

/** Each firm with a configuration id, by slug, in the order .env lists them. */
export const configuredFirms = (values: ReadonlyMap<string, string>): { slug: string; configurationId: string }[] =>
  [...values].flatMap(([key, value]) =>
    key.startsWith(CONFIGURATION_KEY_PREFIX) && value.length > 0 ? [{ slug: keySuffixToSlug(key.slice(CONFIGURATION_KEY_PREFIX.length)), configurationId: value }] : [],
  );

export type ProveOptions = { real: boolean; firms: readonly string[] | null };

export type ProveDependencies = Omit<ProofDependencies, "randomMarker"> & {
  values: ReadonlyMap<string, string>;
  randomMarker?: () => string;
  settleBudgetMilliseconds?: number;
};

/** The memory store a Conversation Orchestrator configuration names, or the reason it couldn't be read. */
const storeOfConfiguration = async (http: ProofHttp, authorization: string, configurationId: string): Promise<{ storeId: string } | { problem: string }> => {
  try {
    const response = await http(`${CONFIGURATIONS_URL}/${encodeURIComponent(configurationId)}`, {
      method: "GET",
      headers: { Authorization: authorization, Accept: "application/json" },
    });
    const text = await response.text();
    if (response.status !== 200) return { problem: `reading configuration ${configurationId} answered HTTP ${response.status}` };
    const body: unknown = JSON.parse(text);
    const storeId = typeof body === "object" && body !== null ? (body as Record<string, unknown>).memoryStoreId : undefined;
    return typeof storeId === "string" && storeId.length > 0 ? { storeId } : { problem: `configuration ${configurationId} names no memory store` };
  } catch (cause) {
    return { problem: `reading configuration ${configurationId} failed (${cause instanceof Error ? cause.message : "network error"})` };
  }
};

export const runProve = async (options: ProveOptions, dependencies: ProveDependencies): Promise<number> => {
  const { values } = dependencies;
  const username = values.get("TWILIO_API_KEY") ?? "";
  const password = values.get("TWILIO_API_SECRET") ?? "";
  const secrets = [username, password, values.get("TWILIO_AUTH_TOKEN") ?? "", values.get("TWILIO_ACCOUNT_SID") ?? ""].filter((value) => value.length > 0);
  const print = (line: string): void => dependencies.write(maskForOutput(line, secrets));
  const refuse = (problems: readonly string[]): number => {
    print("Error: the proof can't start. No request was sent.");
    for (const problem of problems) print(`  - ${problem}`);
    return EXIT_NOT_PROVEN;
  };

  const available = configuredFirms(values);
  const chosen = options.firms === null ? available.slice(0, 2) : options.firms.map((slug) => available.find((firm) => firm.slug === slug) ?? { slug, configurationId: "" });
  const problems = [
    ...(username.length > 0 && password.length > 0 ? [] : ["TWILIO_API_KEY and TWILIO_API_SECRET must both be set in .env. The proof never uses the auth token."]),
    ...(options.firms !== null && options.firms.length !== 2 ? ["--firms needs exactly two firm slugs, separated by a comma."] : []),
    ...(options.firms === null && available.length < 2
      ? [`Fewer than two firms have ${CONFIGURATION_KEY_PREFIX}<FIRM> set in .env (${available.length}). The proof needs two firms, each with its own store.`]
      : []),
    ...chosen.filter((firm) => firm.configurationId.length === 0).map((firm) => `${firm.slug} has no ${CONFIGURATION_KEY_PREFIX}<FIRM> in .env.`),
  ];
  const [first, second] = chosen;
  if (problems.length > 0 || first === undefined || second === undefined) return refuse(problems);

  const authorization = `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
  const firms: ProofFirm[] = [];
  for (const firm of [first, second]) {
    if (!options.real) {
      firms.push({ slug: firm.slug, storeId: `<${firm.slug} store>` });
      continue;
    }
    const store = await storeOfConfiguration(dependencies.http, authorization, firm.configurationId);
    if ("problem" in store) return refuse([`${firm.slug}: ${store.problem}.`]);
    firms.push({ slug: firm.slug, storeId: store.storeId });
  }
  const [firstFirm, secondFirm] = firms;
  if (firstFirm === undefined || secondFirm === undefined) return refuse(["Two firms are needed."]);

  if (!options.real) {
    print("A real run first reads each firm's Conversation Orchestrator configuration, whose memoryStoreId names the firm's store:");
    for (const firm of [first, second]) print(`  GET ${CONFIGURATIONS_URL}/${firm.configurationId} (<${firm.slug} store>)`);
  }
  const report = await runMemoryIsolationProof(
    {
      http: dependencies.http,
      write: dependencies.write,
      wait: dependencies.wait,
      now: dependencies.now,
      randomMarker: dependencies.randomMarker ?? (() => randomBytes(8).toString("hex")),
      ...(dependencies.stopRequested === undefined ? {} : { stopRequested: dependencies.stopRequested }),
    },
    {
      real: options.real,
      credentials: { username, password },
      firms: [firstFirm, secondFirm],
      secrets,
      ...(dependencies.settleBudgetMilliseconds === undefined ? {} : { settleBudgetMilliseconds: dependencies.settleBudgetMilliseconds }),
    },
  );
  return report.exitCode;
};

const isInvokedDirectly = process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isInvokedDirectly) {
  const { values: argumentValues } = parseArgs({
    options: { real: { type: "boolean", default: false }, firms: { type: "string" }, "env-file": { type: "string", default: ".env" } },
  });
  const environmentPath = resolve(argumentValues["env-file"]);
  if (!existsSync(environmentPath)) {
    console.error(`Error: there is no .env at ${environmentPath}. Copy .env.example to .env and fill in section 1 and each firm's configuration id.`);
    process.exit(EXIT_NOT_PROVEN);
  }
  // Ctrl-C once stops the proof and runs its cleanup. A second Ctrl-C quits at once.
  let stops = 0;
  process.on("SIGINT", () => {
    stops += 1;
    if (stops > 1) process.exit(130);
    console.log("Stopping after the current request. Cleanup runs next. Press Ctrl-C again to quit without cleanup.");
  });
  process.exitCode = await runProve(
    { real: argumentValues.real, firms: argumentValues.firms === undefined ? null : argumentValues.firms.split(",").map((slug) => slug.trim()).filter((slug) => slug.length > 0) },
    {
      values: parseEnvironment(readFileSync(environmentPath, "utf8")),
      // A redirect is reported as an answer. It is never followed with the credentials.
      http: (url, request) => fetch(url, { ...request, redirect: "manual" }),
      write: (line) => console.log(line),
      wait: (milliseconds) => new Promise((resolveWait) => setTimeout(resolveWait, milliseconds)),
      now: () => new Date(),
      stopRequested: () => stops > 0,
    },
  );
}
