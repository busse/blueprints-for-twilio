---
title: Twilio Agent Connect on Cloudflare Workers
description: Answer a phone number's texts and calls with Twilio Agent Connect on Cloudflare Workers, with each live call held in a Durable Object.
---

<div class="blueprint-summary"><span class="pill pill-platform">Platform</span> <span class="state state-working">Built, tested against fakes</span><p>The blueprint is in the repository at <a href="https://github.com/busse/blueprints-for-twilio/tree/main/blueprints/agent-connect-on-workers"><code>blueprints/agent-connect-on-workers/</code></a>. It hasn't run on a real Twilio or Cloudflare account as its own project yet.</p></div>

This platform blueprint runs Twilio Agent Connect on Cloudflare Workers. One assistant answers a phone number's text messages in a Worker, and holds each phone call in its own Durable Object through Twilio Conversation Relay. It was cut from Visitline, the working demo, and trimmed to one fictional shop with no database.

This project is independent and is not affiliated with or endorsed by Twilio.

## Know before you use it

- Each text is answered on its own. The assistant doesn't see earlier texts, so it can take a message on a call but not by text. A call keeps its turns until it ends. To give texts a history, load the earlier turns in `src/sms.ts`.
- A message a caller leaves isn't stored or forwarded. It stays in the Twilio conversation, and may appear in its Conversation Intelligence summary. To deliver it, add your own code to the `/intelligence-webhook` route.
- A live call's state is in memory only. We expect a deploy or a restart to end the call, and haven't tested it.

## Scenario

Bramblewick Bike Repair, a fictional shop, answers its phone and its text messages with one assistant. A customer asks when the shop is open, where it is, or whether it does a repair such as brake adjustment, and the assistant answers from a small fact sheet. When the customer wants a person, the assistant offers to take a message.

## Claim

A text message and a phone call are both answered by Twilio Agent Connect running on Cloudflare Workers, with the call's Twilio Conversation Relay socket held in a Durable Object.

## What it runs on

Cloudflare Workers and Durable Objects, with the `twilio-agent-connect` 2.8.0 SDK, unpatched. On the Twilio side it uses a phone number, Twilio Conversation Orchestrator, Twilio Conversation Memory, Twilio Conversation Intelligence, and Conversation Relay.

In the architecture picture, follow the two paths from the phone number: texts on the upper arrows, and calls on the WebSocket at the bottom.

