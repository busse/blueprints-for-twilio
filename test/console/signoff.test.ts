// Passkey sign-off through the console router, with a software passkey
// and the fake database's versions of the passkey functions. Each test
// walks the real route sequence: register, start a decision, sign the
// challenge the page carries, and post it back.
import { describe, expect, it } from "vitest";

import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { PASSKEYS_TEXT } from "../../src/console/pages/passkeys";
import { SIGNOFF_NOTICES, SIGNOFF_SCRIPT_TEXT } from "../../src/console/pages/approvals";
import { PASSKEY_SCRIPT_PATH } from "../../src/console/passkey-script";
import { PROPOSAL_MESSAGES, SIGNOFF_HINT_MESSAGES, SIGNOFF_MESSAGES } from "../../src/console/writes";
import { CONTENT_SECURITY_POLICY, app } from "../../src/index";
import { lintHtml } from "./accessibility";
import type { FakeTables } from "./fake-client";
import { buildTables, fakeFor, HARBOR, HARBOR_IDS, HERON } from "./fixtures";
import { consoleTestApp, escapeHtml, getPage, postPage, type Page } from "./harness";
import { createSoftwareAuthenticator, type SoftwareAuthenticator } from "../approvals/software-authenticator";

const VERIFIER_KEY = "test-verifier-key-".padEnd(40, "x");
const ORIGIN = "http://localhost";
const RP_ID = "localhost";
const ENV = { PASSKEY_VERIFIER_KEY: VERIFIER_KEY, APP_ORIGIN: ORIGIN };
const WEEKEND = HARBOR_IDS.proposals.weekend;

type Signed = { tables: FakeTables; authenticator: SoftwareAuthenticator };

const attribute = (html: string, name: string): string => {
  const match = new RegExp(`${name}="([^"]*)"`).exec(html);
  if (!match) throw new Error(`no ${name} in the page`);
  return match[1]!.replace(/&quot;/g, '"').replace(/&amp;/g, "&");
};

const hidden = (html: string, name: string): string => attribute(html, `name="${name}" value`);

const appFor = (key: string, tables: FakeTables, env: Record<string, string> = ENV, extra = {}) =>
  consoleTestApp(fakeFor(HARBOR, key, tables, { verifierKey: VERIFIER_KEY, ...extra }), env);

/** Registers a software passkey for one person through the console's routes. */
const registerPasskey = async (key: string, tables = buildTables(), seed = 1): Promise<Signed> => {
  const authenticator = await createSoftwareAuthenticator(seed);
  const begun = await postPage(appFor(key, tables), "/console/approvals/passkeys/register", { label: "Test phone" });
  expect(begun.status).toBe(200);
  const response = await authenticator.register({ challenge: attribute(begun.html, "data-challenge"), origin: ORIGIN, rpId: RP_ID });
  const finished = await postPage(appFor(key, tables), "/console/approvals/passkeys", {
    challenge_id: hidden(begun.html, "challenge_id"),
    nonce: hidden(begun.html, "nonce"),
    label: "Test phone",
    credential_id: response.credentialId,
    client_data: response.clientDataJSON,
    attestation_object: response.attestationObject,
  });
  expect(finished.status, finished.html).toBe(303);
  expect(finished.location).toBe("/console/approvals/passkeys?saved=passkey");
  return { tables, authenticator };
};

const startDecision = (key: string, tables: FakeTables, proposalId = WEEKEND, decision = "approve") =>
  postPage(appFor(key, tables), `/console/approvals/${proposalId}/${decision}/sign`);

const signedFields = async (signoffPage: Page, authenticator: SoftwareAuthenticator, overrides: { origin?: string; signCount?: number } = {}) => {
  const assertion = await authenticator.assert({
    challenge: attribute(signoffPage.html, "data-challenge"),
    origin: overrides.origin ?? ORIGIN,
    rpId: RP_ID,
    signCount: overrides.signCount ?? 0,
  });
  return {
    challenge_id: hidden(signoffPage.html, "challenge_id"),
    nonce: hidden(signoffPage.html, "nonce"),
    credential_id: assertion.credentialId,
    client_data: assertion.clientDataJSON,
    authenticator_data: assertion.authenticatorData,
    signature: assertion.signature,
    user_handle: "",
  };
};

