import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { parseArguments } from "../../scripts/twilio/cli";
import {
  applyEnvironmentUpdates,
  parseEnvironmentText,
  updateEnvironmentFile,
} from "../../scripts/twilio/env-file";
import { FIRM_SLUGS, phoneNumberKey, memoryStoreKey, conversationConfigurationKey } from "../../scripts/twilio/firms";
import { REDACTED, redact } from "../../scripts/twilio/output";
import {
  buildConversationConfigurationBody,
  describeVoiceStatusTimeouts,
  mergeConversationConfiguration,
  mergeIntelligenceConfiguration,
  voiceClosesAtCallEnd,
} from "../../scripts/twilio/resource-bodies";
import { buildScenario } from "../../src/seed/scenario";

const repositoryRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

const repositoryFile = (path: string): string => readFileSync(join(repositoryRoot, path), "utf8");

describe("env-file", () => {
  it("updates a key in place and keeps comments, blank lines, and order", () => {
    const text = "# first\nA=1\n\n# second\nB=2\nC=3\n";
    expect(applyEnvironmentUpdates(text, { B: "two" })).toBe("# first\nA=1\n\n# second\nB=two\nC=3\n");
  });

  it("appends a missing key at the end", () => {
    expect(applyEnvironmentUpdates("A=1\n", { D: "4" })).toBe("A=1\nD=4\n");
    expect(applyEnvironmentUpdates("", { D: "4" })).toBe("D=4\n");
  });

  it("leaves a commented-out key alone", () => {
    expect(applyEnvironmentUpdates("# A=old\n", { A: "new" })).toBe("# A=old\nA=new\n");
  });

  it("parses quotes and ignores comments", () => {
    const values = parseEnvironmentText('A="x y"\n# B=2\nC=\nexport D=4\n');
    expect(Array.from(values)).toEqual([
      ["A", "x y"],
      ["C", ""],
      ["D", "4"],
    ]);
  });

  it("writes atomically at mode 600 and refuses line breaks", () => {
    const path = join(mkdtempSync(join(tmpdir(), "env-file-test-")), ".env");
    writeFileSync(path, "A=1\n", { mode: 0o644 });
    updateEnvironmentFile(path, { A: "2" });
    expect(readFileSync(path, "utf8")).toBe("A=2\n");
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(() => updateEnvironmentFile(path, { A: "x\nB=evil" })).toThrow(/line break/);
    expect(readFileSync(path, "utf8")).toBe("A=2\n");
  });
});

describe("redact", () => {
  it("masks known secrets, 32-character tokens, and Authorization values", () => {
    const token = "abcdef0123456789abcdef0123456789";
    const text = `token ${token} header Basic QUMwMDA6c2VjcmV0 known hunter22 url https://user:pass@example.com`;
    const result = redact(text, ["hunter22"]);
    expect(result).not.toContain(token);
    expect(result).not.toContain("QUMwMDA6c2VjcmV0");
    expect(result).not.toContain("hunter22");
    expect(result).not.toContain("user:pass");
    expect(result.split(REDACTED).length - 1).toBe(4);
  });

  it("keeps resource ids readable", () => {
    const ids = `AC${"0".repeat(32)} SK${"1".repeat(32)} mem_store_01abcdefghjkmnpqrstvwxyz00`;
    expect(redact(ids, [])).toBe(ids);
  });
});

describe("parseArguments", () => {
  it("reads flags, options, and inline values, and reports unknown arguments", () => {
    const parsed = parseArguments(
      ["--dry-run", "--firm", "corrowind", "--update-webhooks=app.example.com", "--nope"],
      ["--dry-run"],
      ["--firm", "--update-webhooks"],
    );
    expect(parsed.flags.has("--dry-run")).toBe(true);
    expect(parsed.options.get("--firm")).toBe("corrowind");
    expect(parsed.options.get("--update-webhooks")).toBe("app.example.com");
    expect(parsed.problems).toEqual(['Unknown argument "--nope".']);
  });

  it("reports an option without a value", () => {
    expect(parseArguments(["--firm"], [], ["--firm"]).problems).toEqual(["--firm needs a value."]);
  });
});

