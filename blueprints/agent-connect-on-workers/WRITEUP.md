# Answer texts and calls with Twilio Agent Connect on Cloudflare Workers

A small business wants one assistant on its phone number that answers text messages and phone calls alike. The Twilio Agent Connect TypeScript SDK ships its own Node.js server, and Cloudflare Workers doesn't run that server, so the question is how to run Agent Connect on Workers at all, with a phone call's long-lived socket in the mix.

This project is independent and is not affiliated with or endorsed by Twilio.

We built a Worker that answers both channels for a fictional shop, Bramblewick Bike Repair. Text messages are answered in the Worker itself. Each phone call is held in its own Durable Object, which keeps the Twilio Conversation Relay socket open for the length of the call. Every observation below comes from Visitline, the working demo this blueprint was cut from. Its voice wiring ran against a real Twilio account on December 10, 2026, and its SMS wiring is built and tested against fakes only. Texts are left to you to switch on with your own carrier registration (US application-to-person messaging registration), so no text has reached a real phone. The blueprint itself is a trimmed copy of that wiring, and it has run only against the fakes in its own tests so far.

## What we built

A customer texts "What are your hours?" to the shop's number and gets the hours back by SMS. A customer who calls hears a greeting, asks whether the shop fixes brakes, and hears the answer spoken. They can interrupt, leave a message, and say goodbye, and the call ends.

At the end, you'll have:

- A Worker on your machine (`make dev`) behind a Cloudflare quick tunnel (`make tunnel`), or deployed with `make deploy`
- A Twilio phone number whose text messages and calls reach that Worker
- Twilio Conversation Orchestrator, Twilio Conversation Memory, and Twilio Conversation Intelligence resources that setup created through the API, and that `make destroy` deletes
- A claim test that runs the bundled Worker in the Workers runtime with no network

The assistant answers from a fact sheet in memory: opening hours, the address, and which repairs the shop does. By default it's a rule-based stand-in that needs no model key. Set `ASSISTANT_MODEL=anthropic` and an API key to use the Anthropic Messages API instead.

## How the pieces connect

A text message:

1. The customer texts the number. Twilio Conversation Orchestrator captures the message and posts a `COMMUNICATION_CREATED` event to the Worker at `POST /webhook`, signed with the shared signing key.
2. The Worker checks the signature and hands the JSON body to the SDK's SMS channel.
3. The SDK calls the Worker's `onMessageReady` handler with the text, and the assistant picks a reply.
4. The SDK sends the reply as a `SEND_MESSAGE` action through the Twilio Conversation Orchestrator Actions API, and Twilio delivers it by SMS.
5. The Worker answers the webhook with 200 once the reply has gone out.

A phone call:

1. The customer calls. Twilio posts the voice webhook to `POST /twiml`, signed.
2. The Worker checks the signature and sends the call to a Durable Object named by its `CallSid`.
3. The object builds an Agent Connect instance for the call, makes a single-use token, and returns TwiML that connects Conversation Relay to `wss://<host>/ws?callSid=…&callToken=…`.
4. Conversation Relay opens the socket. The Worker forwards the upgrade to the same object, which checks the token and accepts the socket.
5. Conversation Relay turns the caller's speech into text prompts. The object runs the assistant and streams the reply back as text tokens, which Conversation Relay speaks.
6. When the caller says goodbye, the object sends Conversation Relay's `end` message. Twilio posts the action callback, and the object answers with TwiML that hangs up.

In the architecture picture, follow the two paths from the phone number: texts on the upper arrows, and calls on the WebSocket at the bottom.