const proposalRow = (tables: FakeTables, id: string) => tables.proposals!.find((row) => row["id"] === id)!;

describe("adding a passkey", () => {
  it("stores the public key for the signed-in supervisor only", async () => {
    const { tables, authenticator } = await registerPasskey("milo");
    expect(tables.passkey_credentials).toHaveLength(1);
    expect(tables.passkey_credentials![0]).toMatchObject({
      credential_id: authenticator.credentialId,
      user_id: HARBOR.users["milo"]!.userId,
      firm_id: HARBOR.id,
      algorithm: -7,
      label: "Test phone",
    });
    const page = await getPage(appFor("milo", tables), "/console/approvals/passkeys");
    expect(page.html).toContain("Test phone");
    const viewer = await getPage(appFor("wren", tables), "/console/approvals/passkeys");
    expect(viewer.html).not.toContain("Test phone");
    // An admin sees colleagues' passkeys, so they can remove a lost one.
    const admin = await getPage(appFor("odessa", tables), "/console/approvals/passkeys");
    expect(admin.html).toContain("Passkeys in your firm");
    expect(admin.html).toContain("Test phone");
  });

  it.each(["corin", "wren"])("refuses %s, whose role does not decide proposals", async (key) => {
    const page = await postPage(appFor(key, buildTables()), "/console/approvals/passkeys/register", { label: "x" });
    expect(page.status).toBe(403);
    const view = await getPage(appFor(key, buildTables()), "/console/approvals/passkeys");
    expect(view.html).toContain(escapeHtml(PASSKEYS_TEXT.cannotDecide));
  });

  it("asks for a fresh sign-in when the session is older than 30 minutes", async () => {
    const page = await postPage(appFor("milo", buildTables(), ENV, { signedInSecondsAgo: 3600 }), "/console/approvals/passkeys/register", {});
    expect(page.status).toBe(403);
    expect(page.html).toContain(escapeHtml(SIGNOFF_HINT_MESSAGES.reauthentication_required));
  });

  it("refuses a registration made for another site", async () => {
    const tables = buildTables();
    const authenticator = await createSoftwareAuthenticator();
    const begun = await postPage(appFor("milo", tables), "/console/approvals/passkeys/register", {});
    const response = await authenticator.register({ challenge: attribute(begun.html, "data-challenge"), origin: "https://phish.example", rpId: RP_ID });
    const page = await postPage(appFor("milo", tables), "/console/approvals/passkeys", {
      challenge_id: hidden(begun.html, "challenge_id"),
      nonce: hidden(begun.html, "nonce"),
      credential_id: response.credentialId,
      client_data: response.clientDataJSON,
      attestation_object: response.attestationObject,
    });
    expect(page.status).toBe(403);
    expect(page.html).toContain(escapeHtml(SIGNOFF_MESSAGES.wrongOrigin));
    expect(tables.passkey_credentials ?? []).toHaveLength(0);
  });

  it("says so when the server has no verifier key", async () => {
    const page = await postPage(consoleTestApp(fakeFor(HARBOR, "milo", buildTables())), "/console/approvals/passkeys/register", {});
    expect(page.status).toBe(409);
    expect(page.html).toContain(escapeHtml(SIGNOFF_MESSAGES.notConfigured));
  });
});