![A caller texts or calls the shop's Twilio number. Texts reach the Worker through Twilio Conversation Orchestrator, and calls go by CallSid to a Durable Object that holds the Twilio Conversation Relay WebSocket. Both ask the assistant for each reply.](./agent-connect-on-cloudflare-workers.svg)

The call sequence reads top to bottom. Watch the single-use token: the TwiML carries it, and the socket upgrade has to bring it back.

![A call in order: the signed voice webhook reaches the Worker, the Durable Object creates the conversation and returns TwiML with a single-use socket token, Conversation Relay opens the socket, each turn goes over it as text, and the end message and the action callback hang up.](./agent-connect-on-cloudflare-workers-call-sequence.svg)

The lifecycle picture shows why the summary arrives soon after a call: the conversation closes when the call ends.

![A call's conversation in Twilio Conversation Orchestrator goes from created to active to closed when the call ends, and then Twilio Conversation Intelligence posts the summary to the Worker.](./agent-connect-on-cloudflare-workers-conversation-lifecycle.svg)

| Part | What it does |
|---|---|
| Worker | Checks every request's signature and routes it, and answers text messages itself |
| Call object | One Durable Object per call, named by its `CallSid`, that holds the socket and the SDK's call state |
| Assistant | The fact sheet and the model: a rule-based stand-in by default, or the Anthropic Messages API when you set a key |

`make dev` runs the Worker on your machine with `wrangler dev`, `make tunnel` gives it a public HTTPS host through a Cloudflare quick tunnel, and `make deploy` publishes it to your Cloudflare account. Pattern blueprints can run on top of it.

## Set it up

You need a Twilio account with a phone number that takes voice calls and SMS, the Predictive and Generative AI/ML Features Addendum accepted in the Twilio Console, Node.js 24 or later, Make (on macOS, it comes with the Xcode Command Line Tools, `xcode-select --install`), and cloudflared. A quick tunnel needs no Cloudflare account, and the stand-in model needs no key. The blueprint's workshop guide estimates about an hour. Nobody has run it from start to finish on a real account yet.

Texts to US phones need a number registered for application-to-person (A2P 10DLC) messaging or a verified toll-free number. The SMS path is built and tested against fakes, and switching it on with your own registration is left to you. Twilio's [trial account page](https://www.twilio.com/docs/usage/tutorials/how-to-use-your-free-trial-account) (read December 11, 2026) says 10DLC numbers must be registered, and toll-free numbers verified, before they can text US recipients, and that A2P 10DLC registration needs a paid account. Registration can take days. Calls work without it, so start with a call. The same page says a trial account can call or text only verified numbers.

1. Run `git clone https://github.com/busse/blueprints-for-twilio.git`, then `cd blueprints-for-twilio/blueprints/agent-connect-on-workers`.
2. Run `make setup-environment`. It installs the dependencies and creates `.env`.
3. Set section 1 of `.env`: the Account SID, the auth token, the phone number, and a project name of 19 characters or fewer.
4. Accept the AI/ML Features Addendum. Until the account accepts it, the first create call fails with HTTP 401.
5. Run `make dev` in one terminal and `make tunnel` in another, and copy the host the tunnel prints.
6. Run `make setup-twilio DOMAIN=<host> DRY_RUN=1` to see the plan, then `make setup-twilio DOMAIN=<host>` and `make update-webhooks`. Setup saves the host to `.env`, and `make update-webhooks` reads it from there, or takes `DOMAIN=<host>`.
7. Stop `make dev` and start it again, so the Worker reads the new values.
8. Call the number and ask "Do you fix brakes?" If the number is registered for messaging, text "What are your hours?" to it too.

`make destroy` deletes the Twilio resources that setup created. The phone number stays on your account.

## What its test proves

`test/claim.test.ts` bundles the Worker with a Wrangler dry run, the way `make deploy` would, and runs the bundle in Miniflare with the real Agent Connect SDK and one Durable Object per call. It plays Twilio's side, with each webhook signed with a shared signing key, sent over `http://` and signed over `https://`, as a tunnel delivers it. It checks:

- That a signed SMS event gets a reply through the Conversation Orchestrator Actions API and isn't answered twice, and that a forged one is refused
- That a signed incoming call returns Conversation Relay TwiML
- That the socket upgrade is refused without the call token and accepted with it
- That a caller prompt gets spoken tokens from the Durable Object, and that an interrupt stops the reply
- That a goodbye sends the end message, and that the action callback hangs up

Every outbound request is answered by a fake inside the Worker, and the test asserts that nothing escaped. The other tests cover the setup scripts with a fake Twilio API. None of this runs against a real Twilio or Cloudflare account. CI copies the blueprint to an empty directory and runs `make setup`, `make test`, and `make check` there.

## Design decisions

### We mount the SDK's channels in the Worker in place of its server

The SDK's own server is built on Fastify and listens on a port, and Workers doesn't run a listening Node.js server. The Worker routes each request to the SDK class that handles it. The alternative was to run the SDK's server somewhere else, such as a container. We didn't choose it because a second host would mean a second deployment and a second bill.

The tradeoff is that we do the server's work ourselves, and the bundle needed fixes. `wrangler.toml` aliases `pino` to its Node build and `ws` to a small replacement module, and a wrapper gives a Workers WebSocket the part of the Node `ws` interface the SDK uses. Visitline's local tests showed each failure on December 10, 2026.

### We hold the SMS webhook open until the reply goes out

`processWebhook()` returns before the SDK's `onMessageReady` callback finishes, so the Worker waits for the turn before it answers 200. Visitline answers first and runs the turn under `ctx.waitUntil`. We chose the plainer path here because a reply from the fact sheet takes milliseconds. The tradeoff is that a slow model makes Twilio wait, and a webhook that waits too long can be retried.

The Worker remembers answered event ids in one isolate's memory only. A retry that lands on another isolate gets a second reply, so a production app needs a shared record of processed events.

### We hold each call in a Durable Object that never hibernates

A Durable Object named by the `CallSid` gives the call one place to live, so the incoming-call webhook, the socket upgrade, and the action callback all reach it. The object accepts the socket with `accept()`. The alternative was hibernation, which bills no duration while the object is idle. We didn't choose it because the SDK keeps its call state in memory, and an evicted object would lose it mid-call.

The tradeoff is cost. Cloudflare's Durable Objects pricing page (last modified November 13, 2026, read December 10, 2026) says an accepted WebSocket incurs duration charges for the whole time it's connected. [Costs](/costs/) has the arithmetic. To bound the cost of a call nobody ends, the object ends any call after 10 minutes.

### We bind the socket to its call with a single-use token

On a real call on December 10, 2026, Visitline saw Twilio sign the Conversation Relay socket upgrade with the account auth token, and every other request with the shared signing key. So a Worker that holds only the signing key can't check the upgrade's signature. The object puts a single-use token in the socket URL inside the TwiML, accepts one socket with it within 60 seconds, and refuses every other upgrade.

The alternative was to give the Worker the auth token and rely on the upgrade's signature alone. We didn't make that the only check because the auth token can do anything on the account, and a signature says nothing about which call a socket belongs to. The tradeoff is that, without the auth token, the token is the only gate on the socket, and it travels in a URL that a platform request log can show.

### We check webhook signatures against the public HTTPS address too

Behind a Cloudflare quick tunnel on December 10, 2026, `wrangler dev` received `http://` for requests Twilio had signed over `https://`. The Worker also tries the configured public HTTPS host, and every candidate is still checked against the secret. The alternative was to trust a forwarded-protocol header. We didn't choose it because any caller can set that header. The public host comes from configuration, which a caller can't change. The tradeoff is up to a dozen HMAC computations for a request.

### We call Twilio with an API key and check webhooks with a signing key

Setup sends the auth token once, to create an API key, and destroy sends it once more, to delete it. Everything else uses the key. Setup also creates a webhook signing key and a rule for the app's host. The alternative was the auth token everywhere. We didn't choose it because the auth token can't be scoped or revoked on its own. The tradeoff is that setup and destroy still need it, and the Worker needs it only for the stricter socket check.

### We keep only an end-of-conversation summary in Conversation Intelligence

On December 10, 2026, a real-time operator in Visitline posted 35 results in one 65-second call, the first conversation of the day. At about 9:45pm, the account's usage records showed $2.92 for the day, of which Twilio Conversation Intelligence was $2.36 (81%). This blueprint keeps the summary rule only. The alternative was no Conversation Intelligence configuration, which we didn't choose because the Conversation Orchestrator configuration links one and the summary is the record of the call. The tradeoff is no live signal during a call.

### We keep the model behind one function, with a rule-based stand-in by default

The stand-in answers from keywords and needs no key, so the blueprint and its claim test run with no model provider. The alternative was a model SDK with tool calls. We didn't choose it because a fact sheet this small fits in the system prompt. The tradeoff is that the stand-in understands only a few phrasings.

## What has run against real Twilio

| What | Status |
|---|---|
| Inbound phone calls to Visitline, the working demo whose voice wiring this blueprint was cut from | Run on a real account by a person, on December 10, 2026: five conversations on six calls. Again on December 11 and December 24, 2026. |
| Visitline's webhooks arriving signed with a shared signing key | Run on a real account by a person, on December 10, 2026, seen on the real calls |
| A caller interrupting a reply on a Visitline call | Run on a real account by a person, on December 11, 2026, with one `voice.interrupted` event |
| A Visitline call's conversation closing when the call ends, and its Twilio Conversation Intelligence summary | Run on a real account by a person, on December 11, 2026. The summary arrived 2 seconds after the call's receipt. |
| This blueprint's SMS and voice paths, in a copy of the blueprint | Run automatically against fakes, in its own CI job |
| A text message, in Visitline or in this blueprint | Run automatically against fakes only. Switching texts on is left to you, with your own carrier registration for US application-to-person messaging. No text has reached a real phone. |
| This blueprint on a real Twilio account | Not run |
| This blueprint's README followed by a person | Not run |
| A deployment to Cloudflare | Not run. Visitline has run only locally behind a tunnel. |

[What a person has tested](https://github.com/busse/blueprints-for-twilio/blob/main/docs/testing-status.md) is the source for each row.

## What a real account has confirmed

The blueprint itself hasn't run on a real Twilio or Cloudflare account. Its design comes from Visitline, whose voice wiring ran against a real Twilio account on December 10, 2026, through `wrangler dev` and a tunnel. Its SMS wiring has run against fakes only. The real calls showed these results:

- The voice webhook, the action callback, and Conversation Orchestrator's events arrived signed with the signing key, using HMAC-SHA256.
- The Conversation Relay socket upgrade arrived signed with the auth token.
- A Conversation Intelligence configuration with a placeholder host was refused with HTTP 400.
- A signing rule's operation stayed running for about 75 seconds.
- On December 11, 2026, with voice conversations closing when the call ends, the call's conversation closed when the caller hung up, and a Conversation Intelligence summary reached Visitline 2 seconds after the call's receipt.
- On the same day, line noise stopped Visitline's welcome greeting within a second, so this blueprint sets `welcomeGreetingInterruptible` to `none` and nothing can stop its greeting.

## What a real account hasn't confirmed

- The blueprint itself, on a real Twilio account or a real Cloudflare account
- An inbound text message through this SMS path, and the Actions API's answer to the reply
- An interrupt and an end message on a real call, and Twilio following the hang-up the action callback returns
- The signature on a socket upgrade whose URL has a query string
- The Conversation Intelligence summary payload in this blueprint's own handler, and which secret signs it
- A greeting that plays to the end on a real call with `welcomeGreetingInterruptible` set to `none`
- A whole call on Cloudflare in an object that holds an accepted socket, and the duration that call is billed

## State

Built and tested against fakes in its own tests. It was cut from Visitline, whose voice channel ran on a real Twilio account on December 10, 2026, and it hasn't run on a real account as its own project yet.
