# Blueprint template

<!-- Fill in: replace the title with what this blueprint builds, as a plain statement in sentence case. -->

<!-- Fill in: replace this sentence with one sentence that says what the blueprint builds with Twilio Agent Connect, and for whom. -->

This directory is a starting point for a blueprint, a small reference project with one repo, one scenario, and one write-up that shows a pattern with Twilio Agent Connect.

This project is independent and is not affiliated with or endorsed by Twilio.

<!-- Fill in: delete the next two paragraphs once every other "Fill in" marker is gone. -->

Copy this directory into a new repository, then replace every part marked "Fill in". Run `grep -rn --exclude-dir=node_modules --exclude-dir=.git "Fill in" .` to find them. As shipped, the template holds a placeholder scenario, a placeholder claim, a test that proves that claim, and setup and teardown scripts for the Twilio resources. It has no server yet.

Example Lantern Works is a placeholder fictional company. Replace it with your blueprint's own fictional company name. All data in this repo is synthetic.

## Architecture

<!-- Fill in: redraw the diagram for this blueprint. Keep the caller, each Twilio product the blueprint uses, and the blueprint's server. Remove any product it doesn't use. -->

A caller reaches a Twilio phone number by voice or SMS. Twilio Conversation Orchestrator groups the messages into a conversation, stores what it learns in Twilio Conversation Memory, and sends the conversation to Twilio Conversation Intelligence for analysis. The blueprint's server uses the Agent Connect SDK to answer the caller, and Twilio Conversation Relay carries the voice side of the call.

```mermaid
flowchart LR
    caller((Caller))
    subgraph twilio[Twilio]
        number[Phone number]
        relay[Conversation Relay]
        orchestrator[Conversation Orchestrator]
        memory[Conversation Memory]
        intelligence[Conversation Intelligence]
    end
    subgraph blueprint[Blueprint server]
        server[Agent Connect SDK]
    end
    caller -->|voice or SMS| number
    number -->|voice webhook| server
    number --> relay
    relay <-->|WebSocket| server
    number --> orchestrator
    orchestrator --> memory
    orchestrator --> intelligence
    orchestrator -->|status callbacks| server
    intelligence -->|webhook| server
    server -->|reads and writes| memory
```

The call flow, the components, and the resources that setup creates are in [docs/architecture.md](docs/architecture.md).

## Security and production readiness

<!-- Fill in: list what this blueprint protects against, and keep the list true. -->

This blueprint is a reference for developers. It runs against a Twilio account with synthetic data, and it isn't hardened for production traffic.

What the blueprint does today:

- Keeps credentials in `.env`, which Git ignores and `make setup-environment` creates with owner-only permissions
- Masks the auth token, the API secret, the webhook signing secret, and anything that looks like a key or token in every line the scripts print
- Creates a webhook signing key, so Twilio signs the blueprint's webhooks with a secret of its own ([docs/architecture.md](docs/architecture.md) says how a server should check it)
- Sends credentials only to `twilio.com` hosts, including the status URLs that setup polls
- Refuses to run any target that needs a Twilio account when `CI` is set
- Turns off the Agent Connect SDK's usage telemetry in `.env.example`

A production deployment still needs a secrets manager in place of `.env`, Twilio request signature validation on every webhook, rate limits, logging that leaves out conversation content, and a review of what each Twilio product stores. [SECURITY.md](SECURITY.md) has the details and says how to report a problem.

## Key highlights

<!-- Fill in: one row per thing a reader can take from this blueprint. Keep each description to a sentence or two. -->

| Highlight | What you get |
|---|---|
| One entrypoint | `make help` lists every target with a one-line description, in the order you run them. |
| Repeatable setup | `make setup-twilio` creates the Twilio resources through the API. A second run skips everything that exists, and a failed run picks up where it stopped. |
| Clean teardown | `make destroy` deletes every resource setup created and clears the ids from `.env`. |
| A tested claim | `test/claim.test.ts` proves the claim below, and CI runs it on every push. |
| Placeholder | Fill in what this blueprint's integration shows. |

