// Pure parts, with no database: the A2H mapping, the requested slot, what
// the assistant says in each state, and the content security policy.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it } from "vitest";

import { authorizeRequestFor, expiredStatusFor, responseFor, type ProposalRow } from "../src/a2h";
import { CONTENT_SECURITY_POLICY } from "../src/app";
import { answerCustomer, customerWords, proposalSentence, REPLIES, requestedSlot } from "../src/assistant";
import { signoffConfigOf } from "../src/signoff";
import { NOT_REQUESTS } from "./not-requests";

const PROPOSAL: ProposalRow = {
  id: "01a263f5-3d8c-7165-84dd-c7bce4ea6351",
  a2h_request_message_id: "01a263f5-3d8c-785c-91dc-ae07d1d71b72",
  rules: ["weekend"],
  evidence: { customer_words: "Could you come Saturday at 10am instead?", nested: { left: "out" } },
  requested_starts_at: "2026-12-12T15:00:00Z",
  requested_ends_at: "2026-12-12T16:00:00Z",
  original_starts_at: "2026-12-16T15:00:00Z",
  original_ends_at: "2026-12-16T16:00:00Z",
  recommendation: "approve",
  status: "pending",
  expires_at: "2026-12-11T19:00:00Z",
  default_outcome: "decline",
  created_at: "2026-12-11T15:00:00Z",
  decided_at: null,
  decided_assertion: null,
};

const PROOF = { credentialId: "abc", clientDataJSON: "def", authenticatorData: "ghi", signature: "jkl", userHandle: null };

describe("the A2H mapping", () => {
  const request = (now: string) =>
    authorizeRequestFor({
      proposal: PROPOSAL,
      businessName: "Quillfeather Chimney Sweeps",
      deadlineText: "Friday, December 11 at 2:00pm",
      filedByName: "Scheduling assistant",
      recipient: { userId: "0a000000-0000-4000-8000-0000000000a2", phone: "+15555550112" },
      appOrigin: "https://approvals.example",
      now: new Date(now),
    });

  it("builds an AUTHORIZE request with a passkey factor, the deadline, and the default as an extension", () => {
    const built = request("2026-12-11T15:00:00Z");
    expect(built).toMatchObject({
      a2h_version: "1.0",
      type: "AUTHORIZE",
      interaction_id: PROPOSAL.id,
      message_id: PROPOSAL.a2h_request_message_id,
      channel: { type: "sms", address: "tel:+15555550112", expires_at: "2026-12-11T19:00:00.000Z" },
      ttl_sec: 14_400,
      assurance: { level: "HIGH", required_factors: ["passkey.webauthn.v1"] },
      params: { extensions: { deadline_default: { decision: "DECLINE" }, proposal: { recommendation: { decision: "APPROVE" } } } },
    });
    expect(built?.params.extensions.proposal.supporting_evidence).toEqual([
      { label: "customer_words", value: "Could you come Saturday at 10am instead?" },
      { label: "nested", value: '{"left":"out"}' },
    ]);
    expect(built?.params.extensions.proposal.requested_change).toMatchObject({ starts_at: "2026-12-12T15:00:00.000Z", ends_at: "2026-12-12T16:00:00.000Z" });
  });

  it("keeps the text free of the customer and the requested time, and the link free of any token", () => {
    const body = request("2026-12-11T15:00:00Z")?.render.body ?? "";
    expect(body).not.toMatch(/Saturday|Mark|\+1555/);
    expect(body).toContain(`https://approvals.example/approvals/${PROPOSAL.id}`);
    expect(body.split("https://approvals.example/approvals/")[1]).toBe(PROPOSAL.id);
  });

  it("refuses a TTL under the spec's 30 seconds", () => {
    expect(request("2026-12-11T18:59:45Z")).toBeNull();
  });

  it("builds the RESPONSE from a decided proposal, and the EXPIRED status from an expired one", () => {
    expect(responseFor(PROPOSAL)).toBeNull();
    expect(responseFor({ ...PROPOSAL, status: "declined", decided_at: "2026-12-11T16:00:00Z", decided_assertion: PROOF })).toEqual({
      type: "RESPONSE",
      interaction_id: PROPOSAL.id,
      responds_to: PROPOSAL.a2h_request_message_id,
      status: "ANSWERED",
      decision: "DECLINE",
      decided_at: "2026-12-11T16:00:00.000Z",
      evidence: { factor: "passkey.webauthn.v1", proof: PROOF },
    });
    expect(expiredStatusFor({ ...PROPOSAL, status: "expired", decided_at: "2026-12-11T19:00:30Z" })).toMatchObject({
      state: "EXPIRED",
      error: { code: "ERR.EXPIRED" },
      extensions: { outcome: { decision: "DECLINE", source: "deadline_default" } },
    });
  });
});

