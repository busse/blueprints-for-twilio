// The deploy plan: every secret and variable a hosted deploy needs, the
// check that fails closed when one is missing, and what Wrangler is handed.
// Every value here is a dummy. Nothing is deployed.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  authSettingsProblems,
  checkDeployEnvironment,
  demoFirmOf,
  OPTIONAL_VARIABLES,
  REQUIRED_SECRETS,
  REQUIRED_VARIABLES,
  workerSecrets,
  workerVariables,
  wranglerDeployArguments,
} from "../../scripts/deploy/plan";

const repositoryRoot = join(dirname(fileURLToPath(import.meta.url)), "../..");
const read = (path: string) => readFileSync(join(repositoryRoot, path), "utf8");

/** A stand-in for the random password deploy.ts generates. */
const AGENT_PASSWORD = "dummy-random-agent-password-0123456789abcdef";

const COMPLETE: Readonly<Record<string, string>> = {
  CLOUDFLARE_API_TOKEN: "dummy-cloudflare-token",
  CLOUDFLARE_ACCOUNT_ID: "dummy-account",
  SUPABASE_DB_URL: "postgresql://dummy@127.0.0.1:9/postgres",
  SUPABASE_SERVICE_ROLE_KEY: "dummy-service-role-key",
  PASSKEY_VERIFIER_KEY: "dummy-passkey-verifier-key-of-enough-length",
  TWILIO_API_SECRET: "dummy-api-secret",
  TWILIO_WEBHOOK_SIGNING_SECRET: "dummy-signing-secret",
  DEMO_HOSTNAME: "demo.example.com",
  DEMO_FIRM: "harbor-ridge",
  DEMO_PHONE_NUMBER: "+15555550101",
  DEMO_CONVERSATION_CONFIGURATION_ID: "conv_configuration_dummy",
  SUPABASE_URL: "https://dummy.example.com",
  SUPABASE_ANON_KEY: "dummy-anon-key",
  TWILIO_ACCOUNT_SID: `AC${"0".repeat(32)}`,
  TWILIO_API_KEY: `SK${"0".repeat(32)}`,
  TWILIO_WEBHOOK_SIGNING_KEY_ID: "webhooks_sharedkey_dummy",
  GITHUB_SHA: "0123456789abcdef0123",
};

describe("the deploy check", () => {
  it("passes with every required value", () => {
    expect(checkDeployEnvironment(COMPLETE)).toEqual({ missing: [], problems: [] });
  });

  it.each([...REQUIRED_SECRETS, ...REQUIRED_VARIABLES])("fails closed without %s, and names it", (name) => {
    const { missing } = checkDeployEnvironment({ ...COMPLETE, [name]: "  " });
    expect(missing).toEqual([name]);
  });

  it("needs the model key only with the anthropic model", () => {
    expect(checkDeployEnvironment({ ...COMPLETE, AGENT_MODEL: "anthropic" }).missing).toEqual(["ANTHROPIC_API_KEY"]);
    expect(checkDeployEnvironment({ ...COMPLETE, AGENT_MODEL: "scripted" }).missing).toEqual([]);
  });

  it("names malformed values without printing them", () => {
    const { problems } = checkDeployEnvironment({
      ...COMPLETE,
      DEMO_HOSTNAME: "https://Demo.example.com/",
      DEMO_FIRM: "no-such-firm",
      DEMO_PHONE_NUMBER: "555-0101",
      SUPABASE_URL: "http://dummy.example.com",
      TWILIO_ACCOUNT_SID: "not-a-sid",
      TWILIO_API_KEY: "not-a-key",
      AGENT_MODEL: "other",
      DEMO_CALLS_PER_DAY: "fifty",
    });
    expect(problems).toHaveLength(8);
    expect(problems.join("\n")).not.toContain("555-0101");
    expect(problems.join("\n")).not.toContain("not-a-key");
  });
});

