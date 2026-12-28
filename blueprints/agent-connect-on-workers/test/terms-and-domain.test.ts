// The terms gate, the public webhook host, and how Twilio's error text is
// shortened. The fake answers the way a real account did on December 10,
// 2026, and nothing here sends a request.
import { describe, expect, it } from "vitest";

import { MISSING_DOMAIN_MESSAGE, publicDomainProblem } from "../scripts/lib/configuration";
import { createMemoryEnvironmentStore, parseEnvironment } from "../scripts/lib/environment-file";
import { ELLIPSIS, shortenText } from "../scripts/lib/output";
import {
  MAXIMUM_ERROR_DETAIL_LENGTH,
  WEBHOOK_URL_REJECTED_HINT,
  isTermsNotAcceptedResponse,
} from "../scripts/lib/twilio-api";
import { SETUP_PREREQUISITES, parseSetupArguments, runSetup } from "../scripts/setup-twilio";
import {
  FAKE_API_KEY_SID,
  FAKE_AUTH_TOKEN,
  FAKE_PUBLIC_DOMAIN,
  FILLED_SECTION_ONE,
  TERMS_NOT_ACCEPTED_MESSAGE,
  collectLines,
  createFakeHttp,
  noWait,
  route,
  successfulSetupRoutes,
  termsNotAcceptedRoute,
  type Route,
} from "./helpers/fake-twilio";

const setUp = (environmentText: string, routes: readonly Route[]) => {
  const store = createMemoryEnvironmentStore(environmentText);
  const fake = createFakeHttp(routes);
  const output = collectLines();
  const run = (argumentList: readonly string[]) =>
    runSetup(argumentList, { store, http: fake.http, write: output.write, processEnvironment: {}, pollOptions: noWait });
  return { store, fake, output, run, values: () => parseEnvironment(store.text()), printed: () => output.lines.join("\n") };
};

const WITHOUT_DOMAIN = FILLED_SECTION_ONE.replace(`TWILIO_VOICE_PUBLIC_DOMAIN=${FAKE_PUBLIC_DOMAIN}`, "TWILIO_VOICE_PUBLIC_DOMAIN=");

const EXPECTED_TERMS_MESSAGE =
  "[error] 5/7 Create the Conversation Memory store failed. Creating the Conversation Memory store failed with HTTP 401 because this Twilio account has not accepted the Predictive and Generative AI/ML Features Addendum. " +
  "The credentials were accepted, so changing them does not help. " +
  "To accept the addendum, open the Twilio Console and go to Orchestration, then Conversation Intelligence, then Intelligence configurations. " +
  'On the "AI/ML Features" page, select the checkbox, then select Save. ' +
  "The services can take a few moments to become available after you save. Then run the same command again.";

describe("the terms gate", () => {
  it("stops at the first gated create with a message that says how to accept the addendum", async () => {
    const { run, fake, output, values } = setUp(FILLED_SECTION_ONE, [termsNotAcceptedRoute(), ...successfulSetupRoutes()]);

    expect(await run([])).toBe(1);

    expect(output.lines).toContain(EXPECTED_TERMS_MESSAGE);
    expect(output.lines.join("\n")).not.toMatch(/run make setup-twilio again to continue/);
    expect(fake.requests.map((request) => `${request.method} ${new URL(request.url).hostname}`)).toEqual([
      "POST api.twilio.com",
      "POST webhooks.twilio.com",
      "POST webhooks.twilio.com",
      "POST webhooks.twilio.com",
      "POST memory.twilio.com",
    ]);
    expect(values()["TWILIO_API_KEY"]).toBe(FAKE_API_KEY_SID);
    expect(values()["MEMORY_STORE_ID"]).toBe("");
  });

  it("is reported the same way on HTTP 403 and never sent twice", async () => {
    const { run, fake, printed } = setUp(FILLED_SECTION_ONE, [termsNotAcceptedRoute(403), ...successfulSetupRoutes()]);
    expect(await run([])).toBe(1);
    expect(printed()).toContain("failed with HTTP 403 because this Twilio account has not accepted");
    expect(fake.requests.filter((request) => request.url.includes("memory.twilio.com"))).toHaveLength(1);
    expect(printed()).not.toContain(FAKE_AUTH_TOKEN);
  });

  it("continues from the gated step on a rerun once the account accepts", async () => {
    const first = setUp(FILLED_SECTION_ONE, [termsNotAcceptedRoute(), ...successfulSetupRoutes()]);
    expect(await first.run([])).toBe(1);

    const second = setUp(first.store.text(), successfulSetupRoutes());
    expect(await second.run([])).toBe(0);

    const posts = second.fake.requests.filter((request) => request.method === "POST").map((request) => new URL(request.url).hostname);
    expect(posts).toEqual(["memory.twilio.com", "intelligence.twilio.com", "conversations.twilio.com"]);
    expect(second.values()).toMatchObject({ TWILIO_API_KEY: FAKE_API_KEY_SID, MEMORY_STORE_ID: "mem_store_fake0001" });
  });

  it("matches the message loosely and only on HTTP 401 or 403", () => {
    expect(isTermsNotAcceptedResponse(401, TERMS_NOT_ACCEPTED_MESSAGE)).toBe(true);
    expect(isTermsNotAcceptedResponse(403, "TERMS OF SERVICE HAVE NOT BEEN ACCEPTED")).toBe(true);
    expect(isTermsNotAcceptedResponse(401, "Accept the required terms before using this endpoint")).toBe(true);
    expect(isTermsNotAcceptedResponse(401, "Authenticate")).toBe(false);
    expect(isTermsNotAcceptedResponse(400, TERMS_NOT_ACCEPTED_MESSAGE)).toBe(false);
  });

  it("keeps a plain HTTP 401 a plain HTTP error", async () => {
    const rejected = route("POST", /memory\.twilio\.com/, { status: 401, body: { code: 20003, message: "Authenticate" } });
    const { run, printed } = setUp(FILLED_SECTION_ONE, [rejected, ...successfulSetupRoutes()]);
    expect(await run([])).toBe(1);
    expect(printed()).toContain("failed with HTTP 401, Twilio error code 20003. Twilio says: Authenticate");
    expect(printed()).not.toContain("has not accepted");
  });
});

