// The terms gate, the public webhook host, and how Twilio error text is
// shortened. The fake answers the way a real account did on December 10,
// 2026, and nothing here opens a socket.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import type { RunDependencies } from "../../scripts/twilio/cli";
import { MISSING_DOMAIN_PROBLEM, checkPublicDomain } from "../../scripts/twilio/configuration";
import { readEnvironmentFile } from "../../scripts/twilio/env-file";
import { ELLIPSIS, REDACTED, shortenText } from "../../scripts/twilio/output";
import { SETUP_PREREQUISITES, runSetup, type SetupOptions } from "../../scripts/twilio/setup";
import { runStatus } from "../../scripts/twilio/status";
import {
  MAXIMUM_ERROR_DETAIL_LENGTH,
  WEBHOOK_URL_REJECTED_HINT,
  errorDetailOf,
  isTermsNotAcceptedResponse,
} from "../../scripts/twilio/twilio-api";
import {
  BROUGHT_API_KEY_SECRET,
  BROUGHT_API_KEY_SID,
  FAKE_AUTH_TOKEN,
  FAKE_PUBLIC_DOMAIN,
  FIRMS,
  TERMS_NOT_ACCEPTED_MESSAGE,
  type FakeTwilio,
  carriesAuthToken,
  createFakeTwilio,
  createTemporaryEnvironment,
  describeCall,
  isCreateCall,
} from "./fake-twilio";

const CREATE: SetupOptions = { dryRun: false, firm: null, updateWebhooksDomain: null };

const BROUGHT_KEY = { TWILIO_API_KEY: BROUGHT_API_KEY_SID, TWILIO_API_SECRET: BROUGHT_API_KEY_SECRET };

const harness = (environmentPath: string, fake: FakeTwilio = createFakeTwilio()) => {
  const lines: string[] = [];
  const dependencies: RunDependencies = {
    http: fake.http,
    wait: fake.wait,
    write: (line) => lines.push(line),
    environmentPath,
    firms: FIRMS,
  };
  return { fake, lines, dependencies, output: () => lines.join("\n") };
};

const createSteps = (fake: FakeTwilio): string[] => fake.calls.filter(isCreateCall).map(describeCall);

const EXPECTED_TERMS_MESSAGE =
  "[error] Create Conversation Intelligence configuration failed with HTTP 401 because this Twilio account has not accepted the Predictive and Generative AI/ML Features Addendum. " +
  "This is not a rejected credential, so the auth token was not tried. " +
  "To accept the addendum, open the Twilio Console and go to Orchestration, then Conversation Intelligence, then Intelligence configurations. " +
  'On the "AI/ML Features" page, select the checkbox, then select Save. ' +
  "The services can take a few moments to become available after you save. Then run the same command again.";