describe("what Wrangler is handed", () => {
  it("always turns the demo line on, and maps the demo firm's values to its per-firm names", () => {
    const variables = workerVariables(COMPLETE);
    expect(variables).toMatchObject({
      DEMO_LINE: "true",
      TAC_ANALYTICS_DISABLED: "true",
      AGENT_MODEL: "scripted",
      APP_ORIGIN: "https://demo.example.com",
      TWILIO_VOICE_PUBLIC_DOMAIN: "demo.example.com",
      TWILIO_PHONE_NUMBER_HARBOR_RIDGE: "+15555550101",
      TWILIO_CONVERSATION_CONFIGURATION_ID_HARBOR_RIDGE: "conv_configuration_dummy",
      AGENT_ACCOUNT_EMAIL_HARBOR_RIDGE: "assistant@harbor-ridge.example",
      APP_BUILD_ID: "0123456789ab",
    });
    expect(variables).not.toHaveProperty("OUTBOUND_CALLS_ENABLED");
    expect(variables).not.toHaveProperty("DEMO_CALLS_PER_DAY");
  });

  it("passes a limit or the kill switch only when it's set", () => {
    const variables = workerVariables({ ...COMPLETE, DEMO_LINE_CLOSED: "true", DEMO_CALLS_PER_DAY: "20" });
    expect(variables).toMatchObject({ DEMO_LINE_CLOSED: "true", DEMO_CALLS_PER_DAY: "20" });
  });

  it("keeps every secret out of the variables and out of the command line", () => {
    const secrets = workerSecrets(COMPLETE, AGENT_PASSWORD);
    expect(Object.keys(secrets).sort()).toEqual(
      ["AGENT_ACCOUNT_PASSWORD_HARBOR_RIDGE", "PASSKEY_VERIFIER_KEY", "SUPABASE_SERVICE_ROLE_KEY", "TWILIO_API_SECRET", "TWILIO_WEBHOOK_SIGNING_SECRET"].sort(),
    );
    const commandLine = wranglerDeployArguments(COMPLETE, "/tmp/secrets.json").join(" ");
    for (const secret of Object.values(secrets)) expect(commandLine).not.toContain(secret);
    expect(commandLine).not.toContain(COMPLETE["CLOUDFLARE_API_TOKEN"]);
    expect(commandLine).toContain("--domain demo.example.com");
    expect(commandLine).toContain("--secrets-file /tmp/secrets.json");
    expect(commandLine).toContain("--var DEMO_LINE:true");
  });

  it("adds the model key only with the anthropic model", () => {
    expect(workerSecrets({ ...COMPLETE, AGENT_MODEL: "anthropic", ANTHROPIC_API_KEY: "dummy-model-key" }, AGENT_PASSWORD)).toHaveProperty("ANTHROPIC_API_KEY");
    expect(workerSecrets(COMPLETE, AGENT_PASSWORD)).not.toHaveProperty("ANTHROPIC_API_KEY");
  });

  it("hands the Worker the password this deploy generated, never the published one", () => {
    expect(workerSecrets(COMPLETE, AGENT_PASSWORD)["AGENT_ACCOUNT_PASSWORD_HARBOR_RIDGE"]).toBe(AGENT_PASSWORD);
    const published = demoFirmOf("harbor-ridge")?.publishedAgentPassword ?? "";
    expect(published).toBe("seed-harbor-ridge-assistant");
    expect(() => workerSecrets(COMPLETE, published)).toThrow(/not a random one/);
    expect(() => workerSecrets(COMPLETE, "short")).toThrow(/not a random one/);
  });
});

describe("the hosted project's auth settings", () => {
  it("pass with sign-ups and anonymous sign-ins off", () => {
    expect(authSettingsProblems({ disable_signup: true, external: { anonymous_users: false, email: true } })).toEqual([]);
  });

  it("fail closed when sign-ups are on, anonymous sign-ins are on, or the settings can't be read", () => {
    expect(authSettingsProblems({ disable_signup: false, external: { anonymous_users: false } })).toHaveLength(1);
    expect(authSettingsProblems({ disable_signup: true, external: { anonymous_users: true } })).toHaveLength(1);
    expect(authSettingsProblems({ disable_signup: true })).toHaveLength(1);
    expect(authSettingsProblems(null)).toEqual(["the auth settings could not be read"]);
  });
});