## Scenario

<!-- Fill in: describe one scenario in two or three sentences. Name the fictional company, who contacts it, and what they want. -->

A customer contacts Example Lantern Works, and the agent's first message greets them by name and names the company.

## Claim

<!-- Fill in: write one sentence that test/claim.test.ts proves. Use the same wording as the test's describe block. -->

Every greeting names the customer and Example Lantern Works.

## Blueprint type

<!-- Fill in: write "Platform blueprint" or "Pattern blueprint", then one sentence that says what that means for this repo. -->

The template has no type yet. A platform blueprint connects Agent Connect to one platform. A pattern blueprint solves a problem that comes up on every platform, and its write-up names the platform blueprint it was shown on.

## What it runs on

<!-- Fill in: for a platform blueprint, name the platform. For a pattern blueprint, name and link the platform blueprint it was shown on, and say which platform blueprints it hasn't been run on. -->

As shipped, the template runs on Node.js alone. Once you add a server and a `start` script, `make run-local` runs it on your machine behind an ngrok tunnel. `make deploy` is a placeholder for the platform.

## Prerequisites

<!-- Fill in: add every account and tool a developer needs, with a link to where they get it. -->

- A [Twilio account](https://www.twilio.com/try-twilio) with a voice-capable phone number
- The Predictive and Generative AI/ML Features Addendum, accepted in the Twilio Console
- A public HTTPS host name for the webhook URLs, such as the host of your ngrok tunnel
- [Node.js](https://nodejs.org) 24 or later, which includes npm
- Make. On macOS, it comes with the Xcode Command Line Tools (`xcode-select --install`).
- [ngrok](https://ngrok.com/download), signed in with your authtoken, for `make run-local`

`make setup-environment` checks for Node.js, npm, and ngrok before it installs anything.

The addendum covers Conversation Intelligence, Conversation Memory, Enterprise Knowledge, Conversation Orchestrator, and Conversation Relay. Until the account accepts it, the first create call fails with HTTP 401. To accept it, open the Twilio Console and go to Orchestration, then Conversation Intelligence, then Intelligence configurations. On the "AI/ML Features" page, select the checkbox, then select **Save**. The services can take a few moments to become available. To opt out later, you contact Twilio support.

Twilio rejects a webhook URL that isn't a public HTTPS address, and it checks them when setup creates the resources. A placeholder host such as `placeholder.example.com` doesn't resolve, so Twilio refuses it. Pass your real host with `make setup-twilio DOMAIN=<your-ngrok-host>`. Setup checks it before any request and saves it to `.env`. `make run-local` points the webhooks at the tunnel's host again each time it starts.

## Quick start

```sh
git clone <your fork's URL> && cd <your fork>
make help                # List every target in workflow order
make setup-environment   # Check prerequisites, install dependencies, create .env
# Fill in section 1 of .env: Account SID, auth token, phone number, project name
# Accept the AI/ML Features Addendum in the Twilio Console (see Prerequisites)
make setup-twilio DOMAIN=<your-ngrok-host>   # Create the Twilio resources and save their ids to .env
make status              # Check which .env values are set, without sending a request
make run-local           # Run the blueprint behind a tunnel and point the webhooks at it
make test                # Run the unit tests and the claim test
make destroy             # Delete the Twilio resources that setup created
```

Add `DRY_RUN=1` to `make setup-twilio` or `make destroy-twilio` to print the plan without sending a request.

## Set up

<!-- Fill in: keep the path from fork to a working conversation under 60 minutes. Add steps only where the make targets can't do the work. -->

The [workshop guide](docs/workshop-guide.md) walks through each step with a time estimate. In short:

1. Fork this repo and clone your fork.
2. Run `make setup-environment`.
3. Fill in section 1 of `.env`. The setup targets write the values marked `[auto]`. Keep `PROJECT_NAME` to 19 characters or fewer. Setup adds a suffix to it for each resource name, and Twilio allows 32 characters in a name, so setup checks every name before its first request.
4. Accept the AI/ML Features Addendum in the Twilio Console, as described in "Prerequisites."
5. Run `make setup-twilio DOMAIN=<your-ngrok-host>`. It's safe to run again if it stops partway. It also creates the webhook signing key. On an account without that feature, add `SKIP_SIGNING_KEY=1`.

## Try it

<!-- Fill in: give the steps for a working conversation, and say what the developer should see or hear at each one. -->

The template has no conversation to try yet. Run the claim test to see it pass.

```sh
make test
```

## Demo scenarios

<!-- Fill in: replace the seed data and the demo flow with this blueprint's own. Use invented names and phone numbers from 555-0100 to 555-0199. -->

### Seed data

| Customer | Phone number | Account | Open request |
|---|---|---|---|
| Ada Park | +1 555-0101 | EL-1001 | Replace a lantern bulb |
| Rafael Ortiz | +1 555-0102 | EL-1002 | Change a delivery date |
| Mei Tan | +1 555-0103 | EL-1003 | None |

### Suggested demo flow

1. Call the Twilio phone number from the number listed for Ada Park.
2. Listen for the greeting, which names Ada Park and Example Lantern Works.
3. Ask about the open request, and check that the agent finds it.
4. If your number is registered for texts (US application-to-person messaging registration), hang up, then send an SMS from the same number to see the conversation continue.

## What the test proves

<!-- Fill in: say what test/claim.test.ts checks and why that proves the claim. Name anything the test doesn't cover. -->

`test/claim.test.ts` builds a greeting for several customer names and checks that each one contains the customer's name and the company name. Run `make check` to run the type check and every test, which is what CI runs on each push and pull request.

The other tests cover the setup scripts with a fake Twilio API, so they need no account and send no request. They check that a second setup run creates nothing, that a failed run resumes, that destroy removes everything setup created, and that no secret appears in the output. They also check that setup refuses a webhook host Twilio would reject, and that an account without the AI/ML Features Addendum gets the steps to accept it. They don't check the real Twilio API.

## Project structure

```text
src/                      Integration code. As shipped, greeting.ts builds the first message.
test/                     Claim test, plus unit tests for the scripts
scripts/                  Setup, status, and teardown scripts for the Twilio resources
docs/architecture.md      Components, call flow, and the resources setup creates
docs/workshop-guide.md    Timed path from clone to a working conversation
.github/workflows/ci.yml  CI for this blueprint's own repository
.env.example              Every variable, in numbered sections, with empty values
Makefile                  Single entrypoint for every task
WRITEUP.md                Outline for the blueprint's write-up
SECURITY.md               How to report a problem, and what production needs
COMPLIANCE.md             Models, services, licenses, and data handling
CONTRIBUTING.md           How to propose a change
AGENTS.md                 Guide for coding assistants that work in this repo
```

## References

<!-- Fill in: add links to the platform's documentation and to anything this blueprint builds on. Add the Agent Connect SDK package this blueprint installs. -->

- [Twilio Conversation Relay](https://www.twilio.com/docs/voice/twiml/connect/conversationrelay)
- [Twilio API keys](https://www.twilio.com/docs/iam/api-keys)
- [Webhook security](https://www.twilio.com/docs/usage/webhooks/webhooks-security)
- [Webhook shared keys](https://www.twilio.com/docs/usage/webhooks/webhook-shared-keys)

## Affiliation

This project is independent and is not affiliated with or endorsed by Twilio.

## License

<!-- Fill in: keep the MIT license and its LICENSE file, or name the license you chose and replace LICENSE. -->

This blueprint is released under the MIT license, in [LICENSE](LICENSE).