describe("the public webhook host", () => {
  it("fails before any request when no host is set, and says why and how to get one", async () => {
    const { run, fake, printed } = setUp(WITHOUT_DOMAIN, successfulSetupRoutes());

    expect(await run([])).toBe(1);
    expect(await run(["--dry-run"])).toBe(1);

    expect(fake.requests).toHaveLength(0);
    expect(printed()).toContain(`[error] ${MISSING_DOMAIN_MESSAGE}`);
    expect(MISSING_DOMAIN_MESSAGE).toContain("Twilio rejects webhook URLs that are not public HTTPS addresses");
    expect(MISSING_DOMAIN_MESSAGE).toContain("make setup-twilio DOMAIN=<host>");
    expect(MISSING_DOMAIN_MESSAGE).toContain("run make tunnel and use the host name it prints");
    expect(MISSING_DOMAIN_MESSAGE).toContain("the host where the blueprint is deployed");
  });

  it("prints the three prerequisites first", async () => {
    const { run, output } = setUp(WITHOUT_DOMAIN, []);
    await run([]);
    expect(output.lines[0]).toBe(`[info] ${SETUP_PREREQUISITES}`);
    expect(SETUP_PREREQUISITES).toContain("Predictive and Generative AI/ML Features Addendum");
    expect(SETUP_PREREQUISITES).toContain("public HTTPS host");
  });

  it.each([
    ["localhost", "points at this machine"],
    ["app.localhost", "points at this machine"],
    ["127.0.0.1", "is an IP address"],
    ["[::1]", "is an IP address"],
    ["placeholder.example.com", "reserved example or test name"],
    ["example.org", "reserved example or test name"],
    ["api.example.net", "reserved example or test name"],
    ["shop.example", "reserved example or test name"],
    ["shop.test", "reserved example or test name"],
    ["shop.invalid", "reserved example or test name"],
    ["https://example-tunnel.trycloudflare.com", "no https:// and no path"],
    ["example-tunnel.trycloudflare.com/twiml", "no https:// and no path"],
    ["example-tunnel.trycloudflare.com:8443", "with no port"],
  ])("rejects %j before any request", async (domain, reason) => {
    expect(publicDomainProblem(domain)).toContain(reason);
    const parsed = parseSetupArguments(["--domain", domain]);
    expect(parsed.ok).toBe(false);

    const fromEnvironment = setUp(FILLED_SECTION_ONE.replace(FAKE_PUBLIC_DOMAIN, domain), successfulSetupRoutes());
    expect(await fromEnvironment.run([])).toBe(1);
    expect(fromEnvironment.fake.requests).toHaveLength(0);
    expect(fromEnvironment.printed()).toContain(reason);
  });

  it("saves --domain to .env before the first request and puts it in the status callback", async () => {
    let domainWhenFirstCalled: string | undefined;
    const store = createMemoryEnvironmentStore(WITHOUT_DOMAIN);
    const watchFirstRequest: Route = () => {
      domainWhenFirstCalled ??= parseEnvironment(store.text())["TWILIO_VOICE_PUBLIC_DOMAIN"];
      return undefined;
    };
    const fake = createFakeHttp([watchFirstRequest, ...successfulSetupRoutes()]);
    const output = collectLines();
    const exitCode = await runSetup(["--domain", "Shop-Tunnel.trycloudflare.com"], {
      store,
      http: fake.http,
      write: output.write,
      processEnvironment: {},
      pollOptions: noWait,
    });

    expect(exitCode).toBe(0);
    expect(domainWhenFirstCalled).toBe("shop-tunnel.trycloudflare.com");
    expect(parseEnvironment(store.text())["TWILIO_VOICE_PUBLIC_DOMAIN"]).toBe("shop-tunnel.trycloudflare.com");
    const orchestratorRequest = fake.requests.find(
      (request) => request.method === "POST" && request.url.includes("conversations.twilio.com"),
    );
    expect(orchestratorRequest?.json).toMatchObject({
      statusCallbacks: [{ url: "https://shop-tunnel.trycloudflare.com/webhook", method: "POST" }],
    });
  });

  it("never sends a placeholder or reserved host in any request", async () => {
    const { run, fake } = setUp(FILLED_SECTION_ONE, successfulSetupRoutes());
    expect(await run([])).toBe(0);
    for (const request of fake.requests) {
      expect(JSON.stringify(request.json ?? request.form ?? {})).not.toMatch(/placeholder|example\.(com|org|net)/);
    }
  });

  it("shows the webhook URLs in a dry run and changes nothing", async () => {
    const { run, fake, store, printed } = setUp(WITHOUT_DOMAIN, successfulSetupRoutes());
    expect(await run(["--dry-run", "--domain", FAKE_PUBLIC_DOMAIN])).toBe(0);
    expect(fake.requests).toHaveLength(0);
    expect(store.text()).toBe(WITHOUT_DOMAIN);
    expect(printed()).toContain(`[info] Webhook URLs it would send, on ${FAKE_PUBLIC_DOMAIN}:`);
    expect(printed()).toContain(`[info]   Conversation Intelligence webhooks: https://${FAKE_PUBLIC_DOMAIN}/intelligence-webhook`);
    expect(printed()).toContain(`[info]   Conversation Orchestrator status callback: https://${FAKE_PUBLIC_DOMAIN}/webhook`);
  });

  it("refuses --domain together with --update-webhooks", () => {
    const parsed = parseSetupArguments(["--update-webhooks", FAKE_PUBLIC_DOMAIN, "--domain", FAKE_PUBLIC_DOMAIN]);
    expect(parsed).toEqual({ ok: false, message: expect.stringContaining("Pass the host once.") });
  });

  it("prints Twilio's whole webhook URL message with a hint when Twilio rejects the host", async () => {
    const url = `https://${FAKE_PUBLIC_DOMAIN}/intelligence-webhook`;
    const rejected = route("POST", /intelligence\.twilio\.com/, {
      status: 400,
      body: { message: `Action url validation failed: url '${url}' must be a public HTTPS URI` },
    });
    const { run, printed } = setUp(FILLED_SECTION_ONE, [rejected, ...successfulSetupRoutes()]);
    expect(await run([])).toBe(1);
    expect(printed()).toContain(
      `Creating the Conversation Intelligence configuration failed with HTTP 400. Twilio says: Action url validation failed: url '${url}' must be a public HTTPS URI ${WEBHOOK_URL_REJECTED_HINT}`,
    );
  });
});