describe("the assistant", () => {
  it("moves nothing for any of the remarks, refusals, and questions in not-requests.ts", () => {
    const at = new Date("2026-12-25T06:00:00Z");
    expect(NOT_REQUESTS.filter((message) => requestedSlot(message, at, "America/New_York", 60) !== null)).toEqual([]);
  });

  it("asks when anything it doesn't know stands beside a plain request, whatever it says", () => {
    const now = new Date("2026-12-25T06:00:00Z");
    const read = (message: string) => requestedSlot(message, now, "America/New_York", 60) !== null;
    expect(read("Could you come Thursday at 2pm?")).toBe(true);
    for (const unknown of ["zyx", "zyx zyx", "\u{1F44E}", "2", "<", "zyx's", "(zyx)"]) {
      for (const message of [`${unknown} Could you come Thursday at 2pm?`, `Could you come Thursday at 2pm? ${unknown}`, `Could you ${unknown} come Thursday at 2pm?`, `Could you come Thursday ${unknown} at 2pm?`, `${unknown}. Thursday at 2pm.`, `Thursday at 2pm, ${unknown}`]) {
        expect([message, read(message)]).toEqual([message, false]);
      }
    }
  });

  it("keeps a customer's words whole, and says so when a message is too long to keep", () => {
    expect(customerWords(`${"a".repeat(1_590)} only if`)).toMatch(/ only if$/);
    expect(customerWords("\u{1F525}".repeat(1_700))).toMatch(/\u{1F525} \[cut here: the message had 1700 characters\]$/u);
  });

  it("reads a weekday and a time in the business's time zone, across a daylight saving change", () => {
    const winter = requestedSlot("Saturday at 10am please", new Date("2026-12-11T12:00:00Z"), "America/New_York", 60);
    expect(winter?.startsAt.toISOString()).toBe("2026-12-12T15:00:00.000Z");
    const acrossChange = requestedSlot("how about sunday at 2:30pm", new Date("2026-03-05T12:00:00Z"), "America/New_York", 90);
    expect(acrossChange?.startsAt.toISOString()).toBe("2026-03-08T18:30:00.000Z");
    expect(acrossChange?.endsAt.toISOString()).toBe("2026-03-08T20:00:00.000Z");
    expect(requestedSlot("Saturday works", new Date(), "America/New_York", 60)).toBeNull();
  });

  // Friday, December 11, 2026, 7:00am in New York.
  const asked = (message: string) => requestedSlot(message, new Date("2026-12-11T12:00:00Z"), "America/New_York", 60)?.startsAt.toISOString() ?? null;

  it.each([
    ["Can you move it from Wednesday to Thursday at 2pm?", "2026-12-17T19:00:00.000Z"],
    ["Can you move it from Wednesday at 10am to Thursday at 2pm?", "2026-12-17T19:00:00.000Z"],
    ["I can't do 10am Wednesday, how about Tuesday at 3pm?", "2026-12-15T20:00:00.000Z"],
    ["I can\u2019t do Wednesday at 10am. Tuesday at 3pm?", "2026-12-15T20:00:00.000Z"],
    ["Not Saturday. Could we do Friday at 11am?", "2026-12-18T16:00:00.000Z"],
    ["10 a.m. on Saturday", "2026-12-12T15:00:00.000Z"],
    ["Saturday morning, at 10:30 am", "2026-12-12T15:30:00.000Z"],
    ["Could you come Saturday at 10am instead? I work weekdays.", "2026-12-12T15:00:00.000Z"],
    ["Can I change my appointment to Friday at 10am?", "2026-12-18T15:00:00.000Z"],
    ["pls move me to friday 9am", "2026-12-18T14:00:00.000Z"],
    ["Hey! Would Friday at 9am be ok instead?", "2026-12-18T14:00:00.000Z"],
    ["Sorry, something came up. Can we do Friday at 1pm?", "2026-12-18T18:00:00.000Z"],
    ["Hey there, can you come at 10am on Saturday?", "2026-12-12T15:00:00.000Z"],
    ["Thursday afternoon at 2pm", "2026-12-17T19:00:00.000Z"],
    ["Thursday at noon", "2026-12-17T17:00:00.000Z"],
    ["Hi,\nCould you do Thursday, at 2pm?\nThanks", "2026-12-17T19:00:00.000Z"],
    ["THURSDAY AT 2PM PLEASE", "2026-12-17T19:00:00.000Z"],
    ["can u do thurs 2 pm", "2026-12-17T19:00:00.000Z"],
    ["Thursday @ 2pm works for me", "2026-12-17T19:00:00.000Z"],
    ["Wednesday doesn't work, could we do Thursday at 2pm?", "2026-12-17T19:00:00.000Z"],
    ["Please move my visit from Wednesday at 10am to Thursday at 2pm", "2026-12-17T19:00:00.000Z"],
    ["Is it possible to come Thursday at 2pm?", "2026-12-17T19:00:00.000Z"],
    ["If possible, Thursday at 2pm", "2026-12-17T19:00:00.000Z"],
    ["Thursday at 12pm", "2026-12-17T17:00:00.000Z"],
  ])("reads the day the customer wants from %j", (message, expected) => {
    expect(asked(message)).toBe(expected);
  });

  it.each(["Please don't come Saturday at 10am", "Saturday at 10am or Sunday at 11am?", "Sunday at 25pm", "Sunday at 0am", "Sunday at 10:75am", "Can I come Saturday at 10?", "Thursday at 2pm does not work for me", "Is it true my visit is on Thursday at 2pm?", "They said Thursday at 2pm but I am not free, so please leave it", "10am on Saturday, January 9", "Saturday at 10am in two weeks", "Saturday at 10am. Actually no, Sunday", "Saturday at 10am or 2pm", "Next Saturday at 10am", ""])(
    "asks again, and guesses nothing, for %j",
    (message) => {
      expect(asked(message)).toBeNull();
    },
  );

  it("says what happened from the proposal's row in every state", () => {
    const row = { requested_starts_at: "2026-12-12T15:00:00Z", expires_at: "2026-12-11T19:00:00Z" };
    const before = new Date("2026-12-11T16:00:00Z");
    expect(proposalSentence({ ...row, status: "pending" }, "America/New_York", before)).toMatch(/is waiting for a supervisor, who has until Friday, December 11 at 2:00pm/);
    expect(proposalSentence({ ...row, status: "approved" }, "America/New_York", before)).toMatch(/was approved/);
    expect(proposalSentence({ ...row, status: "declined" }, "America/New_York", before)).toMatch(/was declined/);
    expect(proposalSentence({ ...row, status: "expired" }, "America/New_York", before)).toMatch(/got no decision by its deadline/);
    // Past the deadline, before the job runs, it already reads as declined.
    expect(proposalSentence({ ...row, status: "pending" }, "America/New_York", new Date("2026-12-11T20:00:00Z"))).toMatch(/got no decision/);
  });
});