describe("signing off on a decision", () => {
  it("approves with a valid assertion and records which passkey signed", async () => {
    const { tables, authenticator } = await registerPasskey("milo");
    const signoff = await startDecision("milo", tables);
    expect(signoff.status).toBe(200);
    expect(signoff.html).toContain(`src="${PASSKEY_SCRIPT_PATH}"`);
    const page = await postPage(appFor("milo", tables), `/console/approvals/${WEEKEND}/approve`, await signedFields(signoff, authenticator));
    expect(page.status, page.html).toBe(303);
    expect(page.location).toBe("/console/approvals?saved=approve");
    expect(proposalRow(tables, WEEKEND)).toMatchObject({
      status: "approved",
      decided_with: "passkey",
      decided_credential_id: tables.passkey_credentials![0]!["id"],
    });
  });

  it("refuses an assertion from the wrong origin", async () => {
    const { tables, authenticator } = await registerPasskey("milo");
    const signoff = await startDecision("milo", tables);
    const page = await postPage(
      appFor("milo", tables),
      `/console/approvals/${WEEKEND}/approve`,
      await signedFields(signoff, authenticator, { origin: "https://phish.example" }),
    );
    expect(page.status).toBe(403);
    expect(page.html).toContain(escapeHtml(SIGNOFF_MESSAGES.wrongOrigin));
    expect(proposalRow(tables, WEEKEND)["status"]).toBe("pending");
  });

  it("refuses a replayed challenge", async () => {
    const { tables, authenticator } = await registerPasskey("milo");
    tables.passkey_credentials![0]!["sign_count"] = 0;
    const signoff = await startDecision("milo", tables, HARBOR_IDS.proposals.inactiveAdjuster, "decline");
    const fields = await signedFields(signoff, authenticator);
    const first = await postPage(appFor("milo", tables), `/console/approvals/${HARBOR_IDS.proposals.inactiveAdjuster}/decline`, fields);
    expect(first.status).toBe(303);
    const again = await postPage(appFor("milo", tables), `/console/approvals/${HARBOR_IDS.proposals.inactiveAdjuster}/decline`, fields);
    expect(again.status).toBe(409);
    expect(again.html).toContain(escapeHtml(SIGNOFF_MESSAGES.challengeSpent));
  });

  it("refuses an old signature carried to a fresh challenge", async () => {
    const { tables, authenticator } = await registerPasskey("milo");
    const old = await signedFields(await startDecision("milo", tables), authenticator);
    const fresh = await startDecision("milo", tables);
    const page = await postPage(appFor("milo", tables), `/console/approvals/${WEEKEND}/approve`, {
      ...old,
      challenge_id: hidden(fresh.html, "challenge_id"),
    });
    expect(page.status).toBe(403);
    expect(proposalRow(tables, WEEKEND)["status"]).toBe("pending");
  });

  it("refuses a signature for one proposal posted to another", async () => {
    const { tables, authenticator } = await registerPasskey("milo");
    const signoff = await startDecision("milo", tables, WEEKEND, "approve");
    const page = await postPage(
      appFor("milo", tables),
      `/console/approvals/${HARBOR_IDS.proposals.inactiveAdjuster}/approve`,
      await signedFields(signoff, authenticator),
    );
    expect(page.status).toBe(403);
    expect(page.html).toContain(escapeHtml(SIGNOFF_MESSAGES.notVerified));
    expect(proposalRow(tables, WEEKEND)["status"]).toBe("pending");
    expect(proposalRow(tables, HARBOR_IDS.proposals.inactiveAdjuster)["status"]).toBe("pending");
  });

  it("refuses a signature for approve posted as decline", async () => {
    const { tables, authenticator } = await registerPasskey("milo");
    const signoff = await startDecision("milo", tables, WEEKEND, "approve");
    const page = await postPage(appFor("milo", tables), `/console/approvals/${WEEKEND}/decline`, await signedFields(signoff, authenticator));
    expect(page.status).toBe(403);
    expect(proposalRow(tables, WEEKEND)["status"]).toBe("pending");
  });

  it("treats another firm's proposal as missing, passkey or not", async () => {
    const tables = buildTables();
    const heronProposal = tables.proposals!.find((row) => row["firm_id"] === HERON.id)!;
    const { authenticator } = await registerPasskey("milo", tables);
    const page = await startDecision("milo", tables, String(heronProposal["id"]));
    expect(page.status).toBe(404);
    expect(authenticator.credentialId).toBeTruthy();
    expect(heronProposal["status"]).toBe("pending");
  });

  it("refuses a counter that went backwards", async () => {
    const { tables, authenticator } = await registerPasskey("milo");
    tables.passkey_credentials![0]!["sign_count"] = 9;
    const signoff = await startDecision("milo", tables);
    const page = await postPage(
      appFor("milo", tables),
      `/console/approvals/${WEEKEND}/approve`,
      await signedFields(signoff, authenticator, { signCount: 4 }),
    );
    expect(page.status).toBe(409);
    expect(page.html).toContain(escapeHtml(SIGNOFF_MESSAGES.counterRollback));
    expect(proposalRow(tables, WEEKEND)["status"]).toBe("pending");
  });

  it("refuses the filer signing their own proposal", async () => {
    const { tables } = await registerPasskey("milo");
    proposalRow(tables, WEEKEND)["created_by"] = HARBOR.users["milo"]!.userId;
    const page = await startDecision("milo", tables);
    expect(page.status).toBe(403);
    expect(page.html).toContain(escapeHtml(PROPOSAL_MESSAGES.ownProposal));
  });

  it("refuses a supervisor with no passkey and points to the Passkeys page", async () => {
    const page = await startDecision("milo", buildTables());
    expect(page.status).toBe(403);
    expect(page.html).toContain(escapeHtml(SIGNOFF_HINT_MESSAGES.passkey_missing));
  });

  it("refuses a colleague's passkey", async () => {
    const tables = buildTables();
    const { authenticator } = await registerPasskey("odessa", tables, 3);
    await registerPasskey("milo", tables, 4);
    const signoff = await startDecision("milo", tables);
    const assertion = await authenticator.assert({ challenge: attribute(signoff.html, "data-challenge"), origin: ORIGIN, rpId: RP_ID });
    const page = await postPage(appFor("milo", tables), `/console/approvals/${WEEKEND}/approve`, {
      ...(await signedFields(signoff, authenticator)),
      credential_id: assertion.credentialId,
    });
    expect(page.status).toBe(403);
    expect(page.html).toContain(escapeHtml(SIGNOFF_MESSAGES.unknownPasskey));
  });

  it("refuses the session-only path while passkey sign-off is on", async () => {
    const tables = buildTables();
    const page = await postPage(appFor("milo", tables), `/console/approvals/${WEEKEND}/approve`);
    expect(page.status).toBe(403);
    expect(page.html).toContain(escapeHtml(PROPOSAL_MESSAGES.passkeyRequired));
    expect(proposalRow(tables, WEEKEND)["status"]).toBe("pending");
  });
});

