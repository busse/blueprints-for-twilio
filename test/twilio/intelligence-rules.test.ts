// The Conversation Intelligence rules setup creates, what update-webhooks
// keeps, and the script that adds or removes the real-time rule, against
// the fake. A real account's usage records showed that a rule running a
// sentiment operator on every message cost more than the rest of a call,
// so setup leaves it out unless .env asks for it.

import { describe, expect, it } from "vitest";

import type { RunDependencies } from "../../scripts/twilio/cli";
import { runIntelligenceRules, main as intelligenceRulesMain } from "../../scripts/twilio/intelligence-rules";
import {
  REALTIME_SENTIMENT_RULE_NAME,
  REALTIME_SENTIMENT_WARNING,
  SENTIMENT_OPERATOR_ID,
  SUMMARY_OPERATOR_ID,
  SUMMARY_RULE_NAME,
  buildIntelligenceConfigurationBody,
  everyMessageRuleNames,
  withRealtimeSentimentRule,
  withoutEveryMessageRules,
} from "../../scripts/twilio/resource-bodies";
import { realtimeSentimentRequested, runSetup, type SetupOptions } from "../../scripts/twilio/setup";
import {
  BROUGHT_API_KEY_SECRET,
  BROUGHT_API_KEY_SID,
  FAKE_PUBLIC_DOMAIN,
  FIRMS,
  createFakeTwilio,
  createTemporaryEnvironment,
  describeCall,
  type FakeTwilio,
} from "./fake-twilio";

const CREATE: SetupOptions = { dryRun: false, firm: null, updateWebhooksDomain: null };
const MOVED = "visitline-tests-moved.trycloudflare.com";
const BROUGHT_KEY = { TWILIO_API_KEY: BROUGHT_API_KEY_SID, TWILIO_API_SECRET: BROUGHT_API_KEY_SECRET, TWILIO_AUTH_TOKEN: "" };

const harness = (environmentPath: string, fake: FakeTwilio) => {
  const lines: string[] = [];
  const dependencies: RunDependencies = { http: fake.http, wait: fake.wait, write: (line) => lines.push(line), environmentPath, firms: FIRMS };
  return { dependencies, output: () => lines.join("\n") };
};

const account = (): FakeTwilio => {
  const fake = createFakeTwilio();
  fake.addBroughtApiKey();
  return fake;
};

/** A set-up account, with the calls so far cleared. */
const setUp = async (overrides: Record<string, string> = {}) => {
  const fake = account();
  const path = createTemporaryEnvironment({ ...BROUGHT_KEY, ...overrides });
  const run = harness(path, fake);
  expect(await runSetup(CREATE, run.dependencies)).toBe(0);
  fake.calls.length = 0;
  return { path, fake, setupOutput: run.output() };
};

const onlyConfiguration = (fake: FakeTwilio): Record<string, unknown> => {
  const [configuration] = [...fake.intelligenceConfigurations.values()];
  if (!configuration) throw new Error("no configuration");
  return configuration;
};

const rulesOf = (configuration: Record<string, unknown>) =>
  (configuration.rules as { displayName: string; operators: { id: string }[]; triggers: { on: string }[]; actions: { url: string }[] }[]);