describe("the deploy workflow", () => {
  const workflow = read(".github/workflows/deploy.yml");

  it("runs on manual dispatch only", () => {
    const trigger = workflow.split(/^on:\n/m)[1]?.split(/^\S/m)[0] ?? "";
    expect(trigger).toMatch(/^ {2}workflow_dispatch:/m);
    expect(trigger).not.toMatch(/^ {2}(push|pull_request|schedule|workflow_run|repository_dispatch):/m);
  });

  it("guards its one job with the repository and DEPLOY_ENABLED", () => {
    const jobsSection = workflow.split(/^jobs:\n/m)[1] ?? "";
    expect(Array.from(jobsSection.matchAll(/^ {2}([a-z-]+):\n/gm), (match) => match[1])).toEqual(["deploy"]);
    expect(jobsSection).toContain("    if: github.repository == 'busse/blueprints-for-twilio' && vars.DEPLOY_ENABLED == 'true'\n");
  });

  it("checks every value before it changes anything", () => {
    const check = workflow.indexOf("scripts/deploy/deploy.ts check");
    expect(check).toBeGreaterThan(0);
    for (const step of ["supabase db push", "scripts/deploy/deploy.ts deploy"]) {
      expect(workflow.indexOf(step), step).toBeGreaterThan(check);
    }
  });

  it("gives secrets to the steps that use them, and none to the job or to installs and tests", () => {
    const [beforeSteps = "", steps = ""] = workflow.split(/^ {4}steps:\n/m);
    expect(beforeSteps).not.toContain("secrets.");
    const withSecrets = steps.split(/^ {6}- /m).filter((step) => step.includes("secrets."));
    expect(withSecrets.map((step) => /run: (.+)/.exec(step)?.[1])).toEqual([
      "npx tsx scripts/deploy/deploy.ts check",
      'supabase db push --db-url "$SUPABASE_DB_URL"',
      "npx tsx scripts/deploy/deploy.ts deploy",
    ]);
  });

  it("deploys the Worker before it seeds, in one step, so the new agent password never leaves the process", () => {
    expect(workflow).not.toContain("seed-hosted.ts");
    expect(workflow).toContain("RESEED: ${{ inputs.reseed }}");
    const deployScript = read("scripts/deploy/deploy.ts");
    expect(deployScript.indexOf("execFileSync(\"npx\", [\"wrangler\"")).toBeGreaterThan(0);
    expect(deployScript.indexOf("execFileSync(\"npx\", [\"wrangler\"")).toBeLessThan(deployScript.indexOf("await seedHostedDatabase("));
    expect(deployScript).not.toMatch(/console\.(log|error)\([^)]*agentPassword/);
  });

  it("reads every name the plan needs, and names no environment", () => {
    for (const name of [...REQUIRED_SECRETS, "ANTHROPIC_API_KEY"]) expect(workflow).toContain(`${name}: \${{ secrets.${name} }}`);
    for (const name of [...REQUIRED_VARIABLES, ...OPTIONAL_VARIABLES]) expect(workflow).toContain(`${name}: \${{ vars.${name} }}`);
    expect(workflow).not.toMatch(/^\s*environment:/m);
  });

  it("is documented name by name in docs/deploying.md", () => {
    const guide = read("docs/deploying.md");
    for (const name of [...REQUIRED_SECRETS, ...REQUIRED_VARIABLES, ...OPTIONAL_VARIABLES, "DEPLOY_ENABLED", "ANTHROPIC_API_KEY"]) {
      expect(guide, name).toContain(`\`${name}\``);
    }
  });
});