describe("the terms gate", () => {
  it("stops at the first gated create with a message that says how to accept the addendum", async () => {
    const path = createTemporaryEnvironment();
    const fake = createFakeTwilio();
    fake.termsAccepted = false;
    const run = harness(path, fake);

    expect(await runSetup(CREATE, run.dependencies)).toBe(1);

    expect(run.lines).toContain(EXPECTED_TERMS_MESSAGE);
    expect(run.output()).not.toContain("--allow-auth-token-fallback");
    expect(run.output()).not.toContain("Retrying this call");
    expect(run.output()).not.toContain("Fix the problem and run make setup-twilio again");
    // The fake doesn't gate the Webhooks configuration API behind the
    // addendum. Whether Twilio does is unconfirmed.
    expect(createSteps(fake)).toEqual([
      `POST api.twilio.com/2010-04-01/Accounts/AC${"0".repeat(32)}/Keys.json`,
      "POST webhooks.twilio.com/v1/Webhooks/SharedKeys",
      "POST webhooks.twilio.com/v1/Webhooks/Settings",
      "POST webhooks.twilio.com/v1/Webhooks/Rules",
      "POST intelligence.twilio.com/v3/ControlPlane/Configurations",
    ]);
    expect(readEnvironmentFile(path).get("TWILIO_API_KEY")).toMatch(/^SK/);
    expect(readEnvironmentFile(path).get("TWILIO_INTELLIGENCE_CONFIGURATION_ID")).toBe("");
  });

  it.each([401, 403])("never retries with the auth token on HTTP %i, even with the fallback flag set", async (status) => {
    const path = createTemporaryEnvironment(BROUGHT_KEY);
    const fake = createFakeTwilio();
    fake.addBroughtApiKey();
    fake.setOverride((call) =>
      call.url.includes("intelligence.twilio.com")
        ? { status, body: { message: "terms of service NOT accepted for this account" } }
        : undefined,
    );
    const run = harness(path, fake);

    expect(await runSetup({ ...CREATE, allowAuthTokenFallback: true }, run.dependencies)).toBe(1);

    expect(fake.calls.filter(carriesAuthToken)).toEqual([]);
    expect(fake.calls.filter((call) => call.url.includes("intelligence.twilio.com"))).toHaveLength(1);
    expect(run.output()).not.toContain("Retrying this call with the auth token");
    expect(run.output()).toContain(`failed with HTTP ${status} because this Twilio account has not accepted`);
    expect(run.output()).not.toContain(BROUGHT_API_KEY_SECRET);
  });

  it("continues from the gated step on a rerun once the account accepts", async () => {
    const path = createTemporaryEnvironment();
    const fake = createFakeTwilio();
    fake.termsAccepted = false;
    expect(await runSetup(CREATE, harness(path, fake).dependencies)).toBe(1);

    fake.termsAccepted = true;
    fake.calls.length = 0;
    const rerun = harness(path, fake);
    expect(await runSetup(CREATE, rerun.dependencies)).toBe(0);

    expect(createSteps(fake)).toEqual([
      "POST intelligence.twilio.com/v3/ControlPlane/Configurations",
      ...FIRMS.flatMap(() => [
        "POST memory.twilio.com/v1/ControlPlane/Stores",
        "POST conversations.twilio.com/v2/ControlPlane/Configurations",
      ]),
    ]);
    expect(fake.apiKeys.size).toBe(1);
    expect(rerun.output()).toContain("The API key is already set in .env");
  });

  it("gives status the same message and no fallback", async () => {
    const path = createTemporaryEnvironment(BROUGHT_KEY);
    const fake = createFakeTwilio();
    fake.addBroughtApiKey();
    await runSetup(CREATE, harness(path, fake).dependencies);
    fake.termsAccepted = false;
    fake.calls.length = 0;
    const run = harness(path, fake);

    expect(await runStatus(run.dependencies, { allowAuthTokenFallback: true })).toBe(1);

    expect(fake.calls.filter(carriesAuthToken)).toEqual([]);
    expect(run.output()).toContain("has not accepted the Predictive and Generative AI/ML Features Addendum");
    expect(run.output()).not.toContain("Retrying this call");
  });

  it("matches the message loosely and only on HTTP 401 or 403", () => {
    expect(isTermsNotAcceptedResponse(401, TERMS_NOT_ACCEPTED_MESSAGE)).toBe(true);
    expect(isTermsNotAcceptedResponse(403, "TERMS OF SERVICE HAVE NOT BEEN ACCEPTED")).toBe(true);
    expect(isTermsNotAcceptedResponse(401, "Accept the required terms before using this endpoint")).toBe(true);
    expect(isTermsNotAcceptedResponse(401, "Authenticate")).toBe(false);
    expect(isTermsNotAcceptedResponse(400, TERMS_NOT_ACCEPTED_MESSAGE)).toBe(false);
    expect(isTermsNotAcceptedResponse(403, "Forbidden")).toBe(false);
  });

  it("still offers the fallback for a plain HTTP 401", async () => {
    const path = createTemporaryEnvironment(BROUGHT_KEY);
    const fake = createFakeTwilio();
    fake.addBroughtApiKey();
    fake.setOverride((call) =>
      call.url.includes("intelligence.twilio.com") && !carriesAuthToken(call)
        ? { status: 401, body: { message: "Authenticate" } }
        : undefined,
    );
    const run = harness(path, fake);
    expect(await runSetup(CREATE, run.dependencies)).toBe(1);
    expect(run.output()).toContain("run again with --allow-auth-token-fallback");
  });
});

