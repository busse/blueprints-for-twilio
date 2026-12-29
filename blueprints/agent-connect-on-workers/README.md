# Twilio Agent Connect on Cloudflare Workers

This blueprint runs Twilio Agent Connect on Cloudflare Workers for a developer who wants one assistant to answer a phone number's text messages and calls, with SMS handled in a Worker and each call held in a Durable Object through Twilio Conversation Relay.

This project is independent and is not affiliated with or endorsed by Twilio.

The `blueprints/agent-connect-on-workers` folder of [busse/blueprints-for-twilio](https://github.com/busse/blueprints-for-twilio) is the source of this blueprint, and any standalone copy such as `busse/blueprint-agent-connect-on-workers` is generated from it, so send issues and pull requests to busse/blueprints-for-twilio.

This is version 0.1.0. [CHANGELOG.md](CHANGELOG.md) says what changed in each version and what to do about it.

Bramblewick Bike Repair is a fictional company. All data in this repo is synthetic. The code was cut from Visitline, the working demo, which is a multi-tenant appointment assistant whose voice channel ran on a real Twilio account on December 10, 2026. This blueprint itself hasn't run on a real account yet.

## Know before you use it

- Each text is answered on its own. The assistant doesn't see earlier texts, so it can take a message on a call but not by text. A call keeps its turns until it ends. To give texts a history, load the earlier turns in `src/sms.ts`.
- A message a caller leaves isn't stored or forwarded. It stays in the Twilio conversation, and may appear in its Conversation Intelligence summary. To deliver it, add your own code to the `/intelligence-webhook` route.
- A live call's state is in memory only. We expect a deploy or a restart to end the call, and haven't tested it.

## Architecture

A caller texts or calls the shop's Twilio phone number. Twilio Conversation Orchestrator groups the messages into a conversation, links a Twilio Conversation Memory store, and sends the finished conversation to Twilio Conversation Intelligence for a summary. A text message reaches the Worker as a Conversation Orchestrator webhook, and the Agent Connect SDK sends the reply through the Conversation Orchestrator Actions API. A call reaches the Worker as a voice webhook, and Conversation Relay opens a WebSocket that the call's Durable Object holds until the call ends.

In the architecture picture, follow the two paths from the phone number: texts on the upper arrows, and calls on the WebSocket at the bottom.

![A caller texts or calls the shop's Twilio number. Texts reach the Worker through Twilio Conversation Orchestrator, and calls go by CallSid to a Durable Object that holds the Twilio Conversation Relay WebSocket. Both ask the assistant for each reply.](docs/architecture.svg)

The call sequence reads top to bottom. Watch the single-use token: the TwiML carries it, and the socket upgrade has to bring it back.

![A call in order: the signed voice webhook reaches the Worker, the Durable Object creates the conversation and returns TwiML with a single-use socket token, Conversation Relay opens the socket, each turn goes over it as text, and the end message and the action callback hang up.](docs/call-sequence.svg)

The lifecycle picture shows why the summary arrives soon after a call: the conversation closes when the call ends.

![A call's conversation in Twilio Conversation Orchestrator goes from created to active to closed when the call ends, and then Twilio Conversation Intelligence posts the summary to the Worker.](docs/conversation-lifecycle.svg)

The SMS flow, the call flow, the components, and the resources that setup creates are in [docs/architecture.md](docs/architecture.md).

## The pattern in 212 lines

Read these in order. They're the part of the blueprint that runs Agent Connect on Workers: routing without the SDK's server, the SMS turn, and one Durable Object per call.

| Order | File | Lines | What it holds |
|---|---|---|---|
| 1 | `src/worker.ts` | 55–63 | The Worker's routes for text messages, calls, and the summary |
| 2 | `src/agent-connect.ts` | 40–73 | Agent Connect instances built with no server, an SMS channel per isolate and a voice channel per call |
| 3 | `src/sms.ts` | 59–75, 104–120 | The SMS webhook handed to the SDK, held open until the reply goes out |
| 4 | `src/voice-webhooks.ts` | 53–58, 71–86 | Each call's webhooks and socket upgrade sent to the Durable Object named by its `CallSid` |
| 5 | `src/call-session.ts` | 98–124, 148–168, 178–201, 203–214 | The call object: the turn handler, the TwiML with the socket token, the accepted socket, and the hang-up |
| 6 | `src/call-token.ts` | 8–36 | The single-use token that binds the socket to its call |

That's 212 lines. Two adapters that let the SDK load on Workers (`src/node-style-socket.ts` and `src/ws-module-replacement.ts`, 82 lines) and the signature check (`src/signature.ts`, 216 lines) sit beside the pattern, and you can read them when you need the detail. Everything else is scaffolding: the fact sheet and the models (`src/assistant.ts` and `src/anthropic-model.ts`), the setup, status, teardown, and tunnel scripts, the fake Twilio in `test/claim/`, and the tests.

## What has run against real Twilio

| What | Status |
|---|---|
| Inbound phone calls to Visitline, the working demo whose voice wiring this blueprint was cut from | Run on a real account by a person, on December 10, 2026: five conversations on six calls. Again on December 11 and December 24, 2026. |
| Visitline's webhooks arriving signed with a shared signing key | Run on a real account by a person, on December 10, 2026, seen on the real calls |
| A caller interrupting a reply on a Visitline call | Run on a real account by a person, on December 11, 2026, with one `voice.interrupted` event |
| A Visitline call's conversation closing when the call ends, and its Twilio Conversation Intelligence summary | Run on a real account by a person, on December 11, 2026. The summary arrived 2 seconds after the call's receipt. |
| This blueprint's SMS and voice paths, in a copy of the blueprint | Run automatically against fakes, in its own CI job |
| A text message, in Visitline or in this blueprint | Run automatically against fakes only. The SMS path is built and tested, and it's left to you to switch on with your own carrier registration (US application-to-person messaging registration). No text has reached a real phone. |
| This blueprint on a real Twilio account | Not run |
| This blueprint's README followed by a person | Not run |
| A deployment to Cloudflare | Not run. Visitline has run only locally behind a tunnel. |

[What a person has tested](https://github.com/busse/blueprints-for-twilio/blob/main/docs/testing-status.md) is the source for each row.

## Security and production readiness

This blueprint is a reference for developers. It runs against a Twilio account with synthetic data, and it isn't hardened for production traffic.

What the blueprint does today:

- Checks the Twilio signature on every webhook, with the webhook signing key that setup creates, or with the auth token when the Worker has one
- Binds each Conversation Relay socket to its call with a single-use token, since, on the one real call observed, Twilio signed the socket upgrade with the auth token and not the signing key
- Keeps credentials in `.env`, which Git ignores and `make setup-environment` creates with owner-only permissions
- Sends the auth token to Twilio once, to create an API key, and once more to delete it, and uses the API key for everything else
- Masks the auth token, the API secret, the signing secret, and the model key in every line the scripts print
- Refuses to run any target that needs an account when `CI` is set
- Refuses to start the Agent Connect SDK unless its usage telemetry is off

A production deployment still needs a shared record of the events it has answered, rate limits, logging that leaves out conversation content, and a review of what each Twilio product stores. [SECURITY.md](SECURITY.md) has the details and says how to report a problem.

## Key highlights

| Highlight | What you get |
|---|---|
| Agent Connect without its server | The Worker mounts the SDK's SMS and voice channels itself, since the SDK's Fastify server doesn't run on Workers. |
| One Durable Object per call | The Conversation Relay socket and the SDK's call state live in one object for the whole call, named by the call's `CallSid`. |
| Signature checks that survive a tunnel | Every webhook is checked with the shared signing key, HMAC-SHA256 or HMAC-SHA1, against the public HTTPS address too. |
| A socket bound to its call | A single-use token in the TwiML ties the Conversation Relay socket to the signed incoming call. |
| A model behind one interface | A rule-based stand-in by default, with no key, and the Anthropic Messages API when you set one. |
| Repeatable setup and teardown | `make setup-twilio` creates the Twilio resources with an API key, and `make destroy` deletes them. |
| A tested claim | `test/claim.test.ts` runs the bundled Worker in Miniflare with zero real network egress, and CI runs it on every pull request and every push to `main`. |

## Scenario

Bramblewick Bike Repair answers its phone and its text messages with one assistant. A customer asks when the shop is open, where it is, or whether it does a repair such as brake adjustment, and the assistant answers from a small fact sheet. When the customer wants a person, the assistant offers to take a message.

## Claim

A text message and a phone call are both answered by Twilio Agent Connect running on Cloudflare Workers, with the call's Twilio Conversation Relay socket held in a Durable Object.

## Blueprint type

Platform blueprint. It connects Agent Connect to one platform, Cloudflare Workers, and pattern blueprints can run on top of it.

## What it runs on

Cloudflare Workers and Durable Objects. `make dev` runs the Worker on your machine with `wrangler dev`, `make tunnel` gives it a public HTTPS host through a Cloudflare quick tunnel, and `make deploy` publishes it to your Cloudflare account with `wrangler deploy`. Set the Worker's secrets first, as "Deploy it" in [WRITEUP.md](WRITEUP.md#deploy-it) describes.

## Prerequisites

- A [Twilio account](https://www.twilio.com/try-twilio) with a phone number that can take voice calls and SMS
- For texts to US phones, a number registered for A2P (application-to-person) 10DLC messaging or a verified toll-free number. Calls work without it.
- The Predictive and Generative AI/ML Features Addendum, accepted in the Twilio Console
- [Node.js](https://nodejs.org) 24 or later, which includes npm. CI uses 24. On 25, npm prints a warning about Vitest.
- Make. On macOS, it comes with the Xcode Command Line Tools (`xcode-select --install`).
- [cloudflared](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/), for `make tunnel`. A quick tunnel needs no Cloudflare account.
- A [Cloudflare account](https://dash.cloudflare.com/sign-up), only for `make deploy`
- An [Anthropic API key](https://console.anthropic.com), only if you want a real model in place of the stand-in

The addendum covers Conversation Intelligence, Conversation Memory, Enterprise Knowledge, Conversation Orchestrator, and Conversation Relay. Until the account accepts it, the first create call fails with HTTP 401. To accept it, open the Twilio Console and go to Orchestration, then Conversation Intelligence, then Intelligence configurations. On the "AI/ML Features" page, select the checkbox, then select **Save**. The services can take a few moments to become available. To opt out later, you contact Twilio support.

Twilio's [trial account page](https://www.twilio.com/docs/usage/tutorials/how-to-use-your-free-trial-account) (read December 11, 2026) says US and Canadian 10-digit long code (10DLC) numbers must be registered, and toll-free numbers verified, before they can send texts to US recipients. Completing A2P 10DLC registration needs a paid account, and registration can take days. Until your number is registered or verified, a text to it may get no reply, so start with a call. [Programmable Messaging and A2P 10DLC](https://www.twilio.com/docs/messaging/compliance/a2p-10dlc) explains the registration. The same trial page says a trial account can call or text only verified numbers.

Twilio rejects a webhook URL that isn't a public HTTPS address, and it checks them when setup creates the resources. A placeholder host such as `placeholder.example.com` doesn't resolve, so Twilio refuses it. Start the tunnel first and pass its host with `make setup-twilio DOMAIN=<host>`. Setup checks it before any request and saves it to `.env`.

## Quick start

```sh
git clone https://github.com/busse/blueprints-for-twilio.git && cd blueprints-for-twilio/blueprints/agent-connect-on-workers
make help                # List every target in workflow order
make setup-environment   # Check prerequisites, install dependencies, create .env
# Set section 1 of .env: Account SID, auth token, phone number, project name
# Accept the AI/ML Features Addendum in the Twilio Console (see Prerequisites)
make dev                 # Terminal 1: run the Worker on port 8790
make tunnel              # Terminal 2: start a quick tunnel and print its host
make setup-twilio DOMAIN=<tunnel-host>   # Terminal 3: create the Twilio resources and save their ids to .env
make update-webhooks     # Bind the phone number and point every webhook at the tunnel
# Stop make dev (Ctrl+C) and start it again, so the Worker reads the new values
make test                # Run the script tests and the claim test
make destroy             # Delete the Twilio resources that setup created
```

After setup, `make run-local` runs the Worker and the tunnel together in one terminal, in place of `make dev` and `make tunnel`. Add `DRY_RUN=1` to `make setup-twilio`, `make update-webhooks`, or `make destroy-twilio` to print the plan without sending a request.

## Set up

The [workshop guide](docs/workshop-guide.md) walks through each step with a time estimate. In short:

1. Fork this repo and clone your fork. Until the blueprint has its own repository, it lives in the `blueprints/agent-connect-on-workers/` directory of [busse/blueprints-for-twilio](https://github.com/busse/blueprints-for-twilio).
2. Run `make setup-environment` in this directory.
3. Set section 1 of `.env`. The setup targets write the values marked `[auto]`. Keep `PROJECT_NAME` to 19 characters or fewer, since setup adds a suffix to it for each resource and Twilio allows 32 characters in a name.
4. Accept the AI/ML Features Addendum in the Twilio Console, as described in "Prerequisites."
5. Run `make dev` in one terminal and `make tunnel` in another, and copy the host the tunnel prints.
6. Run `make setup-twilio DOMAIN=<host>`, then `make update-webhooks`. Setup is safe to run again if it stops partway. If setup stops with "Creating the webhook signing key failed", the account may not have webhook signing keys. Run both commands again with `SKIP_SIGNING_KEY=1`, and Twilio signs webhooks with the auth token.
7. Stop `make dev` with Ctrl+C and start it again.

## Try it

Start with a call, which works on a number that isn't registered for messaging.

1. Call the number. You hear "Hello, this is the automated assistant for Bramblewick Bike Repair. How can I help?"
2. Ask "Do you fix brakes?" The assistant says it does brake adjustment.
3. Ask "Can I leave a message?" and say your message. The assistant thanks you.
4. Start asking "What can you do?" and talk over the answer. The assistant stops speaking.
5. Say "That's all, goodbye." The assistant says goodbye and the call ends.
6. If the number is registered for messaging, text "What are your hours?" to it. The reply says the shop is open Tuesday to Saturday, 9am–6pm.

These steps describe what the code and the claim test do. Nobody has run them on a real account with this blueprint yet.

The terminal running `make dev` prints one `webhook.signature` line per request, and `voice.call_started`, `voice.socket_opened`, and `voice.call_ended` for the call. No log line holds what anyone said.

## Demo scenarios

### Seed data

The fact sheet is in `src/assistant.ts`. There's no database.

| Fact | Value |
|---|---|
| Company | Bramblewick Bike Repair |
| Opening hours | Tuesday to Saturday, 9am–6pm. Closed Sunday and Monday. |
| Address | 214 Larkspur Lane, Riverton |
| Repairs offered | Tune-ups, flat tire repair, brake adjustment, wheel truing, chain replacement |
| Repairs not offered | E-bike motor repair, custom painting |
| Shop number in the tests | +1 555-0100 |
| Caller number in the tests | +1 555-0142 |

### Suggested demo flow

1. Call the number, ask about the hours, then leave a message.
2. If the number is registered for messaging, text "Where are you?" and check that the reply gives the address.
3. Text "Do you repair e-bike motors?" and check that the reply says no.
4. Look for the end-of-conversation summary for that call in the Twilio Console under Conversation Intelligence. The call's conversation closes when the call ends, so the summary should follow soon after, and the Worker's log shows its `POST /intelligence-webhook`. Nobody has checked yet how soon it arrives with this blueprint, where it appears, or what it holds. In Visitline, a summary arrived 2 seconds after the call's receipt. A configuration made before this setting existed waits 30 minutes after the call. Run `make update-webhooks` to bring it up to date.

## What the test proves

`test/claim.test.ts` bundles the Worker with a Wrangler dry run, the way `make deploy` would, and runs the bundle in Miniflare with the real Agent Connect SDK and one Durable Object per call. It plays Twilio's side: each webhook is signed with a shared signing key, sent over `http://` and signed over `https://`, as a tunnel delivers it. It checks that a signed SMS event gets a reply through the Actions API and isn't answered twice, that a forged one is refused, and that a signed incoming call returns Conversation Relay TwiML. On the call, it checks that the socket upgrade is refused without the call token and accepted with it, that a caller prompt gets spoken tokens from the Durable Object, that an interrupt stops the reply, and that a goodbye sends the end message and the action callback hangs up. Every outbound request is answered by a fake inside the Worker, and Miniflare's `outboundService` records anything that escapes. The test asserts that it recorded nothing.

The other tests cover the setup scripts with a fake Twilio API. They check that setup sends the auth token only to create the API key, that a second run creates nothing, that a failed run resumes, that destroy removes everything setup created, and that no secret appears in the output.

None of this runs against a real Twilio or Cloudflare account. Run `make check` to run the type check and every test. Once the blueprint has its own repository, its CI runs the same on every pull request and every push to `main`. Today, the parent repository's CI copies the blueprint to an empty directory and runs it there.

## Project structure

```text
src/                      The Worker, the call's Durable Object, the signature check, and the assistant
test/                     Claim test in Miniflare, plus unit tests for the scripts
test/claim/               The claim test's Worker entry, fake Twilio, and Wrangler config
scripts/                  Setup, status, teardown, and tunnel scripts
docs/architecture.md      Components, the SMS and call flows, and the resources setup creates
docs/workshop-guide.md    Timed path from clone to a working conversation
.github/workflows/ci.yml  CI for this blueprint's own repository
.env.example              Every variable, in numbered sections, with empty values
wrangler.toml             The Worker, its Durable Object, and the two module aliases
Makefile                  Single entrypoint for every task
WRITEUP.md                The write-up: what we built and why
SECURITY.md               How to report a problem, and what production needs
COMPLIANCE.md             Models, services, licenses, and data handling
CONTRIBUTING.md           How to propose a change
AGENTS.md                 Guide for coding assistants that work in this repo
```

## References

- [Twilio Agent Connect TypeScript SDK](https://www.npmjs.com/package/twilio-agent-connect) (`twilio-agent-connect` 2.8.0)
- [Twilio Conversation Relay](https://www.twilio.com/docs/voice/twiml/connect/conversationrelay)
- [Conversation Relay WebSocket messages](https://www.twilio.com/docs/voice/conversationrelay/websocket-messages)
- [Webhook security](https://www.twilio.com/docs/usage/webhooks/webhooks-security) and [webhook shared keys](https://www.twilio.com/docs/usage/webhooks/webhook-shared-keys)
- [Twilio API keys](https://www.twilio.com/docs/iam/api-keys)
- [Cloudflare Durable Objects WebSockets](https://developers.cloudflare.com/durable-objects/best-practices/websockets/) and [Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/)
- [Wrangler](https://developers.cloudflare.com/workers/wrangler/) and [Cloudflare quick tunnels](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/do-more-with-tunnels/trycloudflare/)

## Affiliation

This project is independent and is not affiliated with or endorsed by Twilio.

## License

This blueprint is released under the MIT license, in [LICENSE](LICENSE). Its source is part of [Blueprints for Twilio](https://github.com/busse/blueprints-for-twilio/tree/main/blueprints/agent-connect-on-workers).