describe("the Conversation Intelligence configuration setup creates", () => {
  it("has the end-of-conversation summary only, by default", async () => {
    const { fake, setupOutput } = await setUp();
    const rules = rulesOf(onlyConfiguration(fake));
    expect(rules.map((rule) => [rule.displayName, rule.operators[0]?.id, rule.triggers[0]?.on])).toEqual([[SUMMARY_RULE_NAME, SUMMARY_OPERATOR_ID, "CONVERSATION_END"]]);
    expect(everyMessageRuleNames(onlyConfiguration(fake))).toEqual([]);
    expect(setupOutput).not.toContain(REALTIME_SENTIMENT_WARNING);
    expect(setupOutput).toContain("a summary at the end of each conversation only");
  });

  it("adds sentiment on every message only when .env asks, and warns about its cost", async () => {
    const { fake, setupOutput } = await setUp({ TWILIO_INTELLIGENCE_REALTIME_SENTIMENT: "true" });
    const rules = rulesOf(onlyConfiguration(fake));
    expect(rules.map((rule) => [rule.displayName, rule.operators[0]?.id, rule.triggers[0]?.on])).toEqual([
      [REALTIME_SENTIMENT_RULE_NAME, SENTIMENT_OPERATOR_ID, "COMMUNICATION"],
      [SUMMARY_RULE_NAME, SUMMARY_OPERATOR_ID, "CONVERSATION_END"],
    ]);
    expect(setupOutput).toContain(`[warning] ${REALTIME_SENTIMENT_WARNING}`);
    expect(REALTIME_SENTIMENT_WARNING).toContain("81%");
    expect(REALTIME_SENTIMENT_WARNING).toContain("35 webhooks during one 65-second call");
  });

  it("reads the switch as on only for true, 1, or yes", () => {
    const valuesWith = (value: string) => new Map([["TWILIO_INTELLIGENCE_REALTIME_SENTIMENT", value]]);
    expect(["true", "TRUE", "1", "yes", " true "].map((value) => realtimeSentimentRequested(valuesWith(value)))).toEqual([true, true, true, true, true]);
    expect(["", "false", "0", "no", "on please"].map((value) => realtimeSentimentRequested(valuesWith(value)))).toEqual([false, false, false, false, false]);
    expect(realtimeSentimentRequested(new Map())).toBe(false);
  });

  it("says in the dry-run plan which rules it would create", async () => {
    const fake = account();
    const path = createTemporaryEnvironment(BROUGHT_KEY);
    const run = harness(path, fake);
    expect(await runSetup({ ...CREATE, dryRun: true }, run.dependencies)).toBe(0);
    expect(fake.calls).toEqual([]);
    expect(run.output()).toContain("Conversation Intelligence rules: a summary at the end of each conversation only");
  });
});

describe("update-webhooks", () => {
  it("keeps the summary-only configuration's one rule and moves its webhook", async () => {
    const { path, fake } = await setUp();
    expect(await runSetup({ ...CREATE, updateWebhooksDomain: MOVED }, harness(path, fake).dependencies)).toBe(0);
    const rules = rulesOf(onlyConfiguration(fake));
    expect(rules.map((rule) => rule.displayName)).toEqual([SUMMARY_RULE_NAME]);
    expect(rules[0]?.actions[0]?.url).toBe(`https://${MOVED}/intelligence-webhook`);
  });

  it("keeps a real-time rule the configuration has, moves its webhook, and warns", async () => {
    const { path, fake } = await setUp({ TWILIO_INTELLIGENCE_REALTIME_SENTIMENT: "true" });
    const run = harness(path, fake);
    expect(await runSetup({ ...CREATE, updateWebhooksDomain: MOVED }, run.dependencies)).toBe(0);
    const rules = rulesOf(onlyConfiguration(fake));
    expect(rules.map((rule) => rule.displayName)).toEqual([REALTIME_SENTIMENT_RULE_NAME, SUMMARY_RULE_NAME]);
    expect(rules.every((rule) => rule.actions[0]?.url === `https://${MOVED}/intelligence-webhook`)).toBe(true);
    expect(run.output()).toContain(`keeps its rule that run on every message: ${REALTIME_SENTIMENT_RULE_NAME}`);
  });
});