describe("the public webhook host", () => {
  it("fails before any call when no host is set, and says why and how to get one", async () => {
    const run = harness(createTemporaryEnvironment({ TWILIO_VOICE_PUBLIC_DOMAIN: "" }));

    expect(await runSetup(CREATE, run.dependencies)).toBe(1);
    expect(await runSetup({ ...CREATE, dryRun: true }, run.dependencies)).toBe(1);

    expect(run.fake.calls).toEqual([]);
    expect(run.output()).toContain(`  - ${MISSING_DOMAIN_PROBLEM}`);
    expect(MISSING_DOMAIN_PROBLEM).toContain("Twilio rejects webhook URLs that are not public HTTPS addresses");
    expect(MISSING_DOMAIN_PROBLEM).toContain("DOMAIN=<host>");
    expect(MISSING_DOMAIN_PROBLEM).toContain("tunnel to the local server");
    expect(MISSING_DOMAIN_PROBLEM).toContain("the host where the app is deployed");
  });

  it("prints the three prerequisites first, before the pre-flight problems", async () => {
    const run = harness(createTemporaryEnvironment({ TWILIO_VOICE_PUBLIC_DOMAIN: "" }));
    await runSetup(CREATE, run.dependencies);
    expect(run.lines[0]).toBe(SETUP_PREREQUISITES);
    expect(SETUP_PREREQUISITES).toContain("an API key or the auth token");
    expect(SETUP_PREREQUISITES).toContain("Predictive and Generative AI/ML Features Addendum");
    expect(SETUP_PREREQUISITES).toContain("public HTTPS host");
  });

  it.each([
    ["localhost", "points at this machine"],
    ["app.localhost", "points at this machine"],
    ["127.0.0.1", "is an IP address"],
    ["203.0.113.7", "is an IP address"],
    ["[::1]", "is an IP address"],
    ["placeholder.example.com", "reserved example or test name"],
    ["example.org", "reserved example or test name"],
    ["api.example.net", "reserved example or test name"],
    ["demo.example", "reserved example or test name"],
    ["visitline.test", "reserved example or test name"],
    ["nothing.invalid", "reserved example or test name"],
    ["https://visitline-tests.trycloudflare.com", "host name only, with no https:// and no path"],
    ["visitline-tests.trycloudflare.com/webhook", "host name only, with no https:// and no path"],
    ["visitline-tests.trycloudflare.com:8443", "with no port"],
    ["not a host", "is not a valid host name"],
  ])("rejects %j before any call", async (domain, reason) => {
    expect(checkPublicDomain(domain).join(" ")).toContain(reason);
    const run = harness(createTemporaryEnvironment());
    expect(await runSetup({ ...CREATE, domain }, run.dependencies)).toBe(1);
    expect(run.fake.calls).toEqual([]);
  });

  it("rejects a reserved host in .env too", async () => {
    const run = harness(createTemporaryEnvironment({ TWILIO_VOICE_PUBLIC_DOMAIN: "placeholder.example.com" }));
    expect(await runSetup(CREATE, run.dependencies)).toBe(1);
    expect(run.fake.calls).toEqual([]);
    expect(run.output()).toContain("reserved example or test name");
  });

  it("accepts ordinary public host names", () => {
    for (const domain of ["visitline-tests.trycloudflare.com", "app.workers.dev", "Tunnel-1.ngrok-free.app"]) {
      expect(checkPublicDomain(domain), domain).toEqual([]);
    }
  });

  it("writes --domain to .env before the first call and uses it for every webhook URL", async () => {
    const path = createTemporaryEnvironment({ TWILIO_VOICE_PUBLIC_DOMAIN: "" });
    const fake = createFakeTwilio();
    let domainWhenFirstCalled: string | undefined;
    fake.setOverride(() => {
      domainWhenFirstCalled ??= readEnvironmentFile(path).get("TWILIO_VOICE_PUBLIC_DOMAIN");
      return undefined;
    });
    const run = harness(path, fake);

    expect(await runSetup({ ...CREATE, domain: "Other-Host.trycloudflare.com" }, run.dependencies)).toBe(0);

    expect(domainWhenFirstCalled).toBe("other-host.trycloudflare.com");
    expect(readEnvironmentFile(path).get("TWILIO_VOICE_PUBLIC_DOMAIN")).toBe("other-host.trycloudflare.com");
    const [intelligence] = Array.from(fake.intelligenceConfigurations.values());
    expect(JSON.stringify(intelligence)).toContain("https://other-host.trycloudflare.com/intelligence-webhook");
    for (const configuration of fake.conversationConfigurations.values()) {
      expect(configuration.statusCallbacks).toEqual([
        { url: "https://other-host.trycloudflare.com/webhook", method: "POST" },
      ]);
    }
  });

  it("uses the host .env records when --domain is not given", async () => {
    const path = createTemporaryEnvironment();
    const run = harness(path);
    const before = readFileSync(path, "utf8");
    expect(await runSetup(CREATE, run.dependencies)).toBe(0);
    const [intelligence] = Array.from(run.fake.intelligenceConfigurations.values());
    expect(JSON.stringify(intelligence)).toContain(`https://${FAKE_PUBLIC_DOMAIN}/intelligence-webhook`);
    expect(readEnvironmentFile(path).get("TWILIO_VOICE_PUBLIC_DOMAIN")).toBe(FAKE_PUBLIC_DOMAIN);
    expect(before).toContain(`TWILIO_VOICE_PUBLIC_DOMAIN=${FAKE_PUBLIC_DOMAIN}`);
  });

  it("never sends a placeholder or reserved host in any request", async () => {
    const path = createTemporaryEnvironment();
    const fake = createFakeTwilio();
    await runSetup(CREATE, harness(path, fake).dependencies);
    await runSetup({ ...CREATE, updateWebhooksDomain: FAKE_PUBLIC_DOMAIN }, harness(path, fake).dependencies);
    for (const call of fake.calls) {
      expect(call.body ?? "", describeCall(call)).not.toMatch(/placeholder|example\.(com|org|net)/);
    }
  });

  it("shows the webhook URLs in a dry run and changes nothing", async () => {
    const path = createTemporaryEnvironment({ TWILIO_VOICE_PUBLIC_DOMAIN: "" });
    const run = harness(path);
    const before = readFileSync(path, "utf8");

    expect(await runSetup({ ...CREATE, dryRun: true, domain: FAKE_PUBLIC_DOMAIN }, run.dependencies)).toBe(0);

    expect(run.fake.calls).toEqual([]);
    expect(readFileSync(path, "utf8")).toBe(before);
    expect(run.output()).toContain(`Webhook URLs for the resources this run creates, on ${FAKE_PUBLIC_DOMAIN}:`);
    expect(run.output()).toContain(`  Conversation Intelligence webhooks: https://${FAKE_PUBLIC_DOMAIN}/intelligence-webhook`);
    expect(run.output()).toContain(`  Conversation Configuration status callbacks: https://${FAKE_PUBLIC_DOMAIN}/webhook`);
  });

  it("applies the same host rules to update-webhooks and refuses --domain alongside it", async () => {
    const path = createTemporaryEnvironment();
    const fake = createFakeTwilio();
    await runSetup(CREATE, harness(path, fake).dependencies);
    fake.calls.length = 0;
    const run = harness(path, fake);

    expect(await runSetup({ ...CREATE, updateWebhooksDomain: "app.example.com" }, run.dependencies)).toBe(1);
    expect(
      await runSetup(
        { ...CREATE, updateWebhooksDomain: FAKE_PUBLIC_DOMAIN, domain: FAKE_PUBLIC_DOMAIN },
        run.dependencies,
      ),
    ).toBe(1);

    expect(fake.calls).toEqual([]);
    expect(run.output()).toContain("reserved example or test name");
    expect(run.output()).toContain("Pass the host to --update-webhooks only.");
  });

  it("prints Twilio's whole webhook URL message with a hint when Twilio rejects the host", async () => {
    const path = createTemporaryEnvironment();
    const fake = createFakeTwilio();
    const rejected = `https://${FAKE_PUBLIC_DOMAIN}/intelligence-webhook`;
    fake.setOverride((call) =>
      call.method === "POST" && call.url.includes("intelligence.twilio.com")
        ? { status: 400, body: { message: `Action url validation failed: url '${rejected}' must be a public HTTPS URI` } }
        : undefined,
    );
    const run = harness(path, fake);

    expect(await runSetup(CREATE, run.dependencies)).toBe(1);

    expect(run.output()).toContain(
      `[error] Create Conversation Intelligence configuration failed with HTTP 400: Action url validation failed: url '${rejected}' must be a public HTTPS URI ${WEBHOOK_URL_REJECTED_HINT}`,
    );
  });
});

