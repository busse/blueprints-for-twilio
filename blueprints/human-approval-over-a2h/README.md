# Human approval over A2H

This blueprint shows a developer how an automated assistant asks a person to approve a request it isn't allowed to grant alone. The request becomes a proposal with evidence, a deadline, and a default. A supervisor approves or declines it with a passkey, and the database refuses any decision that doesn't carry a verified passkey assertion. The messages follow the [A2H (agent-to-human) protocol](https://github.com/twilio-labs/Agent2Human) v1.0, an open specification published by Twilio Labs, with two departures this page names.

This project is independent and is not affiliated with or endorsed by Twilio.

The `blueprints/human-approval-over-a2h` folder of [busse/blueprints-for-twilio](https://github.com/busse/blueprints-for-twilio) is the source of this blueprint, and any standalone copy such as `busse/blueprint-human-approval-over-a2h` is generated from it, so send issues and pull requests to busse/blueprints-for-twilio.

This is version 0.2.0. [CHANGELOG.md](CHANGELOG.md) says what changed in each version and what to do about it.

The assistant here is a small rule-based one, and the blueprint calls no Twilio service. It acts only when it knows every phrase in a message, and asks otherwise, so it asks about some plain requests too. Replace it with a model before customers use it, and test that model on `test/not-requests.ts`. A change within policy needs no approval, so a misread message can move a visit. A platform blueprint such as Twilio Agent Connect on Cloudflare Workers can call it from its turn handler. The code was cut from Visitline, the working demo, and trimmed to one scenario.

Quillfeather Chimney Sweeps and Brackenford Gutter Works are fictional businesses. All data in this repo is synthetic.

## Know before you use it

- It doesn't include the Agent Connect SDK, and it calls no Twilio service. You call it from your own agent.
- The database can't check a passkey's signature itself. The Worker checks it and vouches for it under a key the two share, so protect that key.

## Architecture

A customer texts the assistant and asks to move a visit to a Saturday. The assistant tries to reschedule, and the database refuses because the business doesn't book weekends without approval. The assistant files a proposal instead. A supervisor opens the proposal on the Worker's pages, selects **Approve proposal**, and confirms with a passkey. The Worker checks the passkey's signature, and the database checks the Worker's attestation, spends the single-use challenge, and records the decision. If nobody decides by the deadline, the Worker's cron applies the default, which can only be decline.

In the architecture picture, two arrows reach the database: the assistant's proposal and the supervisor's attested decision.

![A customer texts the assistant, which files a proposal in Supabase. A supervisor's passkey assertion goes to the Approval pages on Cloudflare Workers, which send an attested decision to Supabase as the supervisor. A cron applies each expired proposal's default.](docs/architecture.svg)

Follow the numbered steps down the lanes. The decision crosses three lanes before it counts: the passkey signs it, the Worker checks it, and the database checks the Worker.

![Five lanes from left to right, the customer, the assistant, Supabase, the Worker, and the supervisor with a passkey, with eleven numbered steps from the customer's request to the database recording the passkey-signed decision, and the default of decline if nobody decides.](docs/approval-lanes.svg)

[docs/architecture.md](docs/architecture.md) has the components, the decision's sequence, and where each check sits.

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

## Security and production readiness

This blueprint is a reference for developers. It runs on synthetic data, and it isn't hardened for production use.

What it does today:

- Refuses, in the database, any decision without the Worker's attestation (an HMAC we call the attestation, unrelated to WebAuthn attestation) that a passkey assertion verified
- Binds each decision challenge to one proposal, one decision, one person, and one business, lets it live 2 minutes, and spends it once, in the same transaction as the decision. A challenge to add a passkey lives 5 minutes.
- Refuses the person who filed a proposal at the start of a sign-off and at the decision
- Applies each proposal's default at its deadline, and a CHECK keeps the default from ever being approval
- Keeps the WebAuthn assertion that signed each decision, so it can be checked again later
- Takes the passkey's relying party from `APP_ORIGIN`, never from the request
- Serves one script, from its own origin, under a content security policy with no inline script

A production deployment still needs a real channel for the approval request, token refresh, rate limits, and a decision about the verifier key's storage and rotation. [SECURITY.md](SECURITY.md) has the details.

## Key highlights

| Highlight | What you get |
|---|---|
| Proposals with a deadline and a default | The database computes the rules, the deadline, and the default, and the default can only be decline. |
| Passkey sign-off | WebAuthn in the browser, checked in the Worker with the Web Crypto API and no library |
| Decisions need the Worker's attestation | Every decision needs the Worker's attestation, an HMAC under a key only the Worker and the database hold. It's unrelated to WebAuthn's own attestation statement. |
| Single-use, bound challenges | Each challenge names the proposal, the decision, the person, and the business. |
| A2H messages | The AUTHORIZE request, the RESPONSE with the passkey evidence, and the EXPIRED status, at `/approvals/<id>/a2h` |
| No account needed | Everything runs on your machine, and `make browser-demo` runs the passkey ceremony in a headless Chrome. |

## Scenario

Mark Becker has a chimney inspection with Quillfeather Chimney Sweeps on a Wednesday morning, and texts to ask for Saturday at 10am instead. Quillfeather doesn't book weekends without a supervisor's approval. The assistant files a proposal with Mark's own words as evidence and tells him a supervisor has 4 hours to decide, and that the visit stays as booked if nobody does. Greg Porter, a supervisor, approves it with his passkey, and the next time Mark asks, the assistant tells him the visit moved.

## Claim

The database refuses a decision unless the Worker vouches, under a key the two share, that a valid passkey signed it, whatever page or client calls it. A challenge is single use and bound to one proposal, one decision, one person, and one business. Two concurrent requests with the same assertion decide once. The person who filed a proposal can't decide it. A proposal past its deadline takes its default.

## Blueprint type

Pattern blueprint. It has been shown on Cloudflare Workers and Supabase only, and it hasn't been run on top of the Amazon Bedrock AgentCore or Microsoft Azure platform blueprints. The assistant's side (`src/assistant.ts`) takes a Supabase session and a message and returns a reply, so a platform blueprint's turn handler can call it:

```ts
import { answerCustomer } from "./src/assistant";

// In a platform blueprint's turn handler, with the business's agent session.
const reply = await answerCustomer(client, { from, message, timeZone, now: new Date() });
```

The approval pages run on Cloudflare Workers, like the [Twilio Agent Connect on Cloudflare Workers](../agent-connect-on-workers/) platform blueprint, and the passkey verifier (`src/webauthn.ts`) uses only the Web Crypto API, so it also runs in Node.js and other runtimes.

## What it runs on

Cloudflare Workers with Hono for the pages, and Supabase (Postgres and Supabase Auth) for the data. The local path runs the Worker with `wrangler dev` on port 8793 and a local Supabase stack, in Docker or, on a Mac with Apple silicon, without it. The Docker stack has its own project id, `human-approval-over-a2h`, and its own ports, 54490 to 54499, so it runs next to any other local stack without touching it.

## Prerequisites

- [Node.js](https://nodejs.org) 24 or later, which includes npm. CI uses 24. On 25, npm prints a warning about Vitest.
- Make. On macOS, it comes with the Xcode Command Line Tools (`xcode-select --install`).
- For the database, one of these:
  - [Docker](https://docs.docker.com/get-docker/), running, and the [Supabase CLI](https://supabase.com/docs/guides/cli), version 2.109.0 or later
  - A Mac with Apple silicon, and `make db-start-direct` wherever this page says `make db-start`
- Google Chrome or Chromium, for `make browser-demo` only

The local path needs no Twilio account, no Cloudflare account, and no model key.

## Quick start

Run these in this directory, whether it's a copy or the repo's `blueprints/human-approval-over-a2h`:

```sh
make help              # List every target in workflow order
make setup             # Check prerequisites and install dependencies
make db-start          # Start this blueprint's own Supabase stack, with the schema and seed
                       # Without Docker, on a Mac with Apple silicon: make db-start-direct
make dev               # Terminal 1: the Worker on http://localhost:8793
make conversation      # Terminal 2: ask for Saturday, which files a proposal, then ask what happened
make browser-demo      # Add a passkey and approve the proposal in a headless Chrome
make check             # Type check, then every test, the claim test included
make db-stop           # Stop this blueprint's stack and delete its data
```

## Set up

The [workshop guide](docs/workshop-guide.md) walks through each step with a time estimate. In short:

1. Run `git clone https://github.com/busse/blueprints-for-twilio.git`, then `cd blueprints-for-twilio/blueprints/human-approval-over-a2h`. If you already have a copy, change to its directory.
2. Run `make setup`.
3. Start the database. Every other target works the same with either one.
   - With Docker running, run `make db-start`. The first start downloads the Supabase images, which can take several minutes.
   - On a Mac with Apple silicon and no Docker, run `make db-start-direct`. The first start downloads Postgres, PostgREST, and Supabase Auth, about 160 MB in all, and refuses a file whose hash differs from the one in `scripts/direct-database.ts`. It keeps everything in `.direct-database/`, which git ignores.
4. Run `make dev` and leave it running.

## Try it

In a second terminal, with `make dev` running:

1. Run `make conversation`. Mark asks for Saturday at 10am, and the assistant says it asked a supervisor and gives the deadline. Then he asks what happened, and it's still waiting.
2. Approve it with a passkey, one of two ways:
   - Run `make browser-demo`. It launches a headless Chrome with a virtual passkey, signs in as Greg, adds a passkey, and approves the proposal, printing each page.
   - Or open `http://localhost:8793` in Chrome, Safari, or Edge on this computer, sign in as `greg@quillfeather.example` with `local-only-greg`, select **Passkeys**, then **Add a passkey**, and follow your browser's prompt. Then select **Approvals**, open the proposal, and select **Approve proposal**.
3. Run `make converse MESSAGE="What happened to my request?"`. The assistant says a supervisor approved it.
4. Open the proposal's **See this proposal as A2H messages** link. The RESPONSE carries the passkey assertion as evidence.

To see the default instead, run `make db-reset`, then `make conversation`, then `make deadline-passes`. It moves the waiting deadline to now on your local stack and runs the cron's handler, and the next `make converse MESSAGE="Any news?"` says the request got no decision and the visit stays as booked.

Passkeys need a secure context, which `http://localhost` counts as.

### Use your phone

A passkey is bound to the address it was made for, so a phone needs an HTTPS address that reaches your computer:

1. Start a tunnel to port 8793, for example with `cloudflared tunnel --url http://localhost:8793`. It prints an address.
2. Stop `make dev`, then start it with that address and no slash at the end: `make dev APP_ORIGIN=https://<your-address>`.
3. If no proposal is waiting, run `make conversation`.
4. Open the address on your phone, sign in as Greg, add a passkey, and approve the proposal.

Anyone with the address can sign in, because the sample passwords are in this repository. Use it with the sample data only, and stop the tunnel when you finish. `make browser-demo` and `make deadline-passes` need a plain `make dev`, without `APP_ORIGIN`.

## Demo scenarios

### Seed data

The seed is in `supabase/seed.sql`. Every password works on the local stack only.

| Person | Business | Role | Sign-in |
|---|---|---|---|
| Dana Cooper | Quillfeather Chimney Sweeps | Admin | `dana@quillfeather.example`, `local-only-dana` |
| Greg Porter | Quillfeather Chimney Sweeps | Supervisor | `greg@quillfeather.example`, `local-only-greg` |
| Beth Carter | Both businesses | Supervisor | `beth@quillfeather.example`, `local-only-beth` |
| Tina Baker | Quillfeather Chimney Sweeps | Scheduler, who can file but not decide | `tina@quillfeather.example`, `local-only-tina` |
| Scheduling assistant | Quillfeather Chimney Sweeps | Agent | `assistant@quillfeather.example`, used by `make converse` |
| Carl Dixon | Brackenford Gutter Works | Supervisor | `carl@brackenford.example`, `local-only-carl` |

Beth decides for one business at a time, because a passkey belongs to one business. The **Switch to** button at the top of each page changes which.

Mark Becker (+1 555-0142) has a chimney inspection on Wednesday of next week at 10:00am. Quillfeather books weekdays from 8:00am to 5:00pm, no weekends without approval, and gives a supervisor 4 hours to decide.

### Suggested demo flow

1. File the Saturday request with `make conversation`.
2. Try to sign in as Tina Baker, a scheduler. The pages refuse her, since only supervisors and admins decide.
3. Approve Mark's request as Greg with a passkey, and read the A2H RESPONSE.
4. Reset, file again, and let the deadline pass with `make deadline-passes`.

## How the messages map to A2H

`src/a2h.ts` turns a proposal into an A2H AUTHORIZE request addressed to the supervisor who opens it, a passkey decision into a RESPONSE, and an expired proposal into an EXPIRED status. The field names come from the spec files `a2h_framework.md` and `a2h-protocol.yaml` in the [A2H repository](https://github.com/twilio-labs/Agent2Human), read at commit `961143a`.

| A2H field | Our value | Source |
|---|---|---|
| `interaction_id` | `proposals.id`, a UUIDv7 the database makes | Spec |
| `message_id` | `proposals.a2h_request_message_id`, a UUIDv7 | Spec |
| `type` | `AUTHORIZE` | Spec |
| `agent_id` | `quillfeather.scheduling-assistant`, fixed in this blueprint even for Brackenford's proposals | Spec field, our value. The spec's examples use a DID. |
| `principal_id` | The supervisor's Supabase Auth user id, which isn't a phone number or an email address | Spec |
| `channel.type`, `channel.address` | `sms`, and `tel:` plus `approval_numbers.phone` | Spec |
| `channel.expires_at` | `proposals.expires_at` | Spec |
| `render.title`, `render.body` | "Decision needed", and a text that names the business, the deadline, and the link | Spec |
| `ttl_sec` | Seconds left until the deadline, from 30 to 86,400 | Spec. A deadline can be up to 2,880 minutes away, longer than the maximum TTL, so the real deadline is also in `channel.expires_at`. |
| `assurance` | `HIGH`, with the factor `passkey.webauthn.v1` | Spec |
| `explanation_bundle.why` | `proposals.rules`, in words | Spec |
| `params.extensions.proposal` | The rule, everything in `proposals.evidence` as text, `proposals.recommendation`, and the booked and requested start and end | Extension. The spec's `params` takes any fields. |
| `params.extensions.deadline_default` | `proposals.default_outcome`, always `DECLINE` | Extension. A2H v1.0 lists conditional defaults as future work. |
| RESPONSE `responds_to` | `proposals.a2h_request_message_id` | Spec |
| RESPONSE `decision`, `decided_at` | `APPROVE` or `DECLINE` from `proposals.status`, and `proposals.decided_at` | Spec |
| RESPONSE `evidence` | `passkey.webauthn.v1`, with `proposals.decided_assertion` as the proof | Spec |
| EXPIRED status | `state` `EXPIRED` and `error.code` `ERR.EXPIRED` when `proposals.status` is `expired`. The outcome is an extension. | Spec, with an extension |

The WebAuthn challenge is derived from the interaction id as the spec requires: it's the SHA-256 of a purpose tag, a database nonce, the person, the business, the proposal (the interaction id), and the decision.

### Two departures from the specification

- No JWS. The spec asks for a detached JWS over every message, in the `signature` field. Nothing here signs A2H messages, so the field is left out. The request never leaves this system: the database holds the proposal, and the supervisor reads it on the Worker's own pages over HTTPS. The RESPONSE's integrity comes from the passkey assertion it carries and the database's attestation check. A gateway that relays these messages between parties would need the JWS.
- No token in the approval link. The spec's section 1.10.5 asks for a unique, unguessable, single-use token in each approval link. Our link names the proposal and carries no token, by choice. Opening it authorizes nothing: deciding needs a signed-in session and then a passkey bound to a single-use challenge for that proposal and that decision. A token would make the text message a bearer credential, so anyone who saw it on a shared phone or a locked screen would hold part of the authorization. Without one, a leaked link gives no access. The proposal can still be decided only once, which is what the spec's single-use rule protects.

## What the test proves

The claim is proven against this blueprint's own local Supabase stack, with a software passkey that signs real ES256 assertions:

- `test/claim.test.ts` files the proposal from Mark's text and approves it through the Worker's own routes with a passkey. Then it calls the database directly: forged, missing, and wrong-key attestations are refused, there's no session-only decision function, a direct write is refused, and a CHECK refuses a decision that names no passkey, even from the service role. A replayed challenge, a challenge pointed at another proposal, decision, person, or business, and two concurrent requests with one assertion each decide at most once. The filer is refused, and a proposal past its deadline refuses a sign-off started before it and then takes its default through the Worker's scheduled handler.
- `test/database.test.ts` checks row-level security on every table, that no API role can write a table or call an internal function, that nobody reads a challenge or the verifier key, who reads a passkey, the 30-minute rule for adding one, the limit of 5 unfinished sign-offs, who may remove one, and that no deadline outlasts the requested time.
- `test/webauthn.test.ts` and `test/webauthn-hardening.test.ts` check the verifier with a software passkey, including every parsing rule from the security review of Visitline's verifier.
- `test/units.test.ts` checks the A2H messages, the requested slot across a daylight saving change and when a message names more than one day, and what the assistant says in each state.

CI copies the blueprint to an empty directory, starts its Supabase stack, and runs `make check`. Putting a flaw back fails the tests that guard against it: taking out the attestation check in `proposal_decide_signed` fails 2 of the claim test's 15 tests, taking out its single-use check fails 2, and taking out the filer check or the deadline check fails 1 each.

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

## What you can skip

The claim rests on the two migrations in `supabase/migrations/` more than on the TypeScript. On a first read you can skip `src/cbor.ts` (the byte, CBOR, and COSE key helpers the verifier uses), `src/pages.ts`, `src/passkey-script.ts`, and the registration half of `src/signoff.ts`. Read `src/webauthn.ts` and the decision half of `src/signoff.ts` to see what the Worker checks before it vouches for a passkey.

## Project structure

```text
src/                      The pages, the passkey verifier and its CBOR helpers, sign-off, the A2H mapping, the assistant, and the Worker entry
supabase/                 Local stack config, the schema and approvals migrations, and the seed
test/                     The claim test, the database test, the verifier tests, and the unit tests
scripts/                  The conversation, the deadline shortcut, the headless Chrome demo, the database without Docker, and the local stack's values
docs/architecture.md      Components, the decision's sequence, and where each check sits
docs/workshop-guide.md    Timed path from a fresh copy to an approved proposal
.github/workflows/ci.yml  CI for this blueprint's own repository
.env.example              The names a deployed Worker reads, with empty values
wrangler.toml             The deployable Worker and its cron
Makefile                  Single entrypoint for every task
WRITEUP.md                The write-up: what we built and why
SECURITY.md               How to report a problem, and what production needs
COMPLIANCE.md             Services, licenses, and data handling
CONTRIBUTING.md           How to propose a change
AGENTS.md                 Guide for coding assistants that work in this repo
```

## Deploy it

1. Create a Supabase project, link it with `supabase link --project-ref <ref>`, and run the two migrations with `supabase db push`. Create each person's account, the agent account the assistant signs in as, and their memberships as the service role in the SQL editor. No function or API role writes memberships, so `supabase/seed.sql` is the pattern to follow for those rows. Don't run the seed itself there. Its passwords and its verifier key are for the local stack only.
2. Generate a verifier key of at least 32 characters, for example `openssl rand -hex 32`, and store it as the service role with `select public.passkey_verifier_key_set('<key>');`.
3. Sign Wrangler in with `npx wrangler login`, and set each name in `.env.example` as a Worker secret with `npx wrangler secret put <name>`. `PASSKEY_VERIFIER_KEY` is the same key, and `APP_ORIGIN` is the Worker's public HTTPS address.
4. Run `make deploy`. The cron in `wrangler.toml` applies defaults every minute.

None of these steps has run for this blueprint.

## References

- [A2H (agent-to-human) protocol](https://github.com/twilio-labs/Agent2Human)
- [Web Authentication Level 3](https://www.w3.org/TR/webauthn-3/) and [passkeys on web.dev](https://web.dev/articles/passkey-registration)
- [Chrome DevTools Protocol WebAuthn domain](https://chromedevtools.github.io/devtools-protocol/tot/WebAuthn/)
- [Supabase row-level security](https://supabase.com/docs/guides/database/postgres/row-level-security) and [local development](https://supabase.com/docs/guides/local-development)
- [Cron Triggers](https://developers.cloudflare.com/workers/configuration/cron-triggers/) and [Wrangler](https://developers.cloudflare.com/workers/wrangler/)

## Affiliation

This project is independent and is not affiliated with or endorsed by Twilio.

## License

This blueprint is released under the MIT license, in [LICENSE](LICENSE). Its source is part of [Blueprints for Twilio](https://github.com/busse/blueprints-for-twilio/tree/main/blueprints/human-approval-over-a2h).
