// The supervision operators and their rule, against the fake Twilio API:
// the dry run sends nothing, a run creates each operator from the shared
// definitions and records its id, a rerun creates nothing twice, the rule
// runs only when a conversation ends, and every other rule is kept.

import { describe, expect, it } from "vitest";

import type { RunDependencies } from "../../scripts/twilio/cli";
import { readEnvironmentFile, valueOf } from "../../scripts/twilio/env-file";
import { SUMMARY_RULE_NAME, everyMessageRuleNames } from "../../scripts/twilio/resource-bodies";
import { runSetup, type SetupOptions } from "../../scripts/twilio/setup";
import {
  SUPERVISION_OPERATOR_ENV_KEYS,
  SUPERVISION_RULE_NAME,
  main as supervisionOperatorsMain,
  runSupervisionOperators,
  withSupervisionRule,
} from "../../scripts/twilio/supervision-operators";
import { SUPERVISION_OPERATORS } from "../../src/supervision/operators";
import { BROUGHT_API_KEY_SECRET, BROUGHT_API_KEY_SID, FIRMS, createFakeTwilio, createTemporaryEnvironment, type FakeTwilio } from "./fake-twilio";

const CREATE: SetupOptions = { dryRun: false, firm: null, updateWebhooksDomain: null };
const BROUGHT_KEY = { TWILIO_API_KEY: BROUGHT_API_KEY_SID, TWILIO_API_SECRET: BROUGHT_API_KEY_SECRET, TWILIO_AUTH_TOKEN: "" };

const harness = (environmentPath: string, fake: FakeTwilio) => {
  const lines: string[] = [];
  const dependencies: RunDependencies = { http: fake.http, wait: fake.wait, write: (line) => lines.push(line), environmentPath, firms: FIRMS };
  return { dependencies, output: () => lines.join("\n") };
};

const setUp = async () => {
  const fake = createFakeTwilio();
  fake.addBroughtApiKey();
  const path = createTemporaryEnvironment(BROUGHT_KEY);
  expect(await runSetup(CREATE, harness(path, fake).dependencies)).toBe(0);
  fake.calls.length = 0;
  return { path, fake };
};

const rulesOf = (fake: FakeTwilio) => {
  const [configuration] = [...fake.intelligenceConfigurations.values()];
  if (!configuration) throw new Error("no configuration");
  return configuration.rules as { displayName: string; operators: { id: string }[]; triggers: { on: string }[]; actions: { url: string }[] }[];
};

describe("make supervision-operators", () => {
  it("prints the plan on a dry run and sends no request", async () => {
    const { path, fake } = await setUp();
    const run = harness(path, fake);
    expect(await runSupervisionOperators({ dryRun: true }, run.dependencies)).toBe(0);
    expect(fake.calls).toEqual([]);
    for (const definition of SUPERVISION_OPERATORS) expect(run.output()).toContain(`Create the operator "${definition.displayName}"`);
    expect(run.output()).toContain(`"${SUPERVISION_RULE_NAME}" rule`);
    for (const key of Object.values(SUPERVISION_OPERATOR_ENV_KEYS)) expect(valueOf(readEnvironmentFile(path), key)).toBe("");
  });

  it("creates each operator from the shared definitions, records its id, and adds one end-of-conversation rule", async () => {
    const { path, fake } = await setUp();
    expect(await runSupervisionOperators({ dryRun: false }, harness(path, fake).dependencies)).toBe(0);
    expect([...fake.operators.values()].map((body) => body.displayName)).toEqual(SUPERVISION_OPERATORS.map((definition) => definition.displayName));
    for (const body of fake.operators.values()) {
      expect(body.outputFormat).toBe("JSON");
      expect(Object.keys(body).sort()).toEqual(["description", "displayName", "outputFormat", "outputSchema", "prompt"]);
    }
    const values = readEnvironmentFile(path);
    const ids = SUPERVISION_OPERATORS.map((definition) => valueOf(values, SUPERVISION_OPERATOR_ENV_KEYS[definition.key]));
    for (const id of ids) expect(id).toMatch(/^intelligence_operator_[0-7][0-9a-z]{25}$/);

    const rules = rulesOf(fake);
    expect(rules.map((rule) => rule.displayName)).toEqual([SUMMARY_RULE_NAME, SUPERVISION_RULE_NAME]);
    const rule = rules.find((candidate) => candidate.displayName === SUPERVISION_RULE_NAME)!;
    expect(rule.operators.map((operator) => operator.id)).toEqual(ids);
    expect(rule.triggers).toEqual([{ on: "CONVERSATION_END" }]);
    expect(rule.actions[0]?.url).toMatch(/^https:\/\/[^/]+\/intelligence-webhook$/);
    expect(everyMessageRuleNames({ rules })).toEqual([]);
  });

  it("creates nothing twice on a rerun and keeps a single supervision rule", async () => {
    const { path, fake } = await setUp();
    expect(await runSupervisionOperators({ dryRun: false }, harness(path, fake).dependencies)).toBe(0);
    const created = fake.operators.size;
    expect(await runSupervisionOperators({ dryRun: false }, harness(path, fake).dependencies)).toBe(0);
    expect(fake.operators.size).toBe(created);
    expect(rulesOf(fake).filter((rule) => rule.displayName === SUPERVISION_RULE_NAME)).toHaveLength(1);
  });

  it("stops with a list of problems before any request when the configuration is missing", async () => {
    const fake = createFakeTwilio();
    fake.addBroughtApiKey();
    const path = createTemporaryEnvironment(BROUGHT_KEY);
    const run = harness(path, fake);
    expect(await runSupervisionOperators({ dryRun: false }, run.dependencies)).toBe(1);
    expect(fake.calls).toEqual([]);
    expect(run.output()).toContain("TWILIO_INTELLIGENCE_CONFIGURATION_ID is empty");
  });

  it("refuses an unknown argument", async () => {
    expect(await supervisionOperatorsMain(["--realtime"])).toBe(1);
  });

  it("replaces an existing supervision rule and keeps the others when merging", () => {
    const current = {
      id: "intelligence_configuration_x",
      rules: [
        { id: "rule_1", displayName: SUMMARY_RULE_NAME, operators: [{ id: "a" }], triggers: [{ on: "CONVERSATION_END" }], actions: [{ type: "WEBHOOK", url: "https://old.example.com/x" }] },
        { id: "rule_2", displayName: SUPERVISION_RULE_NAME, operators: [{ id: "old" }], triggers: [{ on: "CONVERSATION_END" }], actions: [] },
      ],
    };
    const merged = withSupervisionRule(current, "https://new.example.com/intelligence-webhook", ["one", "two"]);
    const rules = merged.rules as { displayName: string; operators: { id: string }[] }[];
    expect(rules.map((rule) => rule.displayName)).toEqual([SUMMARY_RULE_NAME, SUPERVISION_RULE_NAME]);
    expect(rules[1]?.operators).toEqual([{ id: "one" }, { id: "two" }]);
    expect(merged.id).toBeUndefined();
  });
});
