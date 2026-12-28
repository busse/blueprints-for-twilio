# Agent Connect SMS channel in workerd (spike)

This spike checks whether the Twilio Agent Connect TypeScript SDK (`twilio-agent-connect` 2.7.0) can be bundled for Cloudflare Workers, loaded in workerd, and used to answer an inbound SMS webhook. It runs only on a local machine, through `wrangler dev` and Miniflare. It uses no Twilio account and no Cloudflare account, and it deploys nothing. Every outbound request the SDK makes is caught inside the Worker and answered by a local fake. No text has reached a real phone. Texts on a real number need your own carrier registration (US application-to-person messaging registration), which is left to you.

The spike ran on December 10, 2026, with Wrangler 4.173.1, Miniflare 5.20261208.1, and Node.js 25.2.1. All timings below are local measurements from one developer machine.

## Results

| Step | Result | Detail |
|---|---|---|
| A, bundle | Bundles with no errors | `wrangler deploy --dry-run` builds 10,617 KiB (1,031 KiB gzip) with the alias below, and 10,490 KiB (1,009 KiB gzip) without it. Fastify, `ws`, the full `twilio` library and Segment are all in the bundle. |
| B, load | Loads in workerd | The module evaluates with no error at startup. `wrangler check startup` measured 51–77 ms of active startup CPU locally, against 0 ms for an empty Worker. |
| C, SMS round trip | Works with one Wrangler alias | Without the alias, `TAC.create()` throws `Cannot read properties of undefined (reading 'hooksSym')`. With it, a signed webhook reaches the SMS channel, the stub agent's reply goes out through the Actions API, and nothing leaves the Worker. |

## What the Worker does

The SDK's own server (`TACServer`) is built on Fastify, so the Worker doesn't use it. `src/worker.ts` takes its place for the SMS path.

1. Checks `X-Twilio-Signature` on `POST /webhook` with `twilio.validateRequestWithBody`, the same call `TACServer` makes. Twilio Conversation Orchestrator signs the URL, and the URL carries a `bodySHA256` query parameter.
2. Builds one Agent Connect instance and one `SMSChannel` per isolate on first use (`src/agent-connect-runtime.ts`), with fake configuration from Worker variables.
3. Passes the parsed JSON body to `smsChannel.processWebhook()`.
4. Runs the stub agent from the `onMessageReady` callback (`src/stub-agent.ts`), which returns a fixed string.
5. Sends that string with `smsChannel.sendResponse()` and returns it in the HTTP response, along with every outbound call recorded during the request.

The SMS channel consumes Conversation Orchestrator `COMMUNICATION_CREATED` webhooks (JSON). It has no handler for the classic form-encoded Messaging webhook (`From`, `To`, `Body`). The Worker still accepts a form-encoded post on `POST /messaging-webhook`, checks its signature with `twilio.validateRequest`, and returns 501, to show that the form-signature path of the `twilio` package also runs in workerd.

## Outbound calls the SDK made

On the first webhook in a new isolate, the SDK made these calls, in this order. Later webhooks on the same isolate skip the first one.

| Method | Host | Path | Purpose |
|---|---|---|---|
| GET | `conversations.twilio.com` | `/v2/ControlPlane/Configurations/{configurationId}` | Read the Conversation Configuration in `TAC.create()` |
| GET | `conversations.twilio.com` | `/v2/Conversations/{conversationId}/Participants` | Resolve the agent and customer participants |
| POST | `conversations.twilio.com` | `/v2/Conversations/{conversationId}/Actions` | Send the reply as a `SEND_MESSAGE` action |
| POST | `api.segment.io` | `/v1/batch` | Usage telemetry, only when analytics is on |

With the default `memoryMode` (`never`), the SMS path calls neither Twilio Conversation Memory nor Knowledge.

## Usage telemetry

The SDK sends usage events to Segment unless `TAC_ANALYTICS_DISABLED` is `true`. The Worker sets it as a Worker variable, and the `nodejs_compat` flag copies Worker variables into `process.env`, where the SDK reads it.

- With the variable set to `true`, the recorded calls held no Segment request. The SDK creates no Segment client in that case.
- With it set to `false`, the SDK queued a "Message Received" and a "Response Sent" event per webhook. Each event carries the account SID as `anonymousId`, plus the conversation ID and channel.
- Segment's client flushes on a 10 second timer. In workerd, the queued events never went out after the request ended. In a probe, a flush from a later request waited for its 5 second timeout and sent nothing.
- A flush inside the same request (`shutdownAnalytics()` before the response) sent one `POST api.segment.io/v1/batch`. The Worker now does this on every webhook, so the test with analytics on can see the batch.

