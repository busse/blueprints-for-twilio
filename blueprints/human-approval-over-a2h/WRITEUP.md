# Ask a person before an assistant acts outside policy

An assistant that books visits will get requests it shouldn't grant on its own, like a Saturday visit at a business that doesn't work weekends. Saying no every time frustrates customers, and letting the model decide puts the business's rules in a prompt. We wanted a person in the loop, with the person's decision tied to one request, safe from a stolen session, and settled by a fixed default when nobody answers.

This project is independent and is not affiliated with or endorsed by Twilio.

We built that loop for a fictional chimney sweep, Quillfeather Chimney Sweeps. A request outside policy becomes a proposal with evidence, a deadline, and a default. A supervisor approves or declines it with a passkey, and the database refuses any decision that doesn't carry a verified passkey assertion. The messages follow the [A2H (agent-to-human) protocol](https://github.com/twilio-labs/Agent2Human) v1.0, an open specification published by Twilio Labs. The assistant is a small rule-based one, and the blueprint calls no Twilio service. The code was cut from Visitline, the multi-tenant working demo, and trimmed to one scenario: a weekend visit that needs a supervisor's approval. This pattern has been shown on Cloudflare Workers and Supabase only. It hasn't been run on top of the Amazon Bedrock AgentCore or Microsoft Azure platform blueprints.

## What we built

Mark Becker texts to move his Wednesday chimney inspection to Saturday at 10am. The assistant tries to reschedule, the database refuses because Quillfeather doesn't book weekends without approval, and the assistant files a proposal with his words as evidence. It tells him a supervisor has 4 hours to decide and that the visit stays as booked if nobody does. In the scenario, Greg Porter opens the proposal, selects **Approve proposal**, and touches his fingerprint sensor. The visit moves, and the next time Mark asks, the assistant reads the outcome from the proposal's row and tells him.

At the end, you'll have:

- A Worker on your machine (`make dev`) with the supervisor's pages and the cron that applies defaults
- A local Supabase stack where every decision goes through an audited function that checks a passkey attestation
- A headless Chrome run of the real passkey ceremony (`make browser-demo`), with no device needed
- Tests that prove the claim against real Postgres, at the database and through the Worker's routes

## How the pieces connect

1. The assistant, signed in to Supabase as the business's agent account, calls `visit_reschedule`. The database computes the policy rules in the business's time zone and refuses a weekend slot with `VL001`.
2. The assistant calls `proposal_create`. The database computes the rules again, copies the deadline and the default from the business's policy, and stores the customer's words as evidence. The proposal's id is a UUIDv7, which doubles as the A2H interaction id.
3. The supervisor signs in and opens the proposal. Selecting **Approve proposal** calls `passkey_decision_begin`, which refuses the wrong business, a role that can't decide, the filer, a closed proposal, or a passed deadline, and otherwise stores a single-use challenge bound to the proposal, the decision, the person, and the business.
4. The sign-off page's one script calls `navigator.credentials.get` with that challenge and posts the signed response as an ordinary form.
5. The Worker rebuilds the expected challenge from the URL and the session, and verifies the assertion against the supervisor's stored public key (`src/webauthn.ts`).
6. Only then, the Worker signs an attestation, an HMAC under a key it shares with the database (unrelated to the attestation statement in WebAuthn), and calls `proposal_decide_signed` on the supervisor's own session. The database checks the attestation, spends the challenge, checks the passkey and its counter, and decides, all in one transaction.
7. Every minute, the cron runs `proposals_expire_due`, which gives each proposal past its deadline its default.

In the architecture picture, two arrows reach the database: the assistant's proposal and the supervisor's attested decision.

![A customer texts the assistant, which files a proposal in Supabase. A supervisor's passkey assertion goes to the Approval pages on Cloudflare Workers, which send an attested decision to Supabase as the supervisor. A cron applies each expired proposal's default.](docs/architecture.svg)

Follow the numbered steps down the lanes. The decision crosses three lanes before it counts: the passkey signs it, the Worker checks it, and the database checks the Worker.