describe("shortened error text", () => {
  const realMessage =
    "Action url validation failed: url 'https://placeholder.example.com/intelligence-webhook' must be a public HTTPS URI";

  it("keeps a message that fits", () => {
    expect(errorDetailOf(JSON.stringify({ message: realMessage }))).toBe(realMessage);
  });

  it("cuts a long message at a word boundary and ends it with three periods", () => {
    const words = Array.from({ length: 120 }, (_, index) => `word${index}`).join(" ");
    const shortened = errorDetailOf(JSON.stringify({ message: words }));

    expect(shortened.length).toBeLessThanOrEqual(MAXIMUM_ERROR_DETAIL_LENGTH);
    expect(shortened.endsWith(ELLIPSIS)).toBe(true);
    expect(shortened.endsWith("....")).toBe(false);
    const kept = shortened.slice(0, -ELLIPSIS.length);
    expect(words.startsWith(kept)).toBe(true);
    expect(words[kept.length]).toBe(" ");
  });

  it("never ends on part of a word for the long form of the real message", () => {
    const longMessage = `${"rules[0].actions[0]: ".repeat(10)}${realMessage}`;
    const shortened = shortenText(longMessage, 150);
    expect(shortened.length).toBeLessThanOrEqual(150);
    expect(shortened).toMatch(/\S\.\.\.$/);
    expect(longMessage.startsWith(shortened.slice(0, -3))).toBe(true);
    expect(longMessage.slice(shortened.length - 3)).toMatch(/^[,.;:]*\s/);
  });

  it("falls back to a hard cut when one word is longer than the limit", () => {
    expect(shortenText("a".repeat(20), 10)).toBe(`${"a".repeat(7)}${ELLIPSIS}`);
  });

  it("masks a credential before cutting, so no part of it survives", () => {
    const token = "abcdef0123456789abcdef0123456789";
    const padding = "x ".repeat(Math.floor((MAXIMUM_ERROR_DETAIL_LENGTH - 20) / 2));
    const shortened = errorDetailOf(JSON.stringify({ message: `${padding}${token} and more text after it` }));
    expect(shortened).not.toContain(token.slice(0, 8));
    expect(shortened.length).toBeLessThanOrEqual(MAXIMUM_ERROR_DETAIL_LENGTH);
  });

  it("masks the auth token in a long Twilio message in setup output", async () => {
    const path = createTemporaryEnvironment();
    const fake = createFakeTwilio();
    fake.setOverride((call) =>
      call.method === "POST" && call.url.includes("intelligence.twilio.com")
        ? { status: 400, body: { message: `${"detail ".repeat(30)}${FAKE_AUTH_TOKEN} ${"tail ".repeat(40)}` } }
        : undefined,
    );
    const run = harness(path, fake);
    expect(await runSetup(CREATE, run.dependencies)).toBe(1);
    expect(run.output()).not.toContain(FAKE_AUTH_TOKEN);
    expect(run.output()).not.toContain(FAKE_AUTH_TOKEN.slice(0, 12));
    expect(run.output()).toContain(REDACTED);
    expect(run.output()).toMatch(/HTTP 400: (detail )+\[redacted\] (tail )+tail\.\.\./);
  });
});