![A caller texts or calls the shop's Twilio number. Texts reach the Worker through Twilio Conversation Orchestrator, and calls go by CallSid to a Durable Object that holds the Twilio Conversation Relay WebSocket. Both ask the assistant for each reply.](docs/architecture.svg)

The call sequence reads top to bottom. Watch the single-use token: the TwiML carries it, and the socket upgrade has to bring it back.

![A call in order: the signed voice webhook reaches the Worker, the Durable Object creates the conversation and returns TwiML with a single-use socket token, Conversation Relay opens the socket, each turn goes over it as text, and the end message and the action callback hang up.](docs/call-sequence.svg)

The lifecycle picture shows why the summary arrives soon after a call: the conversation closes when the call ends.

![A call's conversation in Twilio Conversation Orchestrator goes from created to active to closed when the call ends, and then Twilio Conversation Intelligence posts the summary to the Worker.](docs/conversation-lifecycle.svg)

[docs/architecture.md](docs/architecture.md) draws both flows step by step.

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

## Design decisions

### We mount the SDK's channels in the Worker in place of its server

The SDK's own server, `TACServer`, is built on Fastify and listens on a port. Workers doesn't run a listening Node.js server, so we never start it. The Worker routes requests itself and hands each one to the SDK class that handles it: `SMSChannel.processWebhook` for the Conversation Orchestrator webhook, and `VoiceChannel.handleIncomingCall`, `handleWebSocketConnection`, and `handleTwilioProviderCallback` for a call. That's `src/agent-connect.ts`, `src/sms.ts`, and `src/call-session.ts`.

The alternative was to run the SDK's server somewhere else, such as a container, and keep Workers out of the call path. We didn't choose it because the point of this blueprint is the Workers platform, and a second host would mean a second deployment and a second bill.

The tradeoff is that we do the server's work ourselves, and three things about the bundle needed fixing:

- The SDK reads `pino.symbols` when it builds an API client, and the bundler picks pino's browser build, which doesn't have it. `wrangler.toml` aliases `pino` to its Node build. Without the alias, `TAC.create()` throws at once.
- The Conversation Relay provider compares `ws.readyState` with `WebSocket.OPEN` imported from `ws`, and the bundler picks a `ws` build that leaves it undefined. `wrangler.toml` aliases `ws` to `src/ws-module-replacement.ts`, which exports the four constants. Without it, the first spoken reply throws.
- The provider calls `ws.on(...)` on the socket it's given. `src/node-style-socket.ts` wraps a Workers WebSocket with the part of the Node `ws` interface the provider uses.

Visitline's local tests showed each of these failures on December 10, 2026. The whole SDK is still bundled, Fastify included, and a dry run of the bundle (`make bundle-check`) reported 10,747.61 KiB, or 1,063.25 KiB gzipped. Cloudflare's [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) page lists a 64 MiB uncompressed limit on the Free and Paid plans (dated November 25, 2026, read December 10, 2026).

We also hold the SMS webhook open until the reply has gone out. `processWebhook()` returns before the SDK's `onMessageReady` callback finishes, so a Worker that answered 200 at that point could stop before the reply was sent. The callback records the turn it starts, and the Worker waits for it. Visitline acknowledges first and runs the turn under `ctx.waitUntil`, which Cloudflare keeps alive for up to 30 seconds after the response. We chose the plainer path here because a reply from the fact sheet takes milliseconds. The tradeoff is that a slow model makes Twilio wait, and a webhook that waits too long can be retried.

The Worker remembers the SMS event ids it answered, so a retry that lands on the same isolate isn't answered twice. That memory belongs to one isolate. A retry that lands on another isolate, or arrives after this one restarts, gets a second reply. A production app needs a shared record of processed events, such as a database row claimed before the turn runs, because Workers spreads requests across isolates.

We don't pass Twilio's idempotency token to the SDK. It records the token before the reply goes out and keeps it when the reply fails, so it would drop Twilio's retry and the person would never get an answer. The Worker marks an event as answered only after the reply was sent. A retry that arrives while the first turn is still running gets a 503, so Twilio sends it again.

### We hold each call in a Durable Object that never hibernates

A call is a long-lived Conversation Relay socket plus the SDK's in-memory state for it: the session, the conversation id, and the queue of prompts. A Worker request can't hold that for minutes, and two requests for one call can land on different isolates. A Durable Object named by the `CallSid` gives the call one place to live. The incoming-call webhook, the socket upgrade, and the action callback all reach the same object.

The object accepts the socket with `accept()`. The alternative was Durable Object hibernation (`ctx.acceptWebSocket()`), which lets the runtime evict the object between messages and bills no duration while it's idle. We didn't choose it because the SDK keeps its call state in memory, and an evicted object would lose it in the middle of a call.

The tradeoff is cost. Cloudflare's [Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) page (last modified November 13, 2026, read December 10, 2026) says "Calling accept() on a WebSocket in an Object will incur duration charges for the entire time the WebSocket is connected," and that duration is billed on 128 MB "regardless of actual usage." On Workers Paid it lists 400,000 GB-s a month included, then $12.50 per million GB-s, and 1 million requests included, then $0.15 per million, with incoming WebSocket messages counted at a 20:1 ratio.

One call minute is 0.125 GB × 60 seconds = 7.5 GB-s. That's about $0.000094 a minute after the included amount, or about $0.094 per 1,000 call minutes, and the included 400,000 GB-s cover about 53,300 call minutes a month. A call adds a few requests to the object (the incoming call, the socket, and the callback) plus one per 20 messages from Conversation Relay. These figures are arithmetic from the published rates. They don't include telephony, speech, or the model. To bound the cost of a call nobody ends, the object ends any call after 10 minutes.

A restarted object drops its socket, and we expect Conversation Relay to end the call, so a deploy would cut off live calls. We haven't tried it.

### We bind the socket to its call with a single-use token

Every request in a call needs to be checked, the socket upgrade included. On a real call on December 10, 2026, Visitline saw the voice webhook, the action callback, and the Conversation Orchestrator events arrive signed with the shared signing key, using HMAC-SHA256. The Conversation Relay socket upgrade arrived with no signature settings header. It was signed with the account auth token, and the signing Rule didn't apply to it.

So a Worker that holds only the signing key can't check the upgrade's signature. When the object answers the signed incoming-call webhook, it makes 32 random bytes, keeps only their SHA-256 digest, and puts the token in the socket URL inside the TwiML. It accepts one socket with that token, within 60 seconds, and refuses every other upgrade. After 5 wrong tokens, the call refuses every socket. That's `src/call-token.ts` and `src/call-session.ts`.

The alternative was to give the Worker the auth token and rely on the upgrade's signature alone. We didn't make that the only check because the auth token can do anything on the account, and keeping it out of the Worker is the reason for the signing key. A signature alone also says nothing about which call a socket belongs to.

The tradeoff: without the auth token, the token is the only gate on the socket, and it travels in a URL, so a platform request log can show it. It's single use and expires in a minute. When the Worker does have `TWILIO_AUTH_TOKEN`, it checks the upgrade's signature as well as the token.

### We check webhook signatures against the public HTTPS address too

Twilio signs a webhook over the URL it called. Behind a Cloudflare quick tunnel on December 10, 2026, `wrangler dev` received `http://<host>/...` for requests Twilio had sent to, and signed over, `https://<host>/...`. A check over the received URL refused every one of them.

`src/signature.ts` tries, in order, `https://` on the configured public host (`TWILIO_VOICE_PUBLIC_DOMAIN`) with the received path and query, the URL as received, and the received URL with `http` changed to `https`. For the socket it uses `wss://`. Every candidate is still checked against the secret, so an extra address only helps a request that was signed with the secret for that exact address. The host comes from configuration or the received URL only. No request header such as `X-Forwarded-Proto` is read.

The alternative was to trust a forwarded-protocol header from the proxy. We didn't choose it because any caller can set that header. The public host comes from configuration, which a caller can't change.

The tradeoff is up to a dozen HMAC computations for a request in place of one. The check also accepts the settings header's `HMAC_SHA1` and `HMAC_SHA256`, compares in constant time, checks a JSON body against the URL's `bodySHA256`, and falls back to the auth token for a request without the settings header when the Worker has a token.

### We call Twilio with an API key and check webhooks with a shared signing key

Two credentials go in opposite directions. The API key proves who we are when the scripts and the SDK call Twilio. The signing key proves to the Worker that a webhook came from Twilio.

`make setup-twilio` sends the auth token in one request, to create the API key, and every later request carries the key. `make destroy` deletes the key with the auth token as its last request, and everything before it with the key. Setup then creates a webhook signing key: a SharedKey, a Setting that signs with it using HMAC-SHA256, and a Rule that applies the Setting to every URL under `https://<host>/`. The Worker checks webhooks with the key's secret.

The alternative was the auth token everywhere, which is how Twilio signs webhooks by default and how many examples call the API. We didn't choose it because the auth token can't be scoped or revoked without affecting everything else on the account. An API key can be revoked on its own.

The tradeoff is where the auth token is still needed. Setup needs it once, and destroy needs it once. The Worker needs it only if you want the stricter socket check, the signature on the Conversation Relay upgrade, since Twilio signs that upgrade with the auth token. `make dev` passes `.env` to the Worker, auth token included, so your local Worker makes both checks. For a deployed Worker, leave `TWILIO_AUTH_TOKEN` out of its secrets and the socket is admitted on its call token alone.

### We require a public host before setup creates anything, and wait up to 4 minutes on a signing rule

Twilio checks webhook URLs when it creates a resource. On December 10, 2026, a Conversation Intelligence configuration with a placeholder host was refused with HTTP 400: `Action url validation failed: url 'https://placeholder.example.com/...' must be a public HTTPS URI`. So setup needs the real host before its first request. You start the tunnel first and pass its host with `DOMAIN`. Setup refuses `localhost`, IP addresses, and the names set aside for examples and tests, and sends nothing.

The alternative was to create everything with a placeholder and move the webhooks later. That's what Visitline's setup did first, and Twilio refused it.

A signing Rule takes a while to apply. On the same account, Visitline's Rule create answered HTTP 202 with `retry-after: 60`, and its Operation stayed `RUNNING` for about 75 seconds. Setup and `make update-webhooks` wait for the `retry-after` time, then check every 5 seconds, for up to 4 minutes. A shorter wait would report success before Twilio signs anything with the new key.

The tradeoff is order and time. You need the tunnel running before setup, a quick tunnel gets a new host every time it starts, and each move of the Rule can take a minute or more.

### We give the Conversation Intelligence configuration only an end-of-conversation summary

Visitline first ran two Conversation Intelligence rules: real-time sentiment on every communication, and a summary when a conversation ends. On December 10, 2026, the real-time operator posted 35 results in one 65-second call, the first conversation of the day. At about 9:45pm that day, the account's usage records showed $2.92 for the day, of which Conversation Intelligence was $2.36 (81%).

This blueprint keeps the summary only. It runs once per conversation, and it's where a message the caller left shows up for the shop. The Worker answers the summary webhook at `POST /intelligence-webhook` with a signature check and a 204, and logs its size only.

The alternative was no Conversation Intelligence configuration at all. We didn't choose it because the Conversation Orchestrator configuration links one, and the summary is the record of the call.

The tradeoff is no live signal during a call, such as sentiment that could hand a frustrated caller to a person.

The 35 posts weren't a fault. Twilio's [Conversation lifecycle](https://www.twilio.com/docs/conversations/orchestrator/concepts/lifecycle) page (read December 11, 2026) says Twilio Conversation Relay writes "each TTS fragment" as "a separate communication," three to five for one spoken reply, and that operators with the `COMMUNICATION` trigger "fire per-fragment (cost multiplier)." It recommends the `CONVERSATION_END` trigger for per-turn analysis, which is the summary's trigger.

### We close a call's conversation when the call ends

The same page gives two options for voice. "Close immediately when the call ends (recommended)" sets `"statusTimeouts": null` on the voice channel, and "the conversation closes when the transcription stream ends." "Allow a callback window" sets short timeouts, such as `{"inactive": 5, "closed": 30}`, and "a follow-up call within the window reopens the conversation and resets the timers."

This blueprint used the callback window at first, as Visitline did. The summary runs when a conversation closes, so it ran only 30 minutes after a call's last communication, and a call back within that time joined the first call's conversation. Setup now uses null, and `make update-webhooks` sets null on a configuration that exists. Text messages keep their own timeouts, since the configuration groups by channel type and a text never shares a conversation with a call.

The alternative was the callback window, which gives one summary for a caller who rings back within 30 minutes. We didn't choose it because the shop would wait half an hour for every summary, including the message a caller left. The tradeoff is a second summary when a caller rings back. Visitline applied the same setting to a real account on December 11, 2026, and a call's summary arrived 2 seconds after its receipt. This blueprint hasn't run it on a real account yet.

This blueprint doesn't recall Conversation Memory into the prompt. Setup creates the store because the Conversation Orchestrator configuration links one, and the SDK's memory mode stays at its default, which recalls nothing.

### We don't let anything interrupt the greeting

The greeting is the only place a caller hears which shop answered. On a real Visitline call on December 11, 2026, the noise of a phone switching to speakerphone stopped the greeting within a second, and the caller never heard who had answered. Conversation Relay's `welcomeGreetingInterruptible` attribute decides what can stop the greeting. It accepts `none`, `dtmf`, `speech`, or `any`, and defaults to `any`. The object sets it to `none` through the SDK's `hostTwimlOptions`, which passes it to the TwiML unchanged.

The alternative was `speech` or `dtmf`, which still let one kind of input through. We didn't choose them because line noise reaches Conversation Relay as speech, and a keypress during a short greeting is more likely an accident than a choice. The tradeoff is that a caller who already knows what they want waits a few seconds for the greeting to finish. Replies after the greeting keep the default, so a caller can still talk over them.

### We keep the model behind one function, with a rule-based stand-in by default

`AssistantModel` in `src/assistant.ts` takes the instructions and the turns so far and returns the reply text. The rule-based stand-in answers from keywords and needs no key, so the blueprint runs, and its claim test passes, with no model provider. `src/anthropic-model.ts` implements the same function over the Anthropic Messages API with `fetch`.

The alternative was a model SDK with tool calls, which is what Visitline uses for its scheduling work. We didn't choose it because a fact sheet this small fits in the system prompt, and tools would add code that has nothing to do with the platform wiring.

The tradeoff is that the stand-in understands only a few phrasings, and a real model's latency is part of what a caller hears. The real model has an 8 second limit per call, and on failure the caller hears a fallback that offers to take a message.

### What is not confirmed

These have run only against the fakes in this blueprint's tests, or in Visitline's local tests. None of them is confirmed on a real account:

- The blueprint itself, on a real Twilio account or a real Cloudflare account. Every observation above comes from Visitline.
- An inbound text message through this SMS path. Its `COMMUNICATION_CREATED` payload is written by hand from the SDK's types.
- The Actions API's answer to the SDK's `SEND_MESSAGE` request, and the participant lookup before it.
- This blueprint's interrupt handling and `end` message on a real call, and Twilio following the `<Hangup/>` the action callback returns. Visitline's calls have shown a real interrupt, but not with this code.
- The signature on an upgrade whose URL has a query string, and whether the query reaches the Worker unchanged.
- The Conversation Intelligence summary payload, and which secret signs it.
- A whole call on Cloudflare in an object that holds an accepted socket, and the duration that call is billed.

### Other ways to do this

Cloudflare publishes `@cloudflare/voice-twilio` (version 0.1.1 on npm, published September 18, 2026, read December 10, 2026), an adapter that connects Twilio Media Streams to the voice pipeline of the Cloudflare Agents SDK. It works with raw call audio, converting Twilio's 8 kHz mulaw to 16 kHz PCM for speech recognition, a model, and text to speech in a `VoiceAgent` Durable Object. Its README says outbound audio needs a text-to-speech provider that outputs mulaw or PCM, or a conversion hook. It doesn't use Conversation Relay or Agent Connect.

## Deploy it

1. Fork the repo, run `make setup-environment`, set section 1 of `.env`, and run setup against a tunnel as the README describes, so `.env` has every resource id.
2. Sign Wrangler in to your Cloudflare account with `npx wrangler login`.
3. Set the Worker's secrets. For each name below, run `npx wrangler secret put <name>` and paste the value from `.env`: `TWILIO_ACCOUNT_SID`, `TWILIO_API_KEY`, `TWILIO_API_SECRET`, `TWILIO_PHONE_NUMBER`, `TWILIO_CONVERSATION_CONFIGURATION_ID`, `TWILIO_WEBHOOK_SIGNING_KEY_ID`, and `TWILIO_WEBHOOK_SIGNING_SECRET`. Add `ANTHROPIC_API_KEY` if you use the real model, and `TWILIO_AUTH_TOKEN` only if you want the socket's signature checked too.
4. Run `make deploy`. Wrangler publishes the Worker and its Durable Object class and prints a `workers.dev` address.
5. Set `TWILIO_VOICE_PUBLIC_DOMAIN` as a secret to that host, without `https://`.
6. Run `make update-webhooks DOMAIN=<that host>`. It moves the signing Rule, the Conversation Orchestrator and Conversation Intelligence webhooks, and the number's voice webhook to the deployed Worker, and waits for the Rule.

Call the number as before, and text it if the number is registered for messaging. `npx wrangler tail` shows the same log lines `make dev` printed. `make destroy` removes the Twilio resources, and `npx wrangler delete` removes the Worker.

## What to try

- Text a question, then call and ask the same one, and compare the answers. Both channels call the same `answerCaller` function.
- Talk over a long answer on a call, and watch the `voice.interrupted` line in the log.
- Stop the tunnel and start it again, then call before and after `make update-webhooks`. The `webhook.signature` lines show which secret signed each request and which address matched.
- Remove `TWILIO_AUTH_TOKEN` from the Worker's values and call again. The upgrade is admitted on its call token alone.
- Set `ASSISTANT_MODEL=anthropic` and an API key, and ask something the fact sheet doesn't cover.

## Affiliation

This project is independent and is not affiliated with or endorsed by Twilio.
