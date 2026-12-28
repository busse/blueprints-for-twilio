// Creates the two custom Twilio Conversation Intelligence language operators
// from SUPERVISION_OPERATORS in src/operators.ts, the same list the webhook
// reads results with, and sets one rule on an existing Conversation
// Intelligence configuration that runs them when a conversation ends.
//
//   make setup-operators DRY_RUN=1    print the plan and every request body, and send nothing
//   make setup-operators              create the operators and set the rule
//
// Every request uses the API key. Each operator id is written to .env as soon
// as Twilio returns it, and an operator .env already records is skipped, so a
// rerun creates nothing twice. Every other rule in the configuration is kept.
// The rule runs at CONVERSATION_END only. A rule on every message runs the
// operators on every message, which costs far more.
//
// Cut from Visitline's scripts/twilio/supervision-operators.ts. It has
// run against a fake Twilio API only (test/setup-operators.test.ts). Nobody
// has run it on a real account.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";

import { INTELLIGENCE_WEBHOOK_PATH } from "../src/intelligence-webhook";
import { operatorRequestBody, SUPERVISION_OPERATORS, type OperatorKey } from "../src/operators";

export const OPERATOR_ENV_KEYS: Readonly<Record<OperatorKey, string>> = {
  third_party: "TWILIO_SUPERVISION_OPERATOR_THIRD_PARTY",
  availability_before_rebooking: "TWILIO_SUPERVISION_OPERATOR_AVAILABILITY",
};
export const RULE_NAME = "Supervision review";
const INTELLIGENCE_HOST = "https://intelligence.twilio.com";
const REQUIRED = ["TWILIO_ACCOUNT_SID", "TWILIO_API_KEY", "TWILIO_API_SECRET", "TWILIO_INTELLIGENCE_CONFIGURATION_ID", "PUBLIC_DOMAIN"] as const;

/** The rule that runs the operators when a conversation ends and posts their results to the Worker. */
export const supervisionRule = (webhookUrl: string, operatorIds: readonly string[]) => ({
  displayName: RULE_NAME,
  operators: operatorIds.map((id) => ({ id })),
  triggers: [{ on: "CONVERSATION_END" }],
  actions: [{ type: "WEBHOOK", method: "POST", url: webhookUrl }],
});

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const without = (record: Record<string, unknown>, fields: readonly string[]) => Object.fromEntries(Object.entries(record).filter(([key]) => !fields.includes(key)));

/**
 * A configuration read back from Twilio, made writable: read-only fields
 * removed at the top and in each rule, with the supervision rule replaced
 * and every other rule kept.
 */
export const withSupervisionRule = (current: Record<string, unknown>, webhookUrl: string, operatorIds: readonly string[]): Record<string, unknown> => {
  const rules = (Array.isArray(current["rules"]) ? current["rules"] : []).filter(isRecord).filter((rule) => rule["displayName"] !== RULE_NAME);
  const writable = rules.map((rule) => ({
    ...without(rule, ["id", "context"]),
    ...(Array.isArray(rule["operators"]) ? { operators: rule["operators"].map((operator: unknown) => (isRecord(operator) ? without(operator, ["parameters", "version"]) : operator)) } : {}),
  }));
  return { ...without(current, ["id", "accountId", "dateCreated", "dateUpdated", "version"]), rules: [...writable, supervisionRule(webhookUrl, operatorIds)] };
};

export type SetupDependencies = {
  environment: Record<string, string | undefined>;
  fetch: typeof fetch;
  write: (line: string) => void;
  /** Records an operator id in .env. */
  record: (key: string, value: string) => void;
};