describe("shortened error text", () => {
  it("cuts a long message at a word boundary and ends it with three periods", async () => {
    const words = Array.from({ length: 120 }, (_, index) => `word${index}`).join(" ");
    const failing = route("POST", /memory\.twilio\.com/, { status: 500, body: { message: words } });
    const { run, printed } = setUp(FILLED_SECTION_ONE, [failing, ...successfulSetupRoutes()]);
    expect(await run([])).toBe(1);

    const detail = printed().match(/Twilio says: (.*)$/m)?.[1] ?? "";
    expect(detail.length).toBeLessThanOrEqual(MAXIMUM_ERROR_DETAIL_LENGTH);
    expect(detail.endsWith(ELLIPSIS)).toBe(true);
    const kept = detail.slice(0, -ELLIPSIS.length);
    expect(words.startsWith(kept)).toBe(true);
    expect(words[kept.length]).toBe(" ");
  });

  it("falls back to a hard cut when one word is longer than the limit", () => {
    expect(shortenText("a".repeat(20), 10)).toBe(`${"a".repeat(7)}${ELLIPSIS}`);
    expect(shortenText("short enough", 20)).toBe("short enough");
  });

  it("masks a credential before cutting, so no part of it survives", async () => {
    const token = "abcdef0123456789abcdef0123456789";
    const padding = "x ".repeat(Math.floor((MAXIMUM_ERROR_DETAIL_LENGTH - 20) / 2));
    const failing = route("POST", /memory\.twilio\.com/, {
      status: 500,
      body: { message: `${padding}${token} and ${FAKE_AUTH_TOKEN} more text after it` },
    });
    const { run, printed } = setUp(FILLED_SECTION_ONE, [failing, ...successfulSetupRoutes()]);
    expect(await run([])).toBe(1);
    expect(printed()).not.toContain(token.slice(0, 8));
    expect(printed()).not.toContain(FAKE_AUTH_TOKEN.slice(0, 10));
  });
});