describe("adding and removing the real-time rule on a configuration that exists", () => {
  it("removes every rule that runs on every message and keeps the summary", async () => {
    const { path, fake } = await setUp({ TWILIO_INTELLIGENCE_REALTIME_SENTIMENT: "true" });
    const run = harness(path, fake);
    expect(await runIntelligenceRules({ realtimeSentiment: "off", dryRun: false }, run.dependencies)).toBe(0);
    expect(fake.calls.map(describeCall)).toEqual([
      expect.stringMatching(/^GET intelligence\.twilio\.com\/v3\/ControlPlane\/Configurations\//),
      expect.stringMatching(/^PUT intelligence\.twilio\.com\/v3\/ControlPlane\/Configurations\//),
    ]);
    expect(rulesOf(onlyConfiguration(fake)).map((rule) => rule.displayName)).toEqual([SUMMARY_RULE_NAME]);
    expect(run.output()).toContain("Real-time sentiment is off.");

    fake.calls.length = 0;
    const again = harness(path, fake);
    expect(await runIntelligenceRules({ realtimeSentiment: "off", dryRun: false }, again.dependencies)).toBe(0);
    expect(fake.calls.map((call) => call.method)).toEqual(["GET"]);
    expect(again.output()).toContain("No rule runs on every message. Nothing to change.");
  });

  it("adds the rule when asked, keeps the summary, and warns about the cost", async () => {
    const { path, fake } = await setUp();
    const run = harness(path, fake);
    expect(await runIntelligenceRules({ realtimeSentiment: "on", dryRun: false }, run.dependencies)).toBe(0);
    const rules = rulesOf(onlyConfiguration(fake));
    expect(rules.map((rule) => rule.displayName)).toEqual([REALTIME_SENTIMENT_RULE_NAME, SUMMARY_RULE_NAME]);
    expect(rules[0]?.actions[0]?.url).toBe(`https://${FAKE_PUBLIC_DOMAIN}/intelligence-webhook`);
    expect(run.output()).toContain(`[warning] ${REALTIME_SENTIMENT_WARNING}`);

    fake.calls.length = 0;
    expect(await runIntelligenceRules({ realtimeSentiment: "on", dryRun: false }, harness(path, fake).dependencies)).toBe(0);
    expect(fake.calls.map((call) => call.method)).toEqual(["GET"]);
  });

  it("prints the plan on a dry run and sends nothing", async () => {
    const { path, fake } = await setUp({ TWILIO_INTELLIGENCE_REALTIME_SENTIMENT: "true" });
    const run = harness(path, fake);
    expect(await runIntelligenceRules({ realtimeSentiment: "off", dryRun: true }, run.dependencies)).toBe(0);
    expect(fake.calls).toEqual([]);
    expect(run.output()).toContain("Plan (dry run, no Twilio API calls)");
    expect(run.output()).toContain("Remove every rule that runs on every message");
    expect(rulesOf(onlyConfiguration(fake))).toHaveLength(2);
  });

  it("refuses to run before setup has recorded a configuration, and makes no call", async () => {
    const fake = account();
    const path = createTemporaryEnvironment(BROUGHT_KEY);
    const run = harness(path, fake);
    expect(await runIntelligenceRules({ realtimeSentiment: "off", dryRun: false }, run.dependencies)).toBe(1);
    expect(fake.calls).toEqual([]);
    expect(run.output()).toContain("TWILIO_INTELLIGENCE_CONFIGURATION_ID is empty. Run make setup-twilio first.");
  });

  it("needs on or off", async () => {
    const lines: string[] = [];
    const original = console.log;
    console.log = (line: string) => lines.push(line);
    try {
      expect(await intelligenceRulesMain(["--realtime-sentiment", "maybe", "--env-file", "/nonexistent/.env"])).toBe(1);
    } finally {
      console.log = original;
    }
    expect(lines.join("\n")).toContain("Pass --realtime-sentiment on or --realtime-sentiment off");
  });
});

describe("the rule edits, as pure functions", () => {
  const url = "https://app.example.com/intelligence-webhook";
  const readBack = (body: Record<string, unknown>) => ({
    id: "intelligence_configuration_x",
    accountId: "AC0",
    version: 4,
    ...body,
    rules: (body.rules as Record<string, unknown>[]).map((rule, index) => ({ id: `rule_${index}`, context: {}, ...rule })),
  });

  it("finds a rule that runs on every message by its trigger, whatever its name", () => {
    const renamed = { displayName: "Mood", operators: [{ id: "op" }], triggers: [{ on: "COMMUNICATION" }], actions: [] };
    expect(everyMessageRuleNames({ rules: [renamed] })).toEqual(["Mood"]);
    expect(withoutEveryMessageRules(readBack({ rules: [renamed] }), url).rules).toEqual([]);
  });

  it("adds the rule once, and strips the read-only fields", () => {
    const summaryOnly = readBack(buildIntelligenceConfigurationBody("demo-intelligence", url));
    const added = withRealtimeSentimentRule(summaryOnly, url);
    expect(added).not.toHaveProperty("id");
    expect(everyMessageRuleNames(added)).toEqual([REALTIME_SENTIMENT_RULE_NAME]);
    expect(withRealtimeSentimentRule(readBack(added), url).rules).toHaveLength(2);
  });
});