describe("removing a passkey", () => {
  const passkeyRow = (tables: FakeTables) => tables.passkey_credentials![0]!;

  it("lets the owner remove it with a plain form post, and then it can't decide", async () => {
    const { tables, authenticator } = await registerPasskey("milo");
    const signoff = await startDecision("milo", tables);
    const removed = await postPage(appFor("milo", tables), `/console/approvals/passkeys/${String(passkeyRow(tables)["id"])}/remove`);
    expect(removed.status).toBe(303);
    expect(removed.location).toBe("/console/approvals/passkeys?saved=passkey_removed");
    expect(passkeyRow(tables)["removed_at"]).not.toBeNull();
    const page = await postPage(appFor("milo", tables), `/console/approvals/${WEEKEND}/approve`, await signedFields(signoff, authenticator));
    expect(page.status).toBe(403);
    expect(proposalRow(tables, WEEKEND)["status"]).toBe("pending");
    const again = await startDecision("milo", tables);
    expect(again.html).toContain(escapeHtml(SIGNOFF_HINT_MESSAGES.passkey_missing));
  });

  it("offers a Remove passkey button for each of the reader's passkeys", async () => {
    const { tables } = await registerPasskey("milo");
    const page = await getPage(appFor("milo", tables), "/console/approvals/passkeys");
    expect(page.html).toContain(`action="/console/approvals/passkeys/${String(passkeyRow(tables)["id"])}/remove"`);
    expect(lintHtml(page.html)).toEqual([]);
  });

  it("lets an admin remove a colleague's passkey", async () => {
    const { tables } = await registerPasskey("milo");
    const page = await postPage(appFor("odessa", tables), `/console/approvals/passkeys/${String(passkeyRow(tables)["id"])}/remove`);
    expect(page.status).toBe(303);
    expect(passkeyRow(tables)["removed_by"]).toBe(HARBOR.users["odessa"]!.userId);
  });

  it.each(["corin", "wren"])("refuses %s removing a colleague's passkey", async (key) => {
    const { tables } = await registerPasskey("milo");
    const page = await postPage(appFor(key, tables), `/console/approvals/passkeys/${String(passkeyRow(tables)["id"])}/remove`);
    expect(page.status).toBe(403);
    expect(page.html).toContain(escapeHtml(SIGNOFF_MESSAGES.removeForbidden));
    expect(passkeyRow(tables)["removed_at"] ?? null).toBeNull();
  });
});