export const runSetupOperators = async (options: { dryRun: boolean }, dependencies: SetupDependencies): Promise<number> => {
  const { environment, write } = dependencies;
  const value = (key: string) => (environment[key] ?? "").trim();
  const domain = value("PUBLIC_DOMAIN").toLowerCase();
  const webhookUrl = `https://${domain || "<PUBLIC_DOMAIN>"}${INTELLIGENCE_WEBHOOK_PATH}`;
  const missing = REQUIRED.filter((key) => value(key) === "");

  if (options.dryRun) {
    write("Plan (dry run, no request is sent). Every request uses the API key:");
    for (const [index, definition] of SUPERVISION_OPERATORS.entries()) {
      const recorded = value(OPERATOR_ENV_KEYS[definition.key]);
      write(recorded
        ? `${index + 1}. Skip "${definition.displayName}", already recorded as ${recorded}.`
        : `${index + 1}. POST ${INTELLIGENCE_HOST}/v3/ControlPlane/Operators, then record the id as ${OPERATOR_ENV_KEYS[definition.key]}:\n${JSON.stringify(operatorRequestBody(definition), null, 2)}`);
    }
    const configuration = value("TWILIO_INTELLIGENCE_CONFIGURATION_ID") || "<TWILIO_INTELLIGENCE_CONFIGURATION_ID>";
    write(`${SUPERVISION_OPERATORS.length + 1}. GET ${INTELLIGENCE_HOST}/v3/ControlPlane/Configurations/${configuration}`);
    write(`${SUPERVISION_OPERATORS.length + 2}. PUT the same configuration with every other rule kept and this rule added:\n${JSON.stringify(supervisionRule(webhookUrl, SUPERVISION_OPERATORS.map((definition) => value(OPERATOR_ENV_KEYS[definition.key]) || `<${OPERATOR_ENV_KEYS[definition.key]}>`)), null, 2)}`);
    if (missing.length > 0) write(`A real run also needs ${missing.join(", ")} in .env.`);
    return 0;
  }
  if (environment["CI"] && environment["CI"] !== "false") {
    write("Error: make setup-operators needs a Twilio account and does not run in CI. Use DRY_RUN=1.");
    return 1;
  }
  if (missing.length > 0) {
    write(`Error: set ${missing.join(", ")} in .env first.`);
    return 1;
  }

  const authorization = `Basic ${btoa(`${value("TWILIO_API_KEY")}:${value("TWILIO_API_SECRET")}`)}`;
  const send = async (method: string, url: string, body?: unknown): Promise<Record<string, unknown>> => {
    const response = await dependencies.fetch(url, {
      method,
      headers: { authorization, accept: "application/json", ...(body ? { "content-type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const parsed = (await response.json().catch(() => ({}))) as unknown;
    if (!response.ok) throw new Error(`${method} ${new URL(url).pathname} failed with HTTP ${response.status}`);
    return isRecord(parsed) ? parsed : {};
  };
  try {
    const ids: string[] = [];
    for (const definition of SUPERVISION_OPERATORS) {
      const key = OPERATOR_ENV_KEYS[definition.key];
      const recorded = value(key);
      if (recorded) {
        write(`Operator "${definition.displayName}" is already recorded as ${recorded}. Skipping.`);
        ids.push(recorded);
        continue;
      }
      const created = await send("POST", `${INTELLIGENCE_HOST}/v3/ControlPlane/Operators`, operatorRequestBody(definition));
      if (typeof created["id"] !== "string") throw new Error("Create Operator answered without an id");
      dependencies.record(key, created["id"]);
      write(`Created operator "${definition.displayName}" as ${created["id"]}, recorded as ${key}.`);
      ids.push(created["id"]);
    }
    const url = `${INTELLIGENCE_HOST}/v3/ControlPlane/Configurations/${encodeURIComponent(value("TWILIO_INTELLIGENCE_CONFIGURATION_ID"))}`;
    await send("PUT", url, withSupervisionRule(await send("GET", url), webhookUrl, ids));
    write(`The "${RULE_NAME}" rule runs both operators when each conversation ends, and posts to ${webhookUrl}.`);
    return 0;
  } catch (failure) {
    write(`Error: ${failure instanceof Error ? failure.message : "the run stopped"}. Operators already created are recorded in .env, so the same command is safe to run again.`);
    return 1;
  }
};

/** Sets KEY=value in the file, replacing an existing line or adding one. */
const recordIn = (path: string) => (key: string, value: string) => {
  const current = existsSync(path) ? readFileSync(path, "utf8") : "";
  const line = `${key}=${value}`;
  const pattern = new RegExp(`^${key}=.*$`, "m");
  writeFileSync(path, pattern.test(current) ? current.replace(pattern, line) : `${current}${current.endsWith("\n") || current === "" ? "" : "\n"}${line}\n`);
};

if (process.argv[1]?.endsWith("setup-operators.ts")) {
  const { values } = parseArgs({ options: { "dry-run": { type: "boolean", default: false }, "env-file": { type: "string", default: ".env" } } });
  const path = values["env-file"] ?? ".env";
  if (existsSync(path)) process.loadEnvFile(path);
  runSetupOperators({ dryRun: values["dry-run"] ?? false }, { environment: process.env, fetch, write: (line) => console.log(line), record: recordIn(path) }).then(
    (code) => (process.exitCode = code),
  );
}