describe("mergeConversationConfiguration", () => {
  const current = {
    id: "conv_configuration_x",
    version: 4,
    createdAt: "2026-01-01T00:00:00Z",
    displayName: "demo-corrowind-orch",
    memoryStoreId: "mem_store_x",
    statusCallbacks: [{ url: "https://old.example.com/webhook", method: "POST" }],
    channelSettings: {
      SMS: {
        statusTimeouts: { inactive: 2, closed: 3 },
        captureRules: [
          { from: "*", to: "+15555550104" },
          { from: "+15555550104", to: "*" },
        ],
      },
    },
  };

  it("replaces the status callback, keeps other fields, and strips read-only fields", () => {
    const merged = mergeConversationConfiguration(current, {
      statusCallbackUrl: "https://app.example.com/webhook",
      phoneNumber: "+15555550104",
    });
    expect(merged.statusCallbacks).toEqual([{ url: "https://app.example.com/webhook", method: "POST" }]);
    expect(merged.memoryStoreId).toBe("mem_store_x");
    expect(merged).not.toHaveProperty("id");
    expect(merged).not.toHaveProperty("version");
    expect(merged).not.toHaveProperty("createdAt");
    const channels = merged.channelSettings as Record<string, { captureRules: unknown[]; statusTimeouts?: unknown }>;
    expect(channels.SMS?.captureRules).toHaveLength(2);
    expect(channels.SMS?.statusTimeouts).toEqual({ inactive: 2, closed: 3 });
    expect(channels.RCS?.captureRules).toHaveLength(2);
    expect(channels.VOICE?.captureRules).toEqual([
      { from: "*", to: "+15555550104", metadata: { callType: "PSTN" } },
    ]);
  });

  it("is stable when applied twice", () => {
    const options = { statusCallbackUrl: "https://app.example.com/webhook", phoneNumber: "+15555550104" };
    const once = mergeConversationConfiguration(current, options);
    expect(mergeConversationConfiguration(once, options)).toEqual(once);
  });

  it("does not modify its input", () => {
    const snapshot = JSON.stringify(current);
    mergeConversationConfiguration(current, {
      statusCallbackUrl: "https://app.example.com/webhook",
      phoneNumber: "+15555550199",
    });
    expect(JSON.stringify(current)).toBe(snapshot);
  });
});

describe("voice conversations close when the call ends", () => {
  const created = buildConversationConfigurationBody({
    displayName: "demo-harbor-ridge-orch",
    memoryStoreId: "mem_store_x",
    intelligenceConfigurationId: "intelligence_configuration_x",
    phoneNumber: "+15555550101",
    statusCallbackUrl: "https://app.example.com/webhook",
  });
  /** A configuration made before this change, with the callback window on voice. */
  const callbackWindow = {
    id: "conv_configuration_x",
    displayName: "demo-harbor-ridge-orch",
    channelSettings: {
      VOICE: { statusTimeouts: { inactive: 5, closed: 30 }, captureRules: [{ from: "*", to: "+15555550101", metadata: { callType: "PSTN" } }] },
      SMS: { statusTimeouts: { inactive: 2, closed: 3 }, captureRules: [] },
      RCS: { statusTimeouts: { inactive: 10, closed: 15 }, captureRules: [] },
    },
  };
  const channelsOf = (configuration: Record<string, unknown>) =>
    configuration.channelSettings as Record<string, { statusTimeouts?: unknown; captureRules?: unknown[] }>;

  it("creates a configuration whose voice timeouts are null and whose text timeouts are kept", () => {
    const channels = channelsOf(created);
    expect(channels.VOICE).toHaveProperty("statusTimeouts", null);
    expect(channels.SMS?.statusTimeouts).toEqual({ inactive: 2, closed: 3 });
    expect(channels.RCS?.statusTimeouts).toEqual({ inactive: 10, closed: 15 });
    // Null is sent as null in the JSON body, never dropped.
    expect(JSON.stringify(created)).toContain('"VOICE":{"statusTimeouts":null');
    expect(voiceClosesAtCallEnd(created)).toBe(true);
  });

  it("brings an existing configuration from the callback window to null, keeping its capture rules and text timeouts", () => {
    for (const phoneNumber of ["+15555550101", null]) {
      const options = { statusCallbackUrl: "https://app.example.com/webhook", phoneNumber };
      const merged = mergeConversationConfiguration(callbackWindow, options);
      const channels = channelsOf(merged);
      expect(channels.VOICE).toHaveProperty("statusTimeouts", null);
      expect(channels.VOICE?.captureRules).toEqual(callbackWindow.channelSettings.VOICE.captureRules);
      expect(channels.SMS?.statusTimeouts).toEqual({ inactive: 2, closed: 3 });
      expect(channels.RCS?.statusTimeouts).toEqual({ inactive: 10, closed: 15 });
      expect(voiceClosesAtCallEnd(merged)).toBe(true);
      expect(mergeConversationConfiguration(merged, options)).toEqual(merged);
    }
  });

  it("describes each voice setting it can read", () => {
    expect(describeVoiceStatusTimeouts(created)).toBe("voice conversations close when the call ends");
    expect(describeVoiceStatusTimeouts(callbackWindow)).toBe(
      "voice conversations go inactive 5 minutes and close 30 minutes after the last communication",
    );
    expect(describeVoiceStatusTimeouts({ channelSettings: { VOICE: { captureRules: [] } } })).toBe(
      "voice timeouts not set, so Twilio's default applies",
    );
    expect(voiceClosesAtCallEnd(callbackWindow)).toBe(false);
    expect(voiceClosesAtCallEnd({ channelSettings: { VOICE: {} } })).toBe(false);
  });
});