describe("configuration", () => {
  it("refuses registration and decisions with a clear page when APP_ORIGIN is missing", async () => {
    const { tables } = await registerPasskey("milo");
    const withoutOrigin = { PASSKEY_VERIFIER_KEY: VERIFIER_KEY };
    const register = await postPage(appFor("milo", tables, withoutOrigin), "/console/approvals/passkeys/register", {});
    expect(register.status).toBe(409);
    expect(register.html).toContain(escapeHtml(SIGNOFF_MESSAGES.originMissing));
    const decide = await postPage(appFor("milo", tables, withoutOrigin), `/console/approvals/${WEEKEND}/approve/sign`);
    expect(decide.status).toBe(409);
    expect(decide.html).toContain(escapeHtml(SIGNOFF_MESSAGES.originMissing));
    const detail = await getPage(appFor("milo", tables, withoutOrigin), `/console/approvals/${WEEKEND}`);
    expect(detail.html).toContain(escapeHtml(SIGNOFF_NOTICES.originMissing));
    expect(detail.html).not.toContain("/approve/sign");
  });

  it("takes the relying party from APP_ORIGIN, never from the request's host", async () => {
    const { tables } = await registerPasskey("milo");
    const app = appFor("milo", tables, { PASSKEY_VERIFIER_KEY: VERIFIER_KEY, APP_ORIGIN: "https://visitline.example" });
    const response = await app.request(`http://evil.example/console/approvals/${WEEKEND}/approve/sign`, { method: "POST" });
    expect(attribute(await response.text(), "data-rp-id")).toBe("visitline.example");
  });

  it("logs a key mismatch by reason code, without the key, and tells the person it isn't their passkey", async () => {
    const { tables, authenticator } = await registerPasskey("milo");
    const signoff = await startDecision("milo", tables);
    const fields = await signedFields(signoff, authenticator);
    const lines: string[] = [];
    const original = console.error;
    console.error = (line: unknown) => void lines.push(String(line));
    try {
      const mismatched = consoleTestApp(fakeFor(HARBOR, "milo", tables, { verifierKey: "another-key-".padEnd(40, "y") }), ENV);
      const page = await postPage(mismatched, `/console/approvals/${WEEKEND}/approve`, fields);
      expect(page.status).toBe(403);
      expect(page.html).toContain(escapeHtml(SIGNOFF_MESSAGES.keyMismatch));
    } finally {
      console.error = original;
    }
    expect(lines).toEqual([JSON.stringify({ event: "passkey.signoff_problem", code: "verifier_key_mismatch", step: "decide" })]);
    expect(lines.join("")).not.toContain(VERIFIER_KEY);
  });
});