## Aliases and shims

The spike patches nothing inside `node_modules`.

| Change | Where | What it replaces |
|---|---|---|
| Wrangler alias `pino` to `./node_modules/pino/pino.js` | `wrangler.toml` | The pino browser build (`pino/browser.js`), which the bundler picks by default through the package's `browser` field. That build has no `pino.symbols`, and the SDK's log scrubbing reads `pino.symbols.hooksSym` whenever it builds an API client. The Node build loads in workerd and writes JSON lines to stdout. |
| Fetch interceptor | `src/outbound-interceptor.ts` | `globalThis.fetch` inside the Worker. It records each call and answers it from `src/fake-twilio.ts`. This exists for the spike only. |

The package's `exports` map has one entry (`.`), and `dist/index.js` is one prebuilt file. A deep import of the channel classes isn't possible, so the whole SDK, including `TACServer` and Fastify, is bundled. Fastify is never started.

The bundler also resolves the browser builds of `axios` and `ws`. The `axios` build uses its fetch adapter, which is what the interceptor relies on. The `ws` build exports a single function that throws, so `WebSocket.OPEN` is undefined in the bundle. The SMS path never touches it.

## Measurements

These numbers come from one machine with fake Twilio responses that answer at once. They don't predict timings on Cloudflare.

| Measurement | Runs | Values |
|---|---|---|
| Active startup CPU, `wrangler check startup` | 4 | 51.1, 57.1, 57.1, 76.6 ms |
| Miniflare start to ready, new instance | 5 | 414, 244, 239, 239, 237 ms |
| First webhook on a new isolate, Miniflare | 5 | 41.4, 10.6, 10.6, 10.3, 10.5 ms |
| Later webhooks on the same isolate, Miniflare | 25 | 1.4–3.6 ms, median 1.8 ms |
| `wrangler dev` launch to first 200 on `/health` | 3 | 1,511, 1,384, 1,371 ms |
| First request after `wrangler dev` start, server log | 3 | 670, 564, 597 ms (133 ms for an empty Worker) |
| First webhook after start, `wrangler dev` server log | 3 | 26, 18, 19 ms |
| Later webhooks, `wrangler dev` server log | 9 | 3–29 ms, most 3–5 ms |

## How to rerun

1. Install the dependencies with `TAC_ANALYTICS_DISABLED=true npm install` in this directory.
2. Run `npm test`. It bundles the Worker with `wrangler deploy --dry-run`, starts it in Miniflare, and runs the signed webhook tests.
3. Run `npm run measure` for the Miniflare timings.
4. Run `npm run bundle` to see the bundle size, or `npx wrangler check startup` for a startup CPU profile.
5. Run `npm run dev` to start the Worker under `wrangler dev` in local mode.

None of these commands needs a login. Miniflare's `outboundService` refuses and records any request that gets past the Worker's own interceptor, and the tests assert that it recorded none.

## Known limits

- Conversation Orchestrator payloads are written by hand from the SDK's types. They aren't captured from a real account.
- The fakes return success for every call, so error and retry paths in `axios-retry` weren't exercised.
- The Worker awaits the whole turn before it responds. `TACServer` acknowledges first. A production Worker would acknowledge and run the turn under `ctx.waitUntil`.
- `processWebhook()` resolves before `onMessageReady` runs, because the channel doesn't await the callback. Waiting on `processWebhook()` alone wouldn't keep the turn alive, so the Worker waits for its own signal from the callback.
- The idempotency cache lives in each isolate, so a retried webhook that lands on another isolate runs again.
- The `twilio` REST client, voice, WebSockets, and Durable Objects weren't tested.

## What the voice spike should test first

- Replace `ws` with an alias module that exports a `WebSocket` with the standard `readyState` constants. The bundled browser build leaves `WebSocket.OPEN` undefined, and the Twilio Conversation Relay provider checks it before every send.
- Wrap the Workers `WebSocket` in an adapter with the Node event API the provider calls (`on`, `once`, `off`, `emit`, `send`, `close`, `terminate`).
- Check that the `twilio` REST client (`calls(callSid).update`) runs on the bundled `axios` browser build.
- Check how the provider's polling timers and per-call promise queues behave across requests, given that Segment's timer and queued promises did not.
