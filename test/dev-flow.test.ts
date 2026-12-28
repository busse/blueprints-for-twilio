// The local flow: make dev passes .env (without empty values) and .dev.vars
// to wrangler dev, and make tunnel explains itself when cloudflared is
// missing. Nothing here starts wrangler, a tunnel, or the stack.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { nonEmptyEnvironmentText } from "../scripts/worker-env-file";

const repositoryRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const repositoryFile = (path: string) => readFileSync(join(repositoryRoot, path), "utf8");

describe("the .env values wrangler dev gets", () => {
  it("leave out empty values, so a wrangler.toml default such as AGENT_MODEL stands", () => {
    const { text, count } = nonEmptyEnvironmentText(
      ["# a comment", "PROJECT_NAME=demo", "AGENT_MODEL=", "TWILIO_AUTH_TOKEN=   ", 'TWILIO_WEBHOOK_SIGNING_KEY_ID="webhooks_sharedkey_00000000000000000000000000"', "", "TAC_ANALYTICS_DISABLED=true"].join("\n"),
    );
    expect(count).toBe(3);
    expect(text).toBe(
      ["PROJECT_NAME='demo'", "TWILIO_WEBHOOK_SIGNING_KEY_ID='webhooks_sharedkey_00000000000000000000000000'", "TAC_ANALYTICS_DISABLED='true'", ""].join("\n"),
    );
    expect(text).not.toContain("AGENT_MODEL");
  });

  it("keep a value with a hash or a quote whole", () => {
    expect(nonEmptyEnvironmentText("A=one#two\nB=it's\n").text).toBe("A='one#two'\nB=\"it's\"\n");
  });

  it("come from the .env.example that leaves AGENT_MODEL empty, which wrangler.toml sets", () => {
    expect(repositoryFile(".env.example")).toMatch(/^AGENT_MODEL=$/m);
    expect(repositoryFile("wrangler.toml")).toMatch(/^AGENT_MODEL = "scripted"$/m);
    expect(nonEmptyEnvironmentText(repositoryFile(".env.example")).text).not.toContain("AGENT_MODEL");
  });
});

describe("scripts/dev.sh", () => {
  const script = repositoryFile("scripts/dev.sh");

  it("passes the filtered .env and then .dev.vars, so .dev.vars wins", () => {
    expect(script).toContain('environment_files+=(--env-file "$filtered_environment")');
    expect(script).toContain('environment_files+=(--env-file "$repository_root/.dev.vars")');
    expect(script.indexOf("$filtered_environment\")")).toBeLessThan(script.indexOf(".dev.vars\")"));
    expect(script).toContain("worker-env-file.ts");
  });

  it("passes the stack's URL, anon key, and service-role key as hidden --var values read at start, so the scheduled jobs can run", () => {
    expect(script).toContain('--var SUPABASE_URL:"$SUPABASE_URL"');
    expect(script).toContain('--var SUPABASE_ANON_KEY:"$SUPABASE_ANON_KEY"');
    expect(script).toContain('--var SUPABASE_SERVICE_ROLE_KEY:"$SUPABASE_SERVICE_ROLE_KEY"');
    // The key comes from the Supabase CLI through stack-env.sh, and nothing echoes it or writes it to a file.
    expect(script).toContain('"$script_directory/stack-env.sh" bash -c');
    const activeLines = script.split("\n").filter((line) => !line.trim().startsWith("#"));
    for (const line of activeLines.filter((candidate) => candidate.includes("SERVICE_ROLE"))) {
      expect(line).not.toMatch(/echo|printf|>/);
    }
  });

  it("never turns outbound calls on, and writes wrangler's log where make run-jobs reads it", () => {
    const activeLines = script.split("\n").filter((line) => !line.trim().startsWith("#"));
    expect(activeLines.join("\n")).not.toContain("OUTBOUND_CALLS_ENABLED");
    expect(script).toContain('WRANGLER_LOG_PATH="$repository_root/.wrangler/logs/dev-${development_port}.log"');
    expect(repositoryFile(".gitignore")).toMatch(/^\.wrangler\/$/m);
  });

  it("make dev and make run-jobs use the same DEV_PORT", () => {
    const makefile = repositoryFile("Makefile");
    expect(makefile).toContain("npm run dev -- --port $(DEV_PORT)");
    expect(makefile).toContain("npm run --silent jobs:run -- --port $(DEV_PORT)");
    expect(JSON.parse(repositoryFile("package.json")).scripts["jobs:run"]).toBe("tsx scripts/run-jobs.ts");
  });
});

describe("make tunnel", () => {
  it("is listed after make dev and points at the dev port", () => {
    const makefile = repositoryFile("Makefile");
    expect(makefile).toMatch(/^tunnel: ## /m);
    expect(makefile).toMatch(/^DEV_PORT \?= 8787$/m);
    expect(repositoryFile("scripts/tunnel.sh")).toContain('cloudflared tunnel --no-autoupdate --url "http://localhost:${port}"');
  });

  it.skipIf(existsSync("/usr/bin/cloudflared") || existsSync("/bin/cloudflared"))(
    "says how to install cloudflared and exits 1 when it isn't installed",
    () => {
      let failure: { status: number | null; stderr: string } | null = null;
      try {
        execFileSync("/bin/bash", [join(repositoryRoot, "scripts/tunnel.sh")], { env: { PATH: "/usr/bin:/bin" }, stdio: "pipe" });
      } catch (error) {
        const result = error as { status: number | null; stderr: Buffer };
        failure = { status: result.status, stderr: result.stderr.toString() };
      }
      expect(failure?.status).toBe(1);
      expect(failure?.stderr).toContain("cloudflared is not installed, so make tunnel cannot start a tunnel.");
      expect(failure?.stderr).toContain("http://localhost:8787");
    },
  );
});