![Five lanes from left to right, the customer, the assistant, Supabase, the Worker, and the supervisor with a passkey, with eleven numbered steps from the customer's request to the database recording the passkey-signed decision, and the default of decline if nobody decides.](docs/approval-lanes.svg)

[docs/architecture.md](docs/architecture.md) draws this as a sequence and lists where each check sits.

## The pattern in 473 lines

Read these in order. They're the request, the proposal, the challenge, the Worker's check, the database's check, and the default.

| Order | File | Lines | What it holds |
|---|---|---|---|
| 1 | `src/assistant.ts` | 190–204 | The assistant tries a reschedule, and files a proposal when the database refuses it with `VL001` |
| 2 | `supabase/migrations/20261211300001_schema.sql` | 133–176 | The `proposals` table, with the CHECKs that keep the default at decline and make a decided row name a passkey |
| 3 | `supabase/migrations/20261211300002_approvals.sql` | 223–266 | `proposal_create`, which computes the rules, the deadline, and the default itself |
| 4 | `supabase/migrations/20261211300002_approvals.sql` | 171–196 | `proposal_for_decision`, the checks that run at the start of a sign-off and again at the decision |
| 5 | `supabase/migrations/20261211300002_approvals.sql` | 113–123, 145–169, 360–384 | The challenge's derivation, its single-use issue, and `passkey_decision_begin` |
| 6 | `src/signoff.ts` | 157–218 | `finishDecision`, the Worker's half: rebuild the challenge, verify the assertion, sign the attestation, call the database |
| 7 | `src/webauthn.ts` | 114–133, 287–333, 375–405 | The challenge's TypeScript twin, `verifyAssertion`, and the decision's attestation |
| 8 | `supabase/migrations/20261211300002_approvals.sql` | 125–143, 386–465 | The attestation check and `proposal_decide_signed`, which spends the challenge and decides in one transaction |
| 9 | `supabase/migrations/20261211300002_approvals.sql` | 469–492 | `proposals_expire_due`, which the cron runs to apply each default |

That's 473 lines, more than the 100 to 250 a pattern should take. The guarantee is split across two languages on purpose: Postgres can't check a passkey's signature, so the Worker checks it, and the database refuses anything the Worker didn't vouch for. Both halves are needed, the challenge formula and the attestation format appear once in each, and the decision function alone is 80 lines of checks.

The rest is scaffolding. That's the byte, CBOR, and COSE key helpers (`src/cbor.ts`), the registration half of `src/signoff.ts` and `src/webauthn.ts`, the pages, sign-in, and the passkey script, the A2H message mapping (`src/a2h.ts`), the other tables, row-level security, and grants, the local stack and seed, the scripts, and the tests.

## Design decisions

### The database refuses any decision the Worker didn't vouch for

Postgres can't check an ECDSA or RSA signature, so the Worker checks the passkey. That leaves a gap: anyone holding a supervisor's session token can call the database's functions directly, without the Worker. The Worker's attestation covers that gap. It's an HMAC-SHA256 over the challenge id, the challenge, the person, the business, the proposal, the decision, the passkey, the new counter, and the assertion itself, under `PASSKEY_VERIFIER_KEY`. The Worker holds the key as a secret, and the database holds it in `passkey_verifier`, which no API role can read. There's no other way to decide: no session-only function, no table write grant, and a CHECK on `proposals` that refuses a decided row without a passkey, even from the service role.

The alternative was to check everything in the Worker and give it the service role key to record the decision. We didn't choose it because then the request path holds a key that bypasses every rule, and a bug in one route could decide anything. With the attestation, every other rule (the business, the role, the filer, the deadline) still runs under the supervisor's own session and row-level security, and the key can only vouch for a passkey check.

The tradeoff is a shared secret to keep in step. If the Worker and the database hold different keys, every decision fails after the passkey itself checked out. The database says so with the hint `attestation_mismatch`, and the Worker logs `verifier_key_mismatch` with no secret in the line, so an operator can find it.

### We verify WebAuthn ourselves, in one file

`src/webauthn.ts` checks registrations and assertions with the Web Crypto API that Workers provide, plus a small CBOR decoder. The ceremony checks are in `src/webauthn.ts`, and the byte, CBOR, and COSE key helpers they use are in `src/cbor.ts`, about 590 lines in all with comments. Its tests sit next to it in `test/webauthn.test.ts` and `test/webauthn-hardening.test.ts`, with a software passkey that signs real ES256 and RS256 assertions. A security review of the verifier in Visitline probed it with crafted inputs, found nothing critical or high, and asked for stricter parsing. The repository doesn't record who did the review or when. Every one of those fixes is here: attestation "none" with an empty statement only, no trailing bytes after the attestation object or the authenticator data, no repeated CBOR map keys, public keys imported at registration so an off-curve point or a weak RSA key is refused, credential ids of 16 to 1,023 bytes, `crossOrigin` absent or false, reserved flag bits clear, and strict DER for ECDSA signatures.

We wrote it by hand because this blueprint needs a narrow slice of WebAuthn: two algorithms, no attestation, and user verification required. A library such as `@simplewebauthn/server`, which is well kept and runs on Workers, brings ASN.1 and attestation-format code this path never runs, plus its own dependencies to keep current.

What it doesn't check:

- Attestation statements, so it can't restrict which authenticator makes a passkey or check an authenticator's metadata
- Algorithms other than ES256 and RS256, such as EdDSA
- The backup eligibility and backup state flags, so it treats a synced passkey and a device-bound one the same
- Clones of synced passkeys, which report a counter of 0. A counter that moves backwards is refused, and 0 on both sides is allowed.
- Cross-origin iframes and `topOrigin`. A ceremony from an embedded frame is refused.
- Extensions, such as `credProps` or `largeBlob`

The tradeoff is that this code has to be right on its own. Use a maintained library instead when you need any of the checks above, when you need attestation for a policy about which devices may sign, when you support discoverable credentials and conditional sign-in with their extra edge cases, or when nobody on your team can review cryptographic parsing.

### Each challenge is single use and bound to one decision

A challenge is the SHA-256 of a purpose tag, a fresh database nonce, the person, the business, the proposal, and the decision. The database derives it, the Worker derives it again from the URL and the session, and the two must agree. A signature for one proposal can't decide another, an approval can't become a decline, and one person's challenge can't be spent by another. `proposal_decide_signed` locks the challenge row, checks it's unused and less than 2 minutes old, and marks it used in the same transaction as the decision, so two requests racing with one assertion decide once. A person can hold at most 5 unfinished challenges.

The alternative was a random challenge with the binding kept only in the database row. We chose to derive it as well because A2H asks that the WebAuthn challenge derive from the interaction id, and because the derivation lets the Worker refuse a mismatched assertion before it touches the database. The tradeoff is two implementations of one formula, SQL and TypeScript. The Worker compares them on every sign-off and stops if they drift.

### An unanswered proposal is declined

Every proposal stores its default, and CHECKs on `proposals` and `business_policies` make sure it's never approval. A decision at or after the deadline is refused, even before the cron runs, and the assistant reads a passed deadline as declined. The cron's `proposals_expire_due` then marks the proposal expired, writes an audit row with no actor, and leaves the visit as booked.

The alternative was a default each business could choose, including approval. We didn't offer it because a request nobody reviewed would then take effect, which defeats the point of asking. The tradeoff is that a request a supervisor would have approved doesn't happen when they miss the deadline, and the customer has to ask again.

### The person who filed a proposal can't decide it

`proposal_for_decision` runs the same checks at the start of a sign-off and at the decision, and the filer is refused at both with the hint `own_proposal`. The page hides the buttons on a proposal the reader filed. This matters when a supervisor files a request themselves, such as one taken on the phone.

The tradeoff is that a business with one supervisor can't approve what that supervisor filed. Another supervisor or an admin has to.

### We keep the assertion that signed each decision

`proposal_decide_signed` stores the verified WebAuthn assertion on the proposal, and the attestation covers its exact text. The A2H RESPONSE at `/approvals/<id>/a2h` carries it as the passkey evidence, so anyone with the passkey's public key can check the signature again later. The proposal keeps the challenge's nonce too, in `decided_nonce`. It rebuilds the challenge from the user, the business, the proposal, and the decision, which shows what was signed. The claim test does that. The proposal also keeps the passkey that signed, its name, and the visit's original time.

Visitline first recorded only which passkey signed, and has since adopted this change: it now stores the assertion too and shows a settled proposal's A2H request and response on a console page. The tradeoff is a few hundred bytes per decision, and an assertion that holds the passkey's credential id, which isn't secret.

### We leave out the JWS and the link token that A2H asks for

The spec asks for a detached JWS over every message. Nothing here signs A2H messages, because the request never leaves this system: the supervisor reads it on the Worker's own pages over HTTPS, and the RESPONSE's integrity comes from the passkey assertion it carries and the database's attestation check. A gateway that relays these messages between parties would need the JWS.

The spec's section 1.10.5 also asks for a unique, unguessable, single-use token in each approval link. Our link names the proposal and carries no token. Opening it authorizes nothing: deciding needs a signed-in session and then a passkey bound to a single-use challenge. A token would turn a text message into a bearer credential that anyone with the phone could use. The tradeoff is that a supervisor who isn't signed in has to sign in before deciding, and that this blueprint doesn't conform to A2H on these two points.

### The pages have one script and no fetch

WebAuthn runs only from a script, so the pages serve one file, `/passkey.js`. The content security policy allows scripts from this origin and nothing inline. The script asks the browser for a passkey, writes the response into hidden fields, and submits an ordinary form, so the policy needs no `connect-src` and every decision is a plain post the Worker can check.

The tradeoff is a full page load per step. A single-page app could make sign-off feel quicker, at the cost of a wider policy and a JSON API to secure.

### We left out the app's session-only path and its approval texts

Visitline keeps an older path that decides with the session alone, behind a per-business switch that's off by default, and prepares an approval text for each supervisor. This blueprint has neither. Without a session path, every decision needs a passkey. The approval text is built as the A2H request's body, but nothing here sends it. In Visitline, the text is built and tested automatically against a fake sender, and no real sender is wired. Connecting one, and registering with carriers for US application-to-person messaging, is left to you. The tradeoff is that a supervisor finds out about a proposal by opening the pages, until you connect a channel.

### A failed request asks the customer to contact the business

When the assistant finds no visit, or can't move one or file a request, code writes a reply that says so and asks the customer to contact the business. It promises no follow-up, because nothing here tells a person. If the database's answer is lost, the reply says the change couldn't be confirmed, since it may have gone through.

The alternative was to record each failure for a person to see. The assistant can't write to any table, and the audit log accepts only the actions it lists, so that needs a migration, a new function, and a page to show the records. The tradeoff is that the customer has to make the next move, and the business doesn't learn that a request failed.

### We test against a full Supabase stack

The claim rests on Supabase Auth: a person signs in, the token rides every call, and the functions read `auth.uid()` and the token's `amr` claim. A plain Postgres service would have neither. The blueprint's stack has its own project id and ports, 54490 to 54499. The tradeoff is weight: Docker, a first start that pulls several images, and about 20 seconds per later start.

## What has run against real Twilio

This blueprint calls no Twilio service. Rows about Visitline, the working demo it was cut from, are labeled. The facts come from the repository's testing status page.

| What | Status |
|---|---|
| This blueprint on a Twilio account | Not run. It calls no Twilio service. |
| In Visitline, a request outside policy filed as a proposal during a phone call | Run on a real account by a person, on December 11, 2026. A request for a weekend filed a proposal for a supervisor by voice. Nobody has approved one. |
| A proposal decided with a passkey, refused without one, and declined at its deadline | Run automatically against a real local Postgres with a software passkey, in this blueprint's own CI job |
| The passkey ceremony in a browser | Run automatically against a virtual authenticator in a headless Chrome. Tested by a person once, on December 25, 2026: they added a real, synced passkey through an HTTPS tunnel and approved the waiting proposal with it. The device and browser weren't recorded. |
| In Visitline, passkey sign-off on an approval | Run automatically against a real local database with a software passkey, and in a headless Chrome. No person has tested it. |
| In Visitline, the approval text to a supervisor | Not run. It's built and tested automatically against a fake text sender, and no real sender is wired. Connecting one, and registering with carriers for US application-to-person messaging, is left to you. No text has reached a real phone. |
| The README and the workshop guide, followed in a fresh copy | Run automatically against the local path, by an automated agent, twice: with Docker and its images already downloaded, and on December 25, 2026, without Docker. No person has followed them. |
| Deployment to Cloudflare | Not run |

Automated tests cover the claim against a real local Postgres with a software passkey. Putting a flaw back fails the tests that guard against it: taking out the attestation check in `proposal_decide_signed` fails 2 of the claim test's 15 tests, taking out its single-use check fails 2, and taking out the filer check or the deadline check fails 1 each. The passkey ceremony has also run in a headless Chrome with a virtual authenticator, through the Worker under `wrangler dev`.

## What is not confirmed

- Passkey sign-off across devices and browsers. One person approved one proposal with a real passkey. Nobody has declined one that way.
- The blueprint on a real Cloudflare account or a hosted Supabase project, including the cron firing
- How the assistant reads real customers. Automated agents wrote the messages it was tested on, and it's a stand-in for a model
- Delivery of the A2H request through any channel, or any A2H gateway reading these messages

## Deploy it

The README's "Deploy it" section lists the steps: create the Supabase project, set the verifier key in the database and the Worker, set the secrets, and run `make deploy`. None of them has run for this blueprint.

## What to try

- Approve Mark's request with `make browser-demo`, then read the RESPONSE at `/approvals/<id>/a2h`.
- Run `make deadline-passes` on a fresh proposal, and ask the assistant what happened.
- Change `proposal_expiry_minutes` in `supabase/seed.sql`, run `make db-reset`, and file again.
- Change `LOCAL_VERIFIER_KEY` in the Makefile (the value `make dev` passes to the Worker as `PASSKEY_VERIFIER_KEY`), restart `make dev`, and watch the sign-off fail with the operator's log line.

## Affiliation

This project is independent and is not affiliated with or endorsed by Twilio.
