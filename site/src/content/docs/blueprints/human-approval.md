---
title: Human approval
description: Let a person approve what a Twilio Agent Connect agent may not decide alone. A proposal with a deadline, signed with a passkey the database checks.
---

<div class="blueprint-summary"><span class="pill pill-pattern">Pattern</span> <span class="state state-working">Built, tested locally</span><p>The blueprint is in the repository at <a href="https://github.com/busse/blueprints-for-twilio/tree/main/blueprints/human-approval-over-a2h"><code>blueprints/human-approval-over-a2h/</code></a>. Its tests run against a real local Postgres with a software passkey, and the passkey ceremony has run in a headless Chrome with a virtual authenticator. A person has approved one proposal with a real passkey. It calls no Twilio service.</p></div>

This pattern blueprint shows how an automated assistant asks a person to approve a request it isn't allowed to grant alone. The request becomes a proposal with evidence, a deadline, and a default. A supervisor approves or declines it with a passkey, and the database refuses any decision that doesn't carry a verified passkey assertion. The messages follow the [A2H (agent-to-human) protocol](https://github.com/twilio-labs/Agent2Human) v1.0, an open specification published by Twilio Labs, with two departures this page names. The assistant is a small rule-based one, and the blueprint calls no Twilio service. A platform blueprint such as Twilio Agent Connect on Cloudflare Workers can call it from its turn handler. It was cut from the approvals in Visitline, the working demo, and trimmed to one scenario.

This project is independent and is not affiliated with or endorsed by Twilio.

## Watch it in 90 seconds

<video class="page-film" controls playsinline preload="none" width="1080" height="1920" poster="/film/human-approval-poster.jpg" aria-label="A customer asks for a Saturday visit, and a supervisor approves it with a passkey. 1 minute 30 seconds, with sound and captions in the picture."><source src="/film/human-approval.mp4" type="video/mp4"><track kind="captions" src="/film/human-approval.en.vtt" srclang="en" label="English"></video>

A customer asks for a Saturday, which the rules don't allow without a supervisor. The assistant asks one, who approves with a passkey, and the visit moves. The people and the firm are made up, software plays the passkey, and the voice is made by a computer.

## Know before you use it

- It doesn't include the Agent Connect SDK, and it calls no Twilio service. You call it from your own agent.
- The database can't check a passkey's signature itself. The Worker checks it and vouches for it under a key the two share, so protect that key.

## Scenario

Mark Becker asks Quillfeather Chimney Sweeps, a fictional business, to move his Wednesday chimney inspection to Saturday at 10am. Quillfeather doesn't book weekends without a supervisor's approval. The assistant files a proposal with his own words as evidence and tells him a supervisor has 4 hours to decide, and that the visit stays as booked if nobody does. Greg Porter, a supervisor, approves it with his passkey, and the assistant tells Mark the visit moved.

## Claim

The database refuses a decision unless the Worker vouches, under a key the two share, that a valid passkey signed it, whatever page or client calls it. A challenge is single use and bound to one proposal, one decision, one person, and one business. Two concurrent requests with the same assertion decide once. The person who filed a proposal can't decide it. A proposal past its deadline takes its default.

## What it runs on

This is a pattern blueprint. It has been shown on Cloudflare Workers and Supabase only, and it hasn't been run on top of the Amazon Bedrock AgentCore or Microsoft Azure platform blueprints. The assistant's side takes a Supabase session and a message and returns a reply, so a platform blueprint's turn handler can call it. The supervisor's pages run on Cloudflare Workers, like the [Twilio Agent Connect on Cloudflare Workers](/blueprints/agent-connect-on-cloudflare-workers/) platform blueprint, with Supabase for the data and sign-in.

| Part | What it does |
|---|---|
| Proposals | The database computes the rules, the deadline, and the default, and the default can only be decline. |
| Passkey sign-off | WebAuthn in the browser, checked in the Worker with the Web Crypto API and no library |
| The Worker's attestation | The database decides only when the Worker vouches, with an HMAC under a key the two share, that a passkey assertion verified. It's unrelated to WebAuthn's own attestation statement. |
| Expiry | A cron every minute gives each proposal past its deadline its default. |
| A2H messages | The AUTHORIZE request, the RESPONSE with the passkey evidence, and the EXPIRED status |

In the architecture picture, two arrows reach the database: the assistant's proposal and the supervisor's attested decision.

![A customer texts the assistant, which files a proposal in Supabase. A supervisor's passkey assertion goes to the Approval pages on Cloudflare Workers, which send an attested decision to Supabase as the supervisor. A cron applies each expired proposal's default.](./human-approval.svg)

Follow the numbered steps down the lanes. The decision crosses three lanes before it counts: the passkey signs it, the Worker checks it, and the database checks the Worker.

![Five lanes from left to right, the customer, the assistant, Supabase, the Worker, and the supervisor with a passkey, with eleven numbered steps from the customer's request to the database recording the passkey-signed decision, and the default of decline if nobody decides.](./human-approval-approval-lanes.svg)

## Set it up

You need Node.js 24 or later, Make (on macOS it comes with the Xcode Command Line Tools), and either Docker with the Supabase CLI or a Mac with Apple silicon, where the database also runs without them. Chrome or Chromium runs the passkey ceremony with no device. You don't need a Twilio account. The blueprint's workshop guide times the path at about 30 minutes.

1. Run `git clone https://github.com/busse/blueprints-for-twilio.git`, then `cd blueprints-for-twilio/blueprints/human-approval-over-a2h`.
2. Run `make setup`.
3. Run `make db-start`, or `make db-start-direct` without Docker. It starts the blueprint's own Supabase stack on ports 54490 to 54499, so it runs next to any other local stack.
4. Run `make dev` and leave it running.
5. In a second terminal, run `make conversation`. Mark asks for Saturday, and the assistant files a proposal.
6. Run `make browser-demo`. A headless Chrome with a virtual passkey signs in as Greg, adds a passkey, and approves the proposal.
7. Run `make check`, then `make db-stop`.

## How the messages map to A2H

| A2H field | Value |
|---|---|
| `interaction_id` | The proposal's id, a UUIDv7 |
| `message_id` | A UUIDv7 stored with the proposal, so the RESPONSE's `responds_to` can name it |
| `principal_id` | The supervisor's user id, which isn't a phone number or an email address |
| `channel` | `sms`, the supervisor's number, and the deadline as `expires_at` |
| `ttl_sec` | Seconds left until the deadline, from 30 to 86,400 |
| `assurance` | `HIGH`, with the factor `passkey.webauthn.v1` |
| RESPONSE `evidence` | The WebAuthn assertion that signed the decision, kept with the proposal |
| `params.extensions` | The rule, the evidence, the recommendation, the booked and requested times, and the deadline default, which A2H v1.0 leaves to future work |

The blueprint departs from the specification in two places. It doesn't sign A2H messages with a JWS, because the request never leaves the system: the supervisor reads it on the Worker's own pages, and the RESPONSE's integrity comes from the passkey assertion and the database's check. Its approval link carries no token, by choice, because the link authorizes nothing on its own, and a token would make a text message a bearer credential.

## What its test proves

Against the blueprint's own local Supabase stack, with a software passkey that signs real ES256 assertions:

- A proposal filed from the customer's text is approved through the Worker's own routes with a passkey, and the RESPONSE's evidence verifies again afterward.
- Direct database calls with a forged, missing, or wrong-key attestation are refused, there's no session-only decision function, and a CHECK refuses a decision that names no passkey, even from the service role.
- A replayed challenge, a challenge pointed at another proposal, decision, person, or business, and two concurrent requests with one assertion each decide at most once.
- The filer is refused, and a proposal past its deadline refuses a sign-off started before it and then takes its default through the Worker's scheduled handler.

CI copies the blueprint to an empty directory, starts its stack, and runs every test there. Taking out the attestation check or the single-use check fails 2 of the claim test's 15 tests each, and taking out the filer check or the deadline check fails 1 each.

## Design decisions

### The database refuses any decision the Worker didn't vouch for

Postgres can't check a passkey's signature, so the Worker checks it and then signs an attestation under a key it shares with the database. A stolen session can't produce one. The alternative was giving the Worker the service role key to record decisions. We didn't choose it because a bug in one route could then decide anything. The tradeoff is a shared key to keep in step, and a log line that tells an operator when it isn't.

### We verify WebAuthn ourselves

This path needs two algorithms, no attestation, and user verification. A maintained library brings code this path never runs and its own dependencies. The tradeoff is that the verifier has to be right on its own. It doesn't check attestation statements, other algorithms, backup flags, or clones of synced passkeys, and a library is the better choice when you need any of those.

### Each challenge is single use and bound to one decision

The challenge is derived from a fresh nonce, the person, the business, the proposal, and the decision, and spent in the same transaction as the decision. The alternative was a random challenge bound only in the database. We derive it too because A2H asks that the challenge derive from the interaction id. The tradeoff is the same formula in SQL and TypeScript, which the Worker compares on every sign-off.

### An unanswered proposal is declined

CHECKs keep every default at decline. The alternative was a default each business could choose. We didn't offer it because a request nobody reviewed would take effect. The tradeoff is that a request a supervisor would have approved doesn't happen when they miss the deadline.

## What has run against real Twilio

This blueprint calls no Twilio service. Rows about Visitline, the working demo it was cut from, are labeled. The facts come from the repository's testing status page, `docs/testing-status.md`.

| What | Status |
|---|---|
| This blueprint on a Twilio account | Not run. It calls no Twilio service. |
| In Visitline, a request outside policy filed as a proposal during a phone call | Run on a real account by a person, on December 11, 2026. A request for a weekend filed a proposal for a supervisor by voice. Nobody has approved one. |
| A proposal decided with a passkey, refused without one, and declined at its deadline | Run automatically against a real local Postgres with a software passkey, in this blueprint's own CI job |
| The passkey ceremony in a browser | Run automatically against a virtual authenticator in a headless Chrome. Tested by a person once, on December 25, 2026: they added a real, synced passkey through an HTTPS tunnel and approved the waiting proposal with it. The device and browser weren't recorded. |
| In Visitline, passkey sign-off on an approval | Run automatically against a real local database with a software passkey, and in a headless Chrome. No person has tested it. |
| In Visitline, the approval text to a supervisor | Not run. It's built and tested automatically against a fake text sender, and no real sender is wired. Wiring a real sender is left to you, with your own carrier registration for US application-to-person messaging. No text has reached a real phone. |
| The README and the workshop guide, followed in a fresh copy | Run automatically against the local path, by an automated agent, twice: with Docker and its images already downloaded, and on December 25, 2026, without Docker. No person has followed them. |
| Deployment to Cloudflare | Not run |

## State

Built and tested locally in its own tests. A person has approved one proposal with a real passkey. It hasn't run on a real Cloudflare account or a hosted Supabase project.
