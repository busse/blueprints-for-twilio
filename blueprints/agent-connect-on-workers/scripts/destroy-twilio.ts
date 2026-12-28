// Deletes the Twilio resources that setup-twilio.ts created, in reverse
// dependency order, and clears each id from .env as soon as its resource is
// gone. make destroy-twilio calls this script.
//
//   tsx scripts/destroy-twilio.ts             list what will be deleted, ask, then delete
//   tsx scripts/destroy-twilio.ts --yes       delete without asking
//   tsx scripts/destroy-twilio.ts --dry-run   list what would be deleted, send nothing
//
// A resource that is already gone (HTTP 404) counts as deleted, so the
// script can run again after a partial failure.
//
// Credentials: every delete carries the API key from .env, except the last
// one, which deletes that key with the auth token. Whether a key can delete
// itself is unconfirmed, so destroy never asks it to.
import { resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { pathToFileURL } from "node:url";

import {
  ACCOUNT_VARIABLES,
  RESOURCE_VARIABLES,
  SIGNING_VARIABLES,
  runningInContinuousIntegration,
  secretValues,
} from "./lib/configuration";
import {
  createFileEnvironmentStore,
  parseEnvironment,
  updateEnvironment,
  type EnvironmentStore,
  type EnvironmentValues,
} from "./lib/environment-file";
import { createLogger } from "./lib/output";
import { errorMessage } from "./lib/steps";
import {
  DEFAULT_POLL_OPTIONS,
  accountCredentials,
  apiKeyCredentials,
  deleteApiKey,
  deleteIntelligenceConfiguration,
  deleteMemoryStore,
  deleteOrchestratorConfiguration,
  deleteSharedKey,
  deleteSigningRule,
  deleteSigningSetting,
  fetchHttp,
  type BasicCredentials,
  type DeletionResult,
  type HttpFunction,
  type PollOptions,
} from "./lib/twilio-api";
import type { ParsedArguments } from "./setup-twilio";

export type DestroyArguments = { dryRun: boolean; assumeYes: boolean };

export const DESTROY_USAGE = "Usage: tsx scripts/destroy-twilio.ts [--dry-run] [--yes]";

export const parseDestroyArguments = (argumentList: readonly string[]): ParsedArguments<DestroyArguments> => {
  const unknown = argumentList.filter((argument) => argument !== "--dry-run" && argument !== "--yes");
  if (unknown.length > 0) return { ok: false, message: `Unknown argument: ${unknown[0] ?? ""}` };
  return { ok: true, value: { dryRun: argumentList.includes("--dry-run"), assumeYes: argumentList.includes("--yes") } };
};

type Deletion = {
  resourceName: string;
  /** The id variable, followed by any variable that is cleared with it. */
  clearedVariables: readonly string[];
  /** False for the API key, whose sid is a credential. */
  printIdentifier: boolean;
  /** Which credential the delete sends. Only the API key's own delete uses the auth token. */
  credential: "api-key" | "auth-token";
  remove: (
    http: HttpFunction,
    credentials: BasicCredentials,
    identifier: string,
    accountSid: string,
    pollOptions: PollOptions,
  ) => Promise<DeletionResult>;
};

/**
 * Deletion order matters: the orchestrator configuration refers to the
 * memory store and the intelligence configuration, and Twilio refuses (409)
 * to delete a signing setting a rule still uses, or a signing key a setting
 * still uses.
 */
export const DELETIONS: readonly Deletion[] = [
  {
    resourceName: "Conversation Orchestrator configuration",
    clearedVariables: [RESOURCE_VARIABLES.orchestratorConfiguration],
    printIdentifier: true,
    credential: "api-key",
    remove: (http, credentials, identifier) => deleteOrchestratorConfiguration(http, credentials, identifier),
  },
  {
    resourceName: "Conversation Intelligence configuration",
    clearedVariables: [RESOURCE_VARIABLES.intelligenceConfiguration],
    printIdentifier: true,
    credential: "api-key",
    remove: (http, credentials, identifier) => deleteIntelligenceConfiguration(http, credentials, identifier),
  },
  {
    resourceName: "Conversation Memory store",
    clearedVariables: [RESOURCE_VARIABLES.memoryStore],
    printIdentifier: true,
    credential: "api-key",
    remove: (http, credentials, identifier) => deleteMemoryStore(http, credentials, identifier),
  },
  {
    resourceName: "webhook signing rule",
    clearedVariables: [SIGNING_VARIABLES.ruleId],
    printIdentifier: true,
    credential: "api-key",
    remove: (http, credentials, identifier, _accountSid, pollOptions) => deleteSigningRule(http, credentials, identifier, pollOptions),
  },
  {
    resourceName: "webhook signing setting",
    clearedVariables: [SIGNING_VARIABLES.settingId],
    printIdentifier: true,
    credential: "api-key",
    remove: (http, credentials, identifier) => deleteSigningSetting(http, credentials, identifier),
  },
  {
    resourceName: "webhook signing key",
    clearedVariables: [SIGNING_VARIABLES.keyId, SIGNING_VARIABLES.secret],
    printIdentifier: true,
    credential: "api-key",
    remove: (http, credentials, identifier) => deleteSharedKey(http, credentials, identifier),
  },
  {
    resourceName: "API key",
    clearedVariables: [RESOURCE_VARIABLES.apiKey, RESOURCE_VARIABLES.apiSecret],
    printIdentifier: false,
    credential: "auth-token",
    remove: (http, credentials, identifier, accountSid) => deleteApiKey(http, credentials, accountSid, identifier),
  },
];

const identifierOf = (deletion: Deletion, environment: EnvironmentValues): string =>
  environment[deletion.clearedVariables[0] ?? ""] ?? "";

const describeDeletion = (deletion: Deletion, environment: EnvironmentValues): string =>
  deletion.printIdentifier
    ? `${deletion.resourceName} ${identifierOf(deletion, environment)}`
    : `${deletion.resourceName} saved in .env`;

export type DestroyDependencies = {
  store: EnvironmentStore;
  http: HttpFunction;
  write: (line: string) => void;
  processEnvironment: Readonly<Record<string, string | undefined>>;
  confirm: (question: string) => Promise<boolean>;
  /** How long to wait for the signing rule's deletion. Defaults to DEFAULT_POLL_OPTIONS. */
  pollOptions?: PollOptions;
};

/** Runs the teardown and returns the exit code. */
export const runDestroy = async (argumentList: readonly string[], dependencies: DestroyDependencies): Promise<number> => {
  const { store, write, processEnvironment } = dependencies;
  const logger = createLogger(write, () => secretValues(parseEnvironment(store.read())));

  const parsed = parseDestroyArguments(argumentList);
  if (!parsed.ok) {
    logger.error(parsed.message);
    logger.error(DESTROY_USAGE);
    return 2;
  }
  if (runningInContinuousIntegration(processEnvironment)) {
    logger.error("This target needs a Twilio account and does not run in CI. Run it on your own machine.");
    return 1;
  }

  const environment = parseEnvironment(store.read());
  const pending = DELETIONS.filter((deletion) => identifierOf(deletion, environment) !== "");
  if (pending.length === 0) {
    logger.info("No Twilio resource ids are in .env. Nothing to destroy.");
    return 0;
  }

  const accountSid = environment[ACCOUNT_VARIABLES.accountSid] ?? "";
  const authToken = environment[ACCOUNT_VARIABLES.authToken] ?? "";
  if (!/^AC[0-9a-f]{32}$/.test(accountSid) || authToken === "") {
    logger.error("TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN must be set in .env to delete resources. No request was sent.");
    return 1;
  }

  logger.warn("These Twilio resources will be deleted:");
  pending.forEach((deletion) => logger.warn(`  ${describeDeletion(deletion, environment)}`));
  if (parsed.value.dryRun) {
    logger.info("Dry run. Nothing was deleted.");
    return 0;
  }
  if (!parsed.value.assumeYes && !(await dependencies.confirm("Delete them? Type y to continue: "))) {
    logger.info("Stopped. Nothing was deleted. To delete without a prompt, run make destroy-twilio YES=1.");
    return 0;
  }

  const account = accountCredentials(accountSid, authToken);
  const apiKey = environment[RESOURCE_VARIABLES.apiKey] ?? "";
  const apiSecret = environment[RESOURCE_VARIABLES.apiSecret] ?? "";
  let failures = 0;
  for (const [index, deletion] of pending.entries()) {
    const label = `${index + 1}/${pending.length} Delete the ${describeDeletion(deletion, environment)}`;
    try {
      const result = await deletion.remove(
        dependencies.http,
        deletion.credential === "auth-token" ? account : apiKeyCredentials(apiKey, apiSecret),
        identifierOf(deletion, environment),
        accountSid,
        dependencies.pollOptions ?? DEFAULT_POLL_OPTIONS,
      );
      updateEnvironment(store, Object.fromEntries(deletion.clearedVariables.map((variable) => [variable, ""])));
      logger.info(`${label}: ${result === "deleted" ? "deleted" : "already gone"}. Cleared from .env.`);
    } catch (error) {
      failures += 1;
      logger.error(`${label} failed. ${errorMessage(error)} The id stays in .env so you can run make destroy-twilio again.`);
    }
  }
  if (failures > 0) return 1;
  logger.info("Every Twilio resource that setup created is deleted.");
  return 0;
};

const askOnTerminal = async (question: string): Promise<boolean> => {
  if (!process.stdin.isTTY) return false;
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await terminal.question(question)).trim().toLowerCase() === "y";
  } finally {
    terminal.close();
  }
};

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (invokedDirectly) {
  process.exitCode = await runDestroy(process.argv.slice(2), {
    store: createFileEnvironmentStore(resolve(process.cwd(), ".env")),
    http: fetchHttp,
    write: (line) => console.log(line),
    processEnvironment: process.env,
    confirm: askOnTerminal,
  });
}
