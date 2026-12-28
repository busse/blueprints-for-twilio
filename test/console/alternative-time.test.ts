// Approving a different time, and each adjuster's load on Today, through
// the console router with the fake database. The real database functions,
// the passkey binding, and the refusals of a forged or replayed decision
// are checked against the local stack in test/stack/alternative-time.test.ts.
import { describe, expect, it } from "vitest";

import { describeLatestRequest } from "../../src/agent/prompt";
import {
  attestAlternative,
  deriveAlternativeChallenge,
  readInstant,
  readSignedAlternativeForm,
} from "../../src/console/alternative-time";
import { ALTERNATIVE_TEXT } from "../../src/console/pages/alternative-time";
import { LOAD_NOTE } from "../../src/console/pages/today";
import type { AppointmentRow, FirmPolicyRow, MembershipRow, ProposalRow } from "../../src/console/rows";
import { adjusterLoadFor, buildApprovalDetail, buildToday, type Reader } from "../../src/console/view-models";
import { ALTERNATIVE_MESSAGES, classifyDecisionError, SIGNOFF_MESSAGES } from "../../src/console/writes";
import { PROSE_CHECKS, scanMarkdown } from "../../scripts/check-prose";
import { lintHtml } from "./accessibility";
import type { FakeTables } from "./fake-client";
import { buildTables, fakeFor, HARBOR, HARBOR_IDS, NOW, sessionTables } from "./fixtures";
import { consoleTestApp, escapeHtml, getPage, postPage, visibleText, type Page } from "./harness";
import { createSoftwareAuthenticator, type SoftwareAuthenticator } from "../approvals/software-authenticator";

const VERIFIER_KEY = "test-verifier-key-".padEnd(40, "x");
const ORIGIN = "http://localhost";
const RP_ID = "localhost";
const ENV = { PASSKEY_VERIFIER_KEY: VERIFIER_KEY, APP_ORIGIN: ORIGIN };
const WEEKEND = HARBOR_IDS.proposals.weekend;
const ZONE = HARBOR.timeZone;
const CORIN = HARBOR.users["corin"]!.membershipId;
const MILO = HARBOR.users["milo"]!.userId;
const HOUR_MS = 3_600_000;

type Functions = NonNullable<Parameters<typeof fakeFor>[3]>["functions"];

const attribute = (html: string, name: string): string => {
  const match = new RegExp(`${name}="([^"]*)"`).exec(html);
  if (!match) throw new Error(`no ${name} in the page`);
  return match[1]!.replace(/&quot;/g, '"').replace(/&amp;/g, "&");
};

const hidden = (html: string, name: string): string => attribute(html, `name="${name}" value`);

/** Fixture rows plus what the open-times search reads: a postal code and the adjuster's territory. */
const withCoverage = (tables: FakeTables): FakeTables => {
  const holder = tables.policyholders!.find((row) => row["id"] === HARBOR_IDS.holders.p5)!;
  holder["postal_code"] = "00012";
  tables.territories = [{ id: "00000000-0000-4000-8000-0000000001f1", firm_id: HARBOR.id, postal_codes: ["00012", "00013"] }];
  tables.territory_adjusters = [{ firm_id: HARBOR.id, territory_id: "00000000-0000-4000-8000-0000000001f1", adjuster_id: CORIN }];
  return tables;
};

/** A passkey row for Milo, so the page offers the passkey path. */
const withPasskey = (tables: FakeTables): FakeTables => {
  tables.passkey_credentials = [
    {
      id: "00000000-0000-4000-8000-0000000001e1",
      firm_id: HARBOR.id,
      user_id: MILO,
      credential_id: "test-credential",
      label: "Test phone",
      created_at: "2026-12-10T14:00:00.000Z",
      last_used_at: null,
      removed_at: null,
    },
  ];
  return tables;
};

/** The database's answer for each start: refused with daily_limit on the second, open otherwise. */
const checkAnswers: Functions = {
  proposal_alternative_check: (args) => ({
    data: (args["p_starts_at"] as string[]).map((startsAt, index) => ({
      starts_at: startsAt,
      ends_at: new Date(Date.parse(startsAt) + HOUR_MS).toISOString(),
      refusal: index === 1 ? "daily_limit" : null,
    })),
    error: null,
  }),
};

