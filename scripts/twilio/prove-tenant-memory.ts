// make prove-tenant-memory: proves on a real Twilio account that one firm's
// Twilio Conversation Memory store can't read what another firm's store
// holds. memory-isolation-proof.ts holds the proof and cites Twilio's pages.
//
// It reads the firms' store ids (TWILIO_MEMORY_STORE_ID_<FIRM>) and the API
// key from .env. The default is a dry run that prints every call and sends
// nothing. --real (REAL=1 through make) sends them. It uses the first two
// firms with a store, or the two that --firms names.
//
//   npx tsx scripts/twilio/prove-tenant-memory.ts
//   npx tsx scripts/twilio/prove-tenant-memory.ts --real --firms harbor-ridge,blue-heron

import { randomBytes } from "node:crypto";

import { type RunDependencies, defaultDependencies, environmentPathFrom, firmsOf, isInvokedDirectly, loadEnvironment, parseArguments, reportProblems } from "./cli";
import { valueOf } from "./env-file";
import { ACCOUNT_SID_KEY, API_KEY_SECRET_KEY, API_KEY_SID_KEY, AUTH_TOKEN_KEY, memoryStoreKey } from "./firms";
import { type ProofDependencies, type ProofFirm, EXIT_NOT_PROVEN, runMemoryIsolationProof } from "./memory-isolation-proof";
import { createOutput } from "./output";

export type ProveTenantMemoryOptions = {
  real: boolean;
  /** Two firm slugs, or null for the first two firms with a store. */
  firms: readonly string[] | null;
};

export type ProveDependencies = RunDependencies & {
  now?: () => Date;
  randomMarker?: () => string;
  stopRequested?: () => boolean;
  settleBudgetMilliseconds?: number;
  settleIntervalMilliseconds?: number;
};

/** The two firms to prove between, or the problems that stop the run. */
export const chooseFirms = (
  values: ReadonlyMap<string, string>,
  knownFirms: readonly string[],
  requested: readonly string[] | null,
): { firms: [ProofFirm, ProofFirm] | null; problems: string[] } => {
  const withStore = knownFirms.filter((slug) => valueOf(values, memoryStoreKey(slug)).length > 0);
  const firmOf = (slug: string): ProofFirm => ({ slug, storeId: valueOf(values, memoryStoreKey(slug)) });
  if (requested !== null) {
    const problems = [
      ...(requested.length === 2 ? [] : ["--firms needs exactly two firm slugs, separated by a comma."]),
      ...requested.filter((slug) => !knownFirms.includes(slug)).map((slug) => `${slug} is not one of the firms (${knownFirms.join(", ")}).`),
      ...requested.filter((slug) => knownFirms.includes(slug) && !withStore.includes(slug)).map((slug) => `${memoryStoreKey(slug)} is empty, so ${slug} has no store to prove.`),
    ];
    const [first, second] = requested;
    return problems.length > 0 || first === undefined || second === undefined ? { firms: null, problems } : { firms: [firmOf(first), firmOf(second)], problems };
  }
  const [first, second] = withStore;
  if (first === undefined || second === undefined) {
    return {
      firms: null,
      problems: [
        `Fewer than two firms have a Conversation Memory store in .env (${withStore.length} of ${knownFirms.length}). The proof needs two. Run make setup-twilio first.`,
      ],
    };
  }
  return { firms: [firmOf(first), firmOf(second)], problems: [] };
};

export const runProveTenantMemory = async (options: ProveTenantMemoryOptions, dependencies: ProveDependencies): Promise<number> => {
  const values = loadEnvironment(dependencies, createOutput(dependencies.write, []));
  if (values === null) return EXIT_NOT_PROVEN;
  const secretKeys = [AUTH_TOKEN_KEY, API_KEY_SECRET_KEY, API_KEY_SID_KEY, ACCOUNT_SID_KEY];
  const secrets = secretKeys.map((key) => valueOf(values, key)).filter((value) => value.length > 0);
  const output = createOutput(dependencies.write, secrets);

  const { firms, problems } = chooseFirms(values, firmsOf(dependencies), options.firms);
  const credentialProblems =
    valueOf(values, API_KEY_SID_KEY).length > 0 && valueOf(values, API_KEY_SECRET_KEY).length > 0
      ? []
      : [`${API_KEY_SID_KEY} and ${API_KEY_SECRET_KEY} must both be set. The proof uses the API key that setup uses, and never the auth token.`];
  const allProblems = [...problems, ...credentialProblems];
  if (firms === null || allProblems.length > 0) {
    reportProblems(output, allProblems);
    return EXIT_NOT_PROVEN;
  }

  const proofDependencies: ProofDependencies = {
    http: dependencies.http,
    write: (line) => output.plain(line),
    wait: dependencies.wait,
    now: dependencies.now ?? (() => new Date()),
    randomMarker: dependencies.randomMarker ?? (() => randomBytes(8).toString("hex")),
    ...(dependencies.stopRequested === undefined ? {} : { stopRequested: dependencies.stopRequested }),
  };
  const report = await runMemoryIsolationProof(proofDependencies, {
    real: options.real,
    credentials: { username: valueOf(values, API_KEY_SID_KEY), password: valueOf(values, API_KEY_SECRET_KEY) },
    firms,
    secrets,
    ...(dependencies.settleBudgetMilliseconds === undefined ? {} : { settleBudgetMilliseconds: dependencies.settleBudgetMilliseconds }),
    ...(dependencies.settleIntervalMilliseconds === undefined ? {} : { settleIntervalMilliseconds: dependencies.settleIntervalMilliseconds }),
  });
  return report.exitCode;
};

export const main = async (argumentList: readonly string[]): Promise<number> => {
  const parsed = parseArguments(argumentList, ["--real"], ["--firms", "--env-file"]);
  const base = defaultDependencies(environmentPathFrom(argumentList));
  if (parsed.problems.length > 0) {
    reportProblems(createOutput(base.write, []), parsed.problems);
    return EXIT_NOT_PROVEN;
  }
  // Ctrl-C once stops the proof and runs its cleanup. A second Ctrl-C quits at once.
  let stops = 0;
  process.on("SIGINT", () => {
    stops += 1;
    if (stops > 1) process.exit(130);
    console.log("[warning] Stopping after the current request. Cleanup runs next. Press Ctrl-C again to quit without cleanup.");
  });
  const firmsOption = parsed.options.get("--firms");
  return runProveTenantMemory(
    {
      real: parsed.flags.has("--real"),
      firms: firmsOption === undefined ? null : firmsOption.split(",").map((slug) => slug.trim()).filter((slug) => slug.length > 0),
    },
    {
      ...base,
      // A redirect is reported as an answer. It is never followed with the credentials.
      http: (url, request) => fetch(url, { ...request, redirect: "manual" }),
      stopRequested: () => stops > 0,
    },
  );
};

if (isInvokedDirectly(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