describe("the pages explain themselves", () => {
  it("the sign-off page works without the script only to explain, and passes the markup lint", async () => {
    const { tables } = await registerPasskey("milo");
    const page = await startDecision("milo", tables);
    expect(page.html).toContain(escapeHtml(SIGNOFF_SCRIPT_TEXT.noScript));
    expect(page.html).toMatch(/<button type="button" data-passkey-start="" hidden=""/);
    expect(lintHtml(page.html)).toEqual([]);
  });

  it("the Passkeys page passes the markup lint for a supervisor and a viewer", async () => {
    for (const key of ["milo", "wren"]) {
      const page = await getPage(appFor(key, buildTables()), "/console/approvals/passkeys");
      expect(page.status).toBe(200);
      expect(lintHtml(page.html)).toEqual([]);
    }
  });

  it("the registration page passes the markup lint", async () => {
    const page = await postPage(appFor("milo", buildTables()), "/console/approvals/passkeys/register", { label: "Phone" });
    expect(lintHtml(page.html)).toEqual([]);
  });

  it("the Approvals page says which mode is on", async () => {
    const passkey = await getPage(appFor("milo", buildTables()), "/console/approvals");
    expect(passkey.html).toContain(escapeHtml(SIGNOFF_NOTICES.passkey));
    const unconfigured = await getPage(consoleTestApp(fakeFor(HARBOR, "milo", buildTables())), "/console/approvals");
    expect(unconfigured.html).toContain(escapeHtml(SIGNOFF_NOTICES.notConfigured));
  });

  it("saves the text setting, and refuses a number that is not in international format", async () => {
    const tables = buildTables();
    const saved = await postPage(appFor("milo", tables), "/console/approvals/passkeys/texts", { phone: "+1 555 555 0142", enabled: "on" });
    expect(saved.status).toBe(303);
    expect(tables.approval_text_settings).toEqual([
      { firm_id: HARBOR.id, user_id: HARBOR.users["milo"]!.userId, phone: "+15555550142", texts_enabled: true },
    ]);
    const refused = await postPage(appFor("milo", tables), "/console/approvals/passkeys/texts", { phone: "555-0142", enabled: "on" });
    expect(refused.status).toBe(400);
    expect(refused.html).toContain(escapeHtml(SIGNOFF_MESSAGES.textSettingInvalid));
  });
});

describe("the one script and the content security policy", () => {
  const env = { SUPABASE_URL: "http://127.0.0.1:1", SUPABASE_ANON_KEY: "anon", APP_BUILD_ID: "test" };

  it("adds script-src 'self' and changes nothing else", () => {
    expect(CONTENT_SECURITY_POLICY).toBe(
      "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; form-action 'self'; " +
        "base-uri 'none'; frame-ancestors 'none'",
    );
    expect(CONTENT_SECURITY_POLICY).not.toMatch(/unsafe-|connect-src|'nonce-|'sha256-|https?:/);
  });

  it("sends that policy on every page, the script included", async () => {
    for (const path of ["/login", PASSKEY_SCRIPT_PATH]) {
      const response = await app.request(path, {}, env);
      expect(response.headers.get("content-security-policy")).toBe(CONTENT_SECURITY_POLICY);
    }
  });

  it("serves the script as JavaScript from this origin", async () => {
    const page = await getPage(consoleTestApp(null), PASSKEY_SCRIPT_PATH);
    expect(page.status).toBe(200);
    expect(page.html).toContain("navigator.credentials.get");
    expect(page.html).not.toContain("eval(");
  });

  it("is the only script element in the console, loaded by src with no inline body", () => {
    const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
    const files = (directory: string): string[] =>
      readdirSync(join(root, directory), { withFileTypes: true }).flatMap((entry) =>
        entry.isDirectory() ? files(`${directory}/${entry.name}`) : [`${directory}/${entry.name}`],
      );
    const withScript = files("src").filter((file) => readFileSync(join(root, file), "utf8").includes("<script"));
    expect(withScript).toEqual(["src/console/passkey-script.ts"]);
    const source = readFileSync(join(root, "src/console/passkey-script.ts"), "utf8");
    expect(source.match(/<script[^>]*>/g)).toEqual(['<script src="${PASSKEY_SCRIPT_PATH}" defer>']);
    expect(source).toContain("></script>`");
  });
});