const appFor = (key: string, tables: FakeTables, functions: Functions = {}, env: Record<string, string> = ENV) =>
  consoleTestApp(fakeFor(HARBOR, key, tables, { verifierKey: VERIFIER_KEY, functions: { ...checkAnswers, ...functions } }), env);

/** Where the open-times form posts. */
const timesAction = (html: string): string | undefined =>
  /<form method="post" action="([^"]*\/alternative[^"]*)"/.exec(html)?.[1];

const radioValues = (html: string): string[] => Array.from(html.matchAll(/name="starts_at" value="([^"]+)"/g), (match) => match[1]!);

describe("the detail page offers a different time", () => {
  it("links to it for a supervisor deciding a request to move", async () => {
    const page = await getPage(appFor("milo", sessionTables()), `/console/approvals/${WEEKEND}`);
    expect(page.html).toContain(`href="/console/approvals/${WEEKEND}/alternative"`);
    expect(visibleText(page.html)).toContain("Approve a different time");
  });

  it("offers nothing for a cancellation, to a viewer, or to the filer", async () => {
    const cancel = await getPage(appFor("milo", sessionTables()), `/console/approvals/${HARBOR_IDS.proposals.overdueCancel}`);
    expect(cancel.html).not.toContain("/alternative");
    const viewer = await getPage(appFor("wren", sessionTables()), `/console/approvals/${WEEKEND}`);
    expect(viewer.html).not.toContain("/alternative");
    const tables = sessionTables();
    tables.proposals!.find((row) => row["id"] === WEEKEND)!["created_by"] = MILO;
    const filer = await getPage(appFor("milo", tables), `/console/approvals/${WEEKEND}`);
    expect(filer.html).not.toContain("/alternative");
  });
});

describe("the open times page", () => {
  it("lists only the times the database answered as open, and signs with a passkey", async () => {
    const tables = withPasskey(withCoverage(buildTables()));
    const fake = fakeFor(HARBOR, "milo", tables, { verifierKey: VERIFIER_KEY, functions: checkAnswers });
    const page = await getPage(consoleTestApp(fake, ENV), `/console/approvals/${WEEKEND}/alternative`);
    expect(page.status, page.html).toBe(200);
    const asked = fake.calls.find((call) => call.name === "proposal_alternative_check")!;
    const candidates = asked.args["p_starts_at"] as string[];
    expect(candidates.length).toBeGreaterThan(2);
    // Every candidate is a whole hour, at least 2 hours ahead, on the inspection's own length.
    for (const startsAt of candidates) {
      expect(Date.parse(startsAt)).toBeGreaterThanOrEqual(NOW.getTime() + 2 * HOUR_MS);
      expect(new Date(startsAt).getUTCMinutes()).toBe(0);
    }
    const offered = radioValues(page.html);
    expect(offered).not.toContain(candidates[1]);
    expect(offered).toEqual(candidates.filter((_, index) => index !== 1).slice(0, 6));
    expect(timesAction(page.html)).toBe(`/console/approvals/${WEEKEND}/alternative/sign`);
    expect(visibleText(page.html)).toContain(ALTERNATIVE_TEXT.told);
    expect(lintHtml(page.html)).toEqual([]);
  });

  it("posts straight to the decision when session sign-off is on", async () => {
    const page = await getPage(appFor("milo", withCoverage(sessionTables())), `/console/approvals/${WEEKEND}/alternative`);
    expect(timesAction(page.html)).toBe(`/console/approvals/${WEEKEND}/alternative`);
  });

  it("asks for a passkey first when the reader has none", async () => {
    const page = await getPage(appFor("milo", withCoverage(buildTables())), `/console/approvals/${WEEKEND}/alternative`);
    expect(radioValues(page.html)).toEqual([]);
    expect(page.html).toContain("/console/approvals/passkeys");
  });

  it("says there is nothing to offer when no time is open", async () => {
    const closed: Functions = {
      proposal_alternative_check: (args) => ({
        data: (args["p_starts_at"] as string[]).map((startsAt) => ({ starts_at: startsAt, ends_at: startsAt, refusal: "slot_taken" })),
        error: null,
      }),
    };
    const page = await getPage(appFor("milo", withPasskey(withCoverage(buildTables())), closed), `/console/approvals/${WEEKEND}/alternative`);
    expect(visibleText(page.html)).toContain(ALTERNATIVE_TEXT.none);
  });

  it("offers no times to a role that cannot decide", async () => {
    const fake = fakeFor(HARBOR, "wren", withCoverage(sessionTables()), { functions: checkAnswers });
    const page = await getPage(consoleTestApp(fake, ENV), `/console/approvals/${WEEKEND}/alternative`);
    expect(page.status).toBe(200);
    expect(radioValues(page.html)).toEqual([]);
    expect(fake.calls.map((call) => call.name)).not.toContain("proposal_alternative_check");
  });
});

describe("approving a different time on the session", () => {
  const sessionDecision = (refusal: { code: string; hint?: string } | null) => {
    const calls: Record<string, unknown>[] = [];
    const functions: Functions = {
      proposal_approve_alternative: (args) => {
        calls.push(args);
        return refusal ? { data: null, error: { code: refusal.code, message: "refused", hint: refusal.hint ?? null } } : { data: null, error: null };
      },
    };
    return { calls, functions };
  };

  it("sends the chosen start to the database and confirms", async () => {
    const { calls, functions } = sessionDecision(null);
    const startsAt = "2026-12-16T15:00:00.000Z";
    const page = await postPage(appFor("milo", withCoverage(sessionTables()), functions), `/console/approvals/${WEEKEND}/alternative`, {
      starts_at: startsAt,
    });
    expect(page.status, page.html).toBe(303);
    expect(page.location).toBe("/console/approvals?saved=approve_alternative");
    expect(calls).toEqual([{ p_proposal_id: WEEKEND, p_starts_at: startsAt }]);
  });

  it.each(["daily_limit", "slot_taken", "outside_policy", "too_soon", "guidance"] as const)(
    "shows the database's %s refusal and decides nothing",
    async (hint) => {
      const { functions } = sessionDecision({ code: "VL014", hint });
      const page = await postPage(appFor("milo", withCoverage(sessionTables()), functions), `/console/approvals/${WEEKEND}/alternative`, {
        starts_at: "2026-12-16T15:00:00.000Z",
      });
      expect(page.status).toBe(409);
      expect(page.html).toContain(escapeHtml(ALTERNATIVE_MESSAGES[hint]));
    },
  );

  it("refuses a start that is not an exact instant before asking the database", async () => {
    const { calls, functions } = sessionDecision(null);
    for (const startsAt of ["tomorrow", "2026-12-16T15:00:00Z", "2026-12-16T15:00:00.000+01:00", ""]) {
      const page = await postPage(appFor("milo", withCoverage(sessionTables()), functions), `/console/approvals/${WEEKEND}/alternative`, {
        starts_at: startsAt,
      });
      expect(page.status).toBe(400);
      expect(page.html).toContain(escapeHtml(ALTERNATIVE_MESSAGES.unreadable));
    }
    expect(calls).toEqual([]);
  });

  it("reads the passkey_required refusal as the passkey path's message", () => {
    expect(classifyDecisionError({ code: "42501", hint: "passkey_required", message: "x" })).toMatchObject({ kind: "forbidden" });
  });
});

describe("approving a different time with a passkey", () => {
  const register = async (tables: FakeTables): Promise<SoftwareAuthenticator> => {
    const authenticator = await createSoftwareAuthenticator(7);
    const begun = await postPage(appFor("milo", tables), "/console/approvals/passkeys/register", { label: "Test phone" });
    expect(begun.status, begun.html).toBe(200);
    const response = await authenticator.register({ challenge: attribute(begun.html, "data-challenge"), origin: ORIGIN, rpId: RP_ID });
    const finished = await postPage(appFor("milo", tables), "/console/approvals/passkeys", {
      challenge_id: hidden(begun.html, "challenge_id"),
      nonce: hidden(begun.html, "nonce"),
      label: "Test phone",
      credential_id: response.credentialId,
      client_data: response.clientDataJSON,
      attestation_object: response.attestationObject,
    });
    expect(finished.status, finished.html).toBe(303);
    return authenticator;
  };

  type Row = { id: string; nonce: string; challenge: string; startsAt: string; endsAt: string; used: boolean };

  /** The database's two functions, modeled on the SQL, over rows this test can read. */
  const database = (wrongChallenge = false) => {
    const rows: Row[] = [];
    const decided: Record<string, unknown>[] = [];
    const functions: NonNullable<Functions> = {};
    const prepare = async () => {
      // Rows are prepared ahead because the fake's functions answer synchronously.
      for (const startsAt of ["2026-12-16T15:00:00.000Z", "2026-12-17T15:00:00.000Z"]) {
        const endsAt = new Date(Date.parse(startsAt) + HOUR_MS).toISOString();
        const nonce = `nonce${rows.length + 1}`;
        const challenge = await deriveAlternativeChallenge({ nonce, userId: MILO, firmId: HARBOR.id, proposalId: WEEKEND, startsAt, endsAt });
        rows.push({ id: `00000000-0000-4000-8000-00000000020${rows.length + 1}`, nonce, challenge, startsAt, endsAt, used: false });
      }
    };
    functions["passkey_alternative_begin"] = (args) => {
      const row = rows.find((candidate) => candidate.startsAt === args["p_starts_at"]);
      if (!row) return { data: null, error: { code: "VL014", message: "refused", hint: "slot_taken" } };
      return {
        data: {
          challenge_id: row.id,
          challenge: wrongChallenge ? `${row.challenge.slice(1)}A` : row.challenge,
          nonce: row.nonce,
          firm_id: HARBOR.id,
          user_id: MILO,
          proposal_id: WEEKEND,
          decision: "approve",
          starts_at: row.startsAt,
          ends_at: row.endsAt,
          expires_at: new Date(NOW.getTime() + 120_000).toISOString(),
          credential_ids: [],
        },
        error: null,
      };
    };
    return { rows, decided, functions, prepare };
  };

  const signedPost = async (page: Page, authenticator: SoftwareAuthenticator, change: Record<string, string> = {}) => {
    const assertion = await authenticator.assert({ challenge: attribute(page.html, "data-challenge"), origin: ORIGIN, rpId: RP_ID, signCount: 0 });
    return {
      challenge_id: hidden(page.html, "challenge_id"),
      nonce: hidden(page.html, "nonce"),
      starts_at: hidden(page.html, "starts_at"),
      ends_at: hidden(page.html, "ends_at"),
      credential_id: assertion.credentialId,
      client_data: assertion.clientDataJSON,
      authenticator_data: assertion.authenticatorData,
      signature: assertion.signature,
      user_handle: "",
      ...change,
    };
  };

  it("signs the exact time, and the attestation the database checks covers it", async () => {
    const tables = withCoverage(buildTables());
    const authenticator = await register(tables);
    const fake = database();
    await fake.prepare();
    let attested: Record<string, unknown> | null = null;
    fake.functions["proposal_approve_alternative_signed"] = (args) => {
      attested = args;
      return { data: null, error: null };
    };
    const app = appFor("milo", tables, fake.functions);
    const signPage = await postPage(app, `/console/approvals/${WEEKEND}/alternative/sign`, { starts_at: "2026-12-16T15:00:00.000Z" });
    expect(signPage.status, signPage.html).toBe(200);
    expect(attribute(signPage.html, "data-challenge")).toBe(fake.rows[0]!.challenge);
    expect(hidden(signPage.html, "starts_at")).toBe("2026-12-16T15:00:00.000Z");
    expect(lintHtml(signPage.html)).toEqual([]);

    const fields = await signedPost(signPage, authenticator);
    const decided = await postPage(app, `/console/approvals/${WEEKEND}/alternative`, fields);
    expect(decided.status, decided.html).toBe(303);
    expect(decided.location).toBe("/console/approvals?saved=approve_alternative");
    const sent = attested as unknown as Record<string, unknown>;
    expect(sent["p_challenge"]).toBe(fake.rows[0]!.challenge);
    // The attestation is the HMAC over the row's own values, so the database can rebuild it.
    const assertionText = String(sent["p_assertion"]);
    expect(sent["p_attestation"]).toBe(
      await attestAlternative(VERIFIER_KEY, {
        challengeId: fake.rows[0]!.id,
        challenge: fake.rows[0]!.challenge,
        userId: MILO,
        firmId: HARBOR.id,
        proposalId: WEEKEND,
        startsAt: fake.rows[0]!.startsAt,
        endsAt: fake.rows[0]!.endsAt,
        credentialId: authenticator.credentialId,
        signCount: Number(sent["p_sign_count"]),
        assertionText,
      }),
    );
    // Moving the time by an hour gives a different attestation.
    expect(
      await attestAlternative(VERIFIER_KEY, {
        challengeId: fake.rows[0]!.id,
        challenge: fake.rows[0]!.challenge,
        userId: MILO,
        firmId: HARBOR.id,
        proposalId: WEEKEND,
        startsAt: "2026-12-16T16:00:00.000Z",
        endsAt: "2026-12-16T17:00:00.000Z",
        credentialId: authenticator.credentialId,
        signCount: Number(sent["p_sign_count"]),
        assertionText,
      }),
    ).not.toBe(sent["p_attestation"]);
  });

  it("refuses a form whose time was changed after signing, before the database is asked", async () => {
    const tables = withCoverage(buildTables());
    const authenticator = await register(tables);
    const fake = database();
    await fake.prepare();
    let called = false;
    fake.functions["proposal_approve_alternative_signed"] = () => {
      called = true;
      return { data: null, error: null };
    };
    const app = appFor("milo", tables, fake.functions);
    const signPage = await postPage(app, `/console/approvals/${WEEKEND}/alternative/sign`, { starts_at: "2026-12-16T15:00:00.000Z" });
    const fields = await signedPost(signPage, authenticator, { starts_at: "2026-12-17T15:00:00.000Z", ends_at: "2026-12-17T16:00:00.000Z" });
    const decided = await postPage(app, `/console/approvals/${WEEKEND}/alternative`, fields);
    expect(decided.status).toBe(403);
    expect(decided.html).toContain(escapeHtml(SIGNOFF_MESSAGES.notVerified));
    expect(called).toBe(false);
  });

  it("stops when the database's challenge does not match the binding the Worker derives", async () => {
    const tables = withCoverage(buildTables());
    await register(tables);
    const fake = database(true);
    await fake.prepare();
    const page = await postPage(appFor("milo", tables, fake.functions), `/console/approvals/${WEEKEND}/alternative/sign`, {
      starts_at: "2026-12-16T15:00:00.000Z",
    });
    expect(page.status).toBe(409);
    expect(page.html).not.toContain("data-challenge");
  });

  it("shows the database's refusal of a time when sign-off starts", async () => {
    const tables = withCoverage(buildTables());
    await register(tables);
    const fake = database();
    await fake.prepare();
    const page = await postPage(appFor("milo", tables, fake.functions), `/console/approvals/${WEEKEND}/alternative/sign`, {
      starts_at: "2026-12-18T15:00:00.000Z",
    });
    expect(page.status).toBe(409);
    expect(page.html).toContain(escapeHtml(ALTERNATIVE_MESSAGES.slot_taken));
  });

  it("says passkey sign-off is not set up when the server has no verifier key", async () => {
    const page = await postPage(
      consoleTestApp(fakeFor(HARBOR, "milo", withCoverage(buildTables()), { functions: checkAnswers }), {}),
      `/console/approvals/${WEEKEND}/alternative/sign`,
      { starts_at: "2026-12-16T15:00:00.000Z" },
    );
    expect(page.status).toBe(409);
    expect(page.html).toContain(escapeHtml(SIGNOFF_MESSAGES.notConfigured));
  });
});

describe("the challenge and the form", () => {
  it("binds the challenge to the start and the end", async () => {
    const base = { nonce: "n", userId: MILO, firmId: HARBOR.id, proposalId: WEEKEND, startsAt: "2026-12-16T15:00:00.000Z", endsAt: "2026-12-16T16:00:00.000Z" };
    const challenge = await deriveAlternativeChallenge(base);
    expect(challenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(await deriveAlternativeChallenge({ ...base, startsAt: "2026-12-16T14:00:00.000Z" })).not.toBe(challenge);
    expect(await deriveAlternativeChallenge({ ...base, endsAt: "2026-12-16T17:00:00.000Z" })).not.toBe(challenge);
    expect(await deriveAlternativeChallenge({ ...base, proposalId: HARBOR_IDS.proposals.otherAdjuster })).not.toBe(challenge);
  });

  it("reads only exact instants", () => {
    expect(readInstant("2026-12-16T15:00:00.000Z")).toBe("2026-12-16T15:00:00.000Z");
    expect(readInstant("2026-02-30T15:00:00.000Z")).toBeNull();
    expect(readInstant("2026-12-16 15:00")).toBeNull();
    expect(readInstant(null)).toBeNull();
    const form = new FormData();
    form.set("challenge_id", "00000000-0000-4000-8000-000000000201");
    form.set("nonce", "abc");
    for (const name of ["credential_id", "client_data", "authenticator_data", "signature"]) form.set(name, "AAAA");
    expect(readSignedAlternativeForm(form)).toBeNull();
    form.set("starts_at", "2026-12-16T15:00:00.000Z");
    form.set("ends_at", "2026-12-16T16:00:00.000Z");
    expect(readSignedAlternativeForm(form)).toMatchObject({ startsAt: "2026-12-16T15:00:00.000Z", endsAt: "2026-12-16T16:00:00.000Z" });
  });

  it("gives every fixed limit its own message", () => {
    for (const hint of Object.keys(ALTERNATIVE_MESSAGES).filter((key) => key !== "unreadable")) {
      const refusal = classifyDecisionError({ code: "VL014", hint, message: "refused" });
      expect(refusal).toEqual({ kind: "conflict", message: ALTERNATIVE_MESSAGES[hint as keyof typeof ALTERNATIVE_MESSAGES] });
    }
  });
});

describe("the record after a different time is approved", () => {
  const reader: Reader = { userId: MILO, role: "supervisor", timeZone: ZONE, now: NOW };

  const settledTables = () => {
    const tables = buildTables();
    const of = <Row>(name: keyof typeof tables) =>
      ((tables[name] ?? []) as Record<string, unknown>[]).filter((row) => row["firm_id"] === HARBOR.id) as unknown as Row[];
    return { tables, of };
  };

  it("shows the time requested, the time approved, who decided, and the passkey", () => {
    const { of } = settledTables();
    const proposals = of<ProposalRow>("proposals").map((proposal) =>
      proposal.id === WEEKEND
        ? {
            ...proposal,
            status: "approved" as const,
            decided_by: HARBOR.users["odessa"]!.userId,
            decided_at: "2026-12-14T14:30:00.000Z",
            decided_with: "passkey" as const,
            decided_credential_label: "Odessa's phone",
            decided_credential_created_at: "2026-12-10T14:00:00.000Z",
            original_starts_at: "2026-12-15T19:00:00.000Z",
            original_ends_at: "2026-12-15T20:00:00.000Z",
            original_adjuster_id: CORIN,
            approved_starts_at: "2026-12-16T15:00:00.000Z",
            approved_ends_at: "2026-12-16T16:00:00.000Z",
            approved_adjuster_id: CORIN,
          }
        : proposal,
    );
    const proposal = proposals.find((row) => row.id === WEEKEND)!;
    const detail = buildApprovalDetail(
      proposal,
      {
        roster: of<MembershipRow>("memberships"),
        proposals,
        appointments: of<AppointmentRow>("appointments"),
        claims: of("claims"),
        policyholders: of("policyholders"),
        policy: of<FirmPolicyRow>("firm_policies")[0]!,
      },
      reader,
    );
    expect(detail.requested).toBe("Saturday, December 19, 2026, 9:00–10:00am");
    expect(detail.approvedInstead).toBe("Wednesday, December 16, 2026, 10:00–11:00am, with Corin Ashdown");
    expect(detail.outcome).toBe("Approved with a different time by Odessa Pembrook, December 14, 2026 at 9:30am.");
    expect(detail.result).toContain("Approved with a different time");
    expect(detail.signedWith).toContain('"Odessa\'s phone"');
    expect(detail.alternativeHref).toBeNull();
  });

  const approvedRequest = {
    change: "move" as const,
    requestedStartsAt: "2026-12-19T14:00:00.000Z",
    status: "approved" as const,
    expiresAt: "2026-12-14T17:00:00.000Z",
    decidedAt: "2026-12-14T15:30:00.000Z",
    approvedStartsAt: "2026-12-16T15:00:00.000Z",
  };

  it("says the inspection is at the approved time only while it still is", () => {
    const moved = describeLatestRequest(approvedRequest, NOW, ZONE, "2026-12-17T19:00:00.000Z");
    expect(moved).toContain("a supervisor approved a different time on Monday, December 14 at 10:30am, Wednesday, December 16 at 10:00am.");
    expect(moved).toContain("The inspection has moved since then and is now booked for Thursday, December 17 at 2:00pm.");
    expect(moved).not.toContain("Your inspection is now Wednesday");
    // Without the current time, the sentence names the approved time and claims nothing about now.
    const unknown = describeLatestRequest(approvedRequest, NOW, ZONE);
    expect(unknown).not.toContain(" now ");
    expect(unknown).toContain("Wednesday, December 16 at 10:00am.");
  });

  it("refuses an inactive adjuster with its own message", () => {
    expect(classifyDecisionError({ code: "P0001", hint: "adjuster_inactive", message: "the inspection's adjuster is no longer an active adjuster" })).toEqual({
      kind: "conflict",
      message: ALTERNATIVE_MESSAGES.adjuster_inactive,
    });
  });

  it("tells the policyholder the approved time the next time they get in touch", () => {
    const sentence = describeLatestRequest(approvedRequest, NOW, ZONE, "2026-12-16T15:00:00.000Z");
    expect(sentence).toContain("Your request to move the inspection to Saturday, December 19 at 9:00am");
    expect(sentence).toContain("a supervisor approved a different time on Monday, December 14 at 10:30am");
    expect(sentence).toContain("Your inspection is now Wednesday, December 16 at 10:00am.");
    // An ordinary approval reads as before.
    expect(
      describeLatestRequest(
        { change: "move", requestedStartsAt: "2026-12-19T14:00:00.000Z", status: "approved", expiresAt: "2026-12-14T17:00:00.000Z", decidedAt: null },
        NOW,
        ZONE,
      ),
    ).toBe("Your request to move the inspection to Saturday, December 19 at 9:00am was approved by a supervisor.");
  });
});

describe("each adjuster's load on Today", () => {
  const visit = (id: string, adjuster: string, status: AppointmentRow["status"]): AppointmentRow => ({
    id,
    firm_id: HARBOR.id,
    claim_id: HARBOR_IDS.claims.c3,
    adjuster_id: adjuster,
    kind: "inspection",
    status,
    starts_at: "2026-12-14T15:00:00.000Z",
    ends_at: "2026-12-14T16:00:00.000Z",
    inspection_deadline: null,
    contractor_name: null,
  });
  const roster: MembershipRow[] = [
    { id: "a1", firm_id: HARBOR.id, user_id: "u1", role: "adjuster", display_name: "Ada Quill", active: true },
    { id: "a2", firm_id: HARBOR.id, user_id: "u2", role: "adjuster", display_name: "Bram Toller", active: true },
    { id: "a3", firm_id: HARBOR.id, user_id: "u3", role: "adjuster", display_name: "Cleo Varn", active: false },
    { id: "s1", firm_id: HARBOR.id, user_id: "u4", role: "supervisor", display_name: "Dov Ashe", active: true },
  ];

  it("counts every visit that is not cancelled against the limit", () => {
    const load = adjusterLoadFor(
      [visit("v1", "a1", "scheduled"), visit("v2", "a1", "completed"), visit("v3", "a1", "cancelled"), visit("v4", "a2", "confirmed"), visit("v5", "a3", "scheduled"), visit("v6", "a3", "scheduled")],
      roster,
      2,
    );
    expect(load.map((row) => [row.name, row.booked, row.summary, row.state.key])).toEqual([
      ["Ada Quill", 2, "2 visits of 2", "full"],
      ["Bram Toller", 1, "1 visit of 2", "under"],
      // An inactive adjuster is listed only when a visit still names them.
      ["Cleo Varn", 2, "2 visits of 2", "full"],
    ]);
    expect(adjusterLoadFor([visit("v1", "a1", "scheduled"), visit("v2", "a1", "scheduled")], roster, 1)[0]!.state.key).toBe("over");
    expect(adjusterLoadFor([], roster, 6).map((row) => row.name)).toEqual(["Ada Quill", "Bram Toller"]);
  });

  it("shows today and the next working day against the firm's limit, from rows every member reads", async () => {
    for (const key of ["odessa", "milo", "corin", "wren"]) {
      const page = await getPage(appFor(key, buildTables()), "/console");
      expect(page.status, key).toBe(200);
      const text = visibleText(page.html);
      expect(text).toContain("Adjuster load");
      expect(text).toContain("Limit of 6 visits per adjuster per day");
      expect(text).toContain(LOAD_NOTE);
      expect(page.html).toContain('<meter min="0" max="6" value="1"');
      expect(lintHtml(page.html), key).toEqual([]);
    }
  });

  it("builds the load from the Today rows", () => {
    const tables = buildTables();
    const of = <Row>(name: keyof typeof tables) =>
      ((tables[name] ?? []) as Record<string, unknown>[]).filter((row) => row["firm_id"] === HARBOR.id) as unknown as Row[];
    const model = buildToday(
      {
        roster: of("memberships"),
        appointments: of("appointments"),
        claims: of("claims"),
        policyholders: of("policyholders"),
        proposals: of("proposals"),
        handoffs: of("handoffs"),
        receipts: of("receipts"),
        changes: [],
        policy: of<FirmPolicyRow>("firm_policies")[0]!,
      },
      { userId: MILO, role: "supervisor", timeZone: ZONE, now: NOW },
    );
    expect(model.load?.limit).toBe(6);
    expect(model.load?.days.map((day) => day.heading)).toEqual(["Today, Monday, December 14, 2026", "Tuesday, December 15, 2026"]);
    const corinToday = model.load!.days[0]!.adjusters.find((row) => row.name === "Corin Ashdown")!;
    const corinNext = model.load!.days[1]!.adjusters.find((row) => row.name === "Corin Ashdown")!;
    expect([corinToday.booked, corinNext.booked]).toEqual([1, 2]);
    // Emrys's only visit today was cancelled.
    expect(model.load!.days[0]!.adjusters.find((row) => row.name === "Emrys Vale")!.booked).toBe(0);
    const empty = { roster: [], appointments: [], claims: [], policyholders: [], proposals: [], handoffs: [], receipts: [], changes: [] };
    expect(buildToday({ ...empty, policy: null }, { userId: MILO, role: "supervisor", timeZone: ZONE, now: NOW }).load).toBeNull();
  });
});

describe("the new pages follow the product copy rules", () => {
  it("has no flagged prose, no click or tap, and no contractions in errors", async () => {
    const checks = new Set(["Em dash", "Spaced en dash used as a dash", "Semicolon in prose", "Middle-dot chain", "Contrast slogan", "Avoid list", "Filler openers", "Exclamation points"]);
    expect(PROSE_CHECKS.filter((check) => checks.has(check.name))).toHaveLength(checks.size);
    const refusal: Functions = {
      proposal_approve_alternative: () => ({ data: null, error: { code: "VL014", message: "refused", hint: "daily_limit" } }),
    };
    const pages: { path: string; html: string }[] = [
      { path: "open times, passkey", html: (await getPage(appFor("milo", withPasskey(withCoverage(buildTables()))), `/console/approvals/${WEEKEND}/alternative`)).html },
      { path: "open times, session", html: (await getPage(appFor("milo", withCoverage(sessionTables())), `/console/approvals/${WEEKEND}/alternative`)).html },
      { path: "open times, viewer", html: (await getPage(appFor("wren", withCoverage(sessionTables())), `/console/approvals/${WEEKEND}/alternative`)).html },
      {
        path: "refused",
        html: (await postPage(appFor("milo", withCoverage(sessionTables()), refusal), `/console/approvals/${WEEKEND}/alternative`, { starts_at: "2026-12-16T15:00:00.000Z" })).html,
      },
      { path: "today", html: (await getPage(appFor("milo", buildTables()), "/console")).html },
    ];
    for (const page of pages) {
      expect(lintHtml(page.html), page.path).toEqual([]);
      const text = visibleText(page.html);
      expect(scanMarkdown(page.path, text).filter((finding) => checks.has(finding.check)), page.path).toEqual([]);
      expect(text, page.path).not.toMatch(/\b(click|tap)\b/i);
      for (const match of page.html.matchAll(/role="alert">([\s\S]*?)<\/p>/g)) {
        expect(visibleText(match[1] ?? ""), page.path).not.toMatch(/n't\b|'(re|ll|ve|d|m)\b/);
      }
    }
  });
});