describe("the Worker's configuration", () => {
  it("turns passkey sign-off off without a key or an origin, and never reads the relying party from a request", () => {
    expect(signoffConfigOf({})).toMatchObject({ ready: false, problem: "verifier_key_missing" });
    expect(signoffConfigOf({ PASSKEY_VERIFIER_KEY: "k".repeat(32) })).toMatchObject({ ready: false, problem: "app_origin_missing" });
    expect(signoffConfigOf({ PASSKEY_VERIFIER_KEY: "k".repeat(32), APP_ORIGIN: "https://approvals.example/x" })).toMatchObject({
      ready: true,
      relyingParty: { id: "approvals.example", origin: "https://approvals.example" },
    });
  });

  it("allows scripts from this origin only, with no inline script or style", () => {
    expect(CONTENT_SECURITY_POLICY).toBe("default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
  });

  it("tells Wrangler about a tunnel's address, and keeps the cron's test endpoint off there", () => {
    const planOf = (...settings: string[]): string =>
      spawnSync("make", ["-n", "dev", ...settings], { cwd: fileURLToPath(new URL("..", import.meta.url).href), encoding: "utf8" }).stdout;
    const tunnel = planOf("APP_ORIGIN=https://tunnel.example");
    expect(tunnel).toContain('--local-upstream "tunnel.example" --upstream-protocol https');
    expect(tunnel).not.toContain("--test-scheduled");
    expect(planOf()).toContain("--test-scheduled");
    expect(planOf()).not.toContain("--local-upstream");
  });
});

describe("a request the assistant can't finish", () => {
  const VISIT = { id: "v", service: "a chimney inspection", starts_at: "2027-03-10T15:00:00Z", ends_at: "2027-03-10T16:00:00Z", business_id: "b", customers: { phone: "+15555550142" } };
  /** A database that finds these visits, and answers each function with an error that has this code. */
  const fakeDatabase = (visits: readonly unknown[], codes: Readonly<Record<string, string>>) => {
    const calls: string[] = [];
    const query = (rows: readonly unknown[]): unknown =>
      new Proxy({}, { get: (_target, name) => (name === "then" ? (resolve: (answer: unknown) => void) => resolve({ data: rows, error: null }) : () => query(rows)) });
    const database = {
      from: (table: string) => query(table === "visits" ? visits : []),
      rpc: async (name: string) => {
        calls.push(name);
        return { data: null, error: { code: codes[name], message: "refused" } };
      },
    };
    return { database: database as unknown as SupabaseClient, calls };
  };
  const ask = (database: SupabaseClient) =>
    answerCustomer(database, { from: "+15555550142", message: "Thursday at 2pm please", timeZone: "America/New_York", now: new Date("2027-03-08T15:00:00Z") });

  it.each([
    ["no visit is found", [], {}, [], REPLIES.noVisit],
    ["the database refuses the move", [VISIT], { visit_reschedule: "P0002" }, ["visit_reschedule"], REPLIES.notMoved],
    ["the answer to the move is lost", [VISIT], { visit_reschedule: "" }, ["visit_reschedule"], REPLIES.moveNotConfirmed],
    ["the connection drops during the move", [VISIT], { visit_reschedule: "08006" }, ["visit_reschedule"], REPLIES.moveNotConfirmed],
    ["the database refuses the proposal", [VISIT], { visit_reschedule: "VL001", proposal_create: "P0001" }, ["visit_reschedule", "proposal_create"], REPLIES.notFiled],
    ["the answer to the proposal is lost", [VISIT], { visit_reschedule: "VL001", proposal_create: "" }, ["visit_reschedule", "proposal_create"], REPLIES.filingNotConfirmed],
  ] as const)("says what happened and what to do when %s", async (_when, visits, codes, calls, reply) => {
    const fake = fakeDatabase(visits, codes);
    expect(await ask(fake.database)).toBe(reply);
    expect(fake.calls).toEqual(calls);
  });

  it("never promises that a person will follow up", () => {
    for (const reply of Object.values(REPLIES)) {
      expect(reply).not.toMatch(/follow up|will call|get back to you/i);
      expect(reply).toContain("contact us");
    }
  });
});