describe("mergeIntelligenceConfiguration", () => {
  it("rewrites webhook actions only and strips read-only fields", () => {
    const merged = mergeIntelligenceConfiguration(
      {
        id: "intelligence_configuration_x",
        accountId: "AC0",
        dateCreated: "x",
        dateUpdated: "x",
        version: 2,
        displayName: "demo-intelligence",
        rules: [
          {
            id: "rule_1",
            context: {},
            operators: [{ id: "op", parameters: {}, version: 1 }],
            triggers: [{ on: "COMMUNICATION", parameters: {} }],
            actions: [
              { type: "WEBHOOK", method: "POST", url: "https://old.example.com/x" },
              { type: "OTHER", url: "https://keep.example.com" },
            ],
          },
        ],
      },
      "https://app.example.com/intelligence-webhook",
    );
    expect(merged).toEqual({
      displayName: "demo-intelligence",
      rules: [
        {
          operators: [{ id: "op" }],
          triggers: [{ on: "COMMUNICATION" }],
          actions: [
            { type: "WEBHOOK", method: "POST", url: "https://app.example.com/intelligence-webhook" },
            { type: "OTHER", url: "https://keep.example.com" },
          ],
        },
      ],
    });
  });
});

describe(".env.example", () => {
  const example = repositoryFile(".env.example");
  const values = parseEnvironmentText(example);

  it("has a phone number, store, and configuration key for every firm", () => {
    for (const slug of FIRM_SLUGS) {
      for (const key of [phoneNumberKey(slug), memoryStoreKey(slug), conversationConfigurationKey(slug)]) {
        expect(values.get(key), key).toBe("");
      }
    }
  });

  it("covers every seeded firm", () => {
    for (const firm of buildScenario().firms) expect(FIRM_SLUGS).toContain(firm.slug);
  });

  it("is empty apart from the neutral project name and the telemetry switch", () => {
    const filled = Array.from(values).filter(([, value]) => value !== "");
    expect(filled).toEqual([
      ["PROJECT_NAME", "demo"],
      ["TAC_ANALYTICS_DISABLED", "true"],
    ]);
  });

  it("puts sections in order", () => {
    const sections = Array.from(example.matchAll(/^# Section (\d):/gm), (match) => match[1]);
    expect(sections).toEqual(["1", "2", "3", "4"]);
  });
});

describe("Makefile", () => {
  const makefile = repositoryFile("Makefile");
  const targets = Array.from(makefile.matchAll(/^([a-z][a-z-]*):.*?## (.+)$/gm), (match) => match[1]);

  it("documents every required target in workflow order", () => {
    expect(targets).toEqual([
      "help",
      "setup-environment",
      "setup-twilio",
      "setup",
      "dev",
      "run-jobs",
      "tunnel",
      "db-start-direct",
      "db-stop-direct",
      "migrate",
      "seed",
      "demo-reset",
      "test",
      "test-stack",
      "test-db-start",
      "test-db-stop",
      "check",
      "twilio-status",
      "update-webhooks",
      "intelligence-rules",
      "supervision-operators",
      "prove-tenant-memory",
      "usage-report",
      "destroy-twilio",
      "destroy",
    ]);
  });

  it("declares every target phony", () => {
    const phony = /^\.PHONY:(.*)$/m.exec(makefile)?.[1]?.trim().split(/\s+/) ?? [];
    expect([...phony].sort()).toEqual([...targets].sort());
  });
});

describe(".gitignore", () => {
  it("ignores .env and keeps .env.example", () => {
    const lines = repositoryFile(".gitignore").split("\n");
    expect(lines).toContain(".env");
    expect(lines).toContain("!.env.example");
  });
});
