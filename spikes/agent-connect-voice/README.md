# Agent Connect voice channel in workerd (spike)

This spike checks whether the voice path of the Twilio Agent Connect TypeScript SDK (`twilio-agent-connect` 2.7.0) can run inside a Cloudflare Durable Object in the local Workers runtime. The voice path talks to Twilio Conversation Relay over a long-lived WebSocket. The spike runs only on a local machine, through Miniflare and `wrangler dev`. It uses no Twilio account and no Cloudflare account, and it deploys nothing. A fake Conversation Relay client written for the spike plays the Twilio side of each call, and every outbound request the SDK makes is caught inside the Worker and answered by a local fake.

The spike ran on December 10, 2026, with Wrangler 4.173.1, Miniflare 5.20261208.1, and Node.js 25.2.1. All timings below are local measurements from one developer machine.

## Results

| Step | Result | Detail |
|---|---|---|
| A, incoming call | Works | A signed form webhook reaches `handleIncomingCall` inside the call's Durable Object, and the SDK returns Conversation Relay TwiML that points at the Worker's socket route. |
| B, socket in a Durable Object | Works with two shims | A Wrangler alias for `ws` and a small socket adapter. Without the alias the first reply fails with a `TypeError`. Without the adapter the handoff fails at once. Both failures are tests. |
| C, fake call | Works | Setup, prompt, streamed text tokens, interrupt mid-reply, second prompt, and close. The SDK keeps one session across turns and releases it when the socket closes. |
| D, follow-up callbacks | Works | The action callback and the status callback reach the same live Durable Object as the socket, by `CallSid`. |
| E, measurements | Measured locally | Glue overhead is under 1 ms per prompt with a stub agent. Two sockets stayed open for 210 seconds and kept their object and SDK state. |
| F, outbound calls | Recorded | Three Twilio Conversation Orchestrator calls per call in orchestrated mode, none in relay-only mode, one REST call to hang up. No Segment call with analytics off. |
| G, automated test | 17 tests pass | `npm test` covers A to D, the hang-up call, both shims, and analytics, with zero requests leaving the Worker. |

## How the Worker routes a call

The Worker in `src/worker.ts` checks `X-Twilio-Signature` and then forwards every request for a call to one Durable Object named by its `CallSid` (`src/call-session-object.ts`). The object builds its own Agent Connect instance and `VoiceChannel` on first use and keeps them for the life of the call.

| Route | Signed over | Sent to the object as | SDK method |
|---|---|---|---|
| `POST /twiml` | URL plus sorted form fields | `/incoming-call` | `handleIncomingCall` |
| `GET /ws?callSid=…` | `wss://host/ws` plus the query parameters, as `TACServer` checks it | `/ws` | `handleWebSocketConnection` |
| `POST /conversation-relay-callback` | URL plus sorted form fields | same path | `handleTwilioProviderCallback` |
| `POST /twilio/call-events/status` | URL plus sorted form fields | same path | `handleCallStatusEvent` |

The TwiML carries the `CallSid` in the socket URL. The object passes that URL to `handleIncomingCall` as `hostTwimlOptions.websocketUrl`, which the SDK documents for per-call affinity tokens. The action URL comes from the SDK's own default (`voicePublicDomain` plus `/conversation-relay-callback`).

The object accepts the socket with `server.accept()`. Hibernation (`ctx.acceptWebSocket()`) would rebuild the object between messages and drop the SDK's in-memory call state.

Two spike-only routes, `GET /calls/{CallSid}/state` and `POST /calls/{CallSid}/hang-up`, let the tests read the object's state and call `endCall`. A real deployment wouldn't expose them without authentication.

## TwiML the SDK produced

In orchestrated mode (a Conversation Configuration ID is set), the SDK creates the conversation before it answers and routes the call to it by ID.

```xml
<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Connect action="https://localhost/conversation-relay-callback">
    <ConversationRelay url="wss://localhost/ws?callSid=CA00000000000000000000000000255742"
      welcomeGreeting="Hello! How can I assist you today?"
      conversationId="conv_conversation_spikecreated0000000000000001">
      <Parameter name="tacConversationId" value="conv_conversation_spikecreated0000000000000001"/>
    </ConversationRelay>
  </Connect>
</Response>
```

The SDK returns this on one line. Line breaks were added here. In relay-only mode (no configuration ID), the TwiML has no `conversationId` and no `Parameter`.

## The ws alias and the socket adapter

The Conversation Relay provider in the SDK uses this part of the Node `ws` API, and nothing else:

- `ws.on("message", listener)`, calling `data.toString()` on each frame
- `ws.on("close", listener)` and `ws.on("error", listener)`
- `ws.send(string)`
- `ws.readyState`, compared with `WebSocket.OPEN` imported from `ws`

| Shim | Where | What it covers |
|---|---|---|
| Wrangler alias from `ws` to `src/ws-module-replacement.ts` | `wrangler.toml` | Exports `WebSocket` with the four ready-state constants. The bundler would otherwise pick `ws/browser.js`, which leaves `WebSocket` undefined. |
| `createNodeStyleSocket` | `src/node-style-socket.ts` | Wraps an accepted Workers `WebSocket` with `on`, `once`, `off`, `removeListener`, `emit`, `send`, `close`, `terminate`, `listenerCount`, and `readyState`. Messages arrive as a `Buffer` plus an `isBinary` flag, as in `ws`. |
| Wrangler alias from `pino` to its Node build | `wrangler.toml` | Carried over from the SMS spike. |

The adapter doesn't cover binary sends, ping and pong, or the `ws` stream API. `terminate()` maps to `close(1001)` because Workers has no abrupt close. The alias doesn't support constructing a socket or a server. The Media Streams providers and `@fastify/websocket` would need that, and this Worker never runs them.

What happens without each shim:

| Left out | Observed failure |
|---|---|
| `ws` alias | Setup and session start succeed. The first reply throws `TypeError: Cannot read properties of undefined (reading 'OPEN')` in `sendStreamingResponse`, and the caller hears nothing. |
| Socket adapter | `handleWebSocketConnection` throws `TypeError: ws.on is not a function` before any message is read. |

## Fake call protocol

The fake client in `test/fake-conversation-relay.ts` uses the message shapes from [Conversation Relay WebSocket messages](https://www.twilio.com/docs/voice/conversationrelay/websocket-messages), read on December 10, 2026. It sends `setup`, `prompt` (with `last` set to `true` or `false`), `interrupt`, `dtmf`, and `info`. It expects `text` messages back.

What the tests check, in order:

1. The partial prompt (`last: false`) gets no reply.
2. A full prompt gets one `text` message per word of the stub reply, each with `last: false`, then an empty token with `last: true`.
3. An `interrupt` during a slow reply stops the stream. The SDK sends `{"type":"text","token":"","last":true}` and nothing after it, and the turn's recorded reply holds only the words sent before the interrupt.
4. A later prompt gets the full reply on the same conversation ID and the same session object.
5. Closing the socket releases the session, removes the socket from the SDK's map, and fires `onCallEnded`.

## Outbound calls the SDK made

| Method | Host | Path | When |
|---|---|---|---|
| GET | `conversations.twilio.com` | `/v2/ControlPlane/Configurations/{configurationId}` | `TAC.create()`, once per Durable Object, orchestrated mode |
| POST | `conversations.twilio.com` | `/v2/Conversations` | `handleIncomingCall`, to create the conversation before answering |
| GET | `conversations.twilio.com` | `/v2/Conversations/{conversationId}/Participants` | After `setup`, to register the session |
| POST | `api.twilio.com` | `/2010-04-01/Accounts/{AccountSid}/Calls/{CallSid}.json` | `endCall`, body `Status=completed` |
| POST | `api.segment.io` | `/v1/batch` | Only with analytics on |

In relay-only mode the call made no outbound requests at all. The SDK skipped Conversation Orchestrator and used the `CallSid` as the conversation ID. The `twilio` REST client ran on the bundled `axios` browser build, which uses `fetch`.

## Usage telemetry

With `TAC_ANALYTICS_DISABLED` set to `true` (a Worker variable and the environment of every local process), no Segment request appeared in any run, including the 210 second idle run.

With analytics on, a Durable Object behaves differently from the stateless Worker in the SMS spike. The object stays alive while the socket is open, so Segment's own 10 second flush timer fires. The test saw one `POST api.segment.io/v1/batch` about 10 seconds into the call, with the events "Websocket Connected," "Conversation Started," "Conversation Initialized," and "Response Sent," each carrying the account SID as `anonymousId`.

## Measurements

These numbers come from one machine with fake Twilio responses that answer at once and a stub agent that makes no model call. They measure the glue between the socket and the SDK. They don't include speech recognition, a model, or text to speech, so they say nothing about the time a caller waits for the first spoken word, and they don't predict timings on Cloudflare.

`npm run measure` places 10 calls per mode in one Miniflare instance with 5 prompts each. Two runs gave these ranges (min to max, median in parentheses):

| Measurement | Orchestrated mode | Relay-only mode |
|---|---|---|
| Incoming-call webhook, new Durable Object | 2.6–25.8 ms (3.5–4.1) | 2.0–9.1 ms (2.2–2.3) |
| WebSocket upgrade to open socket | 0.9–4.8 ms (1.0–1.1) | 0.7–1.7 ms (0.8–0.9) |
| Setup sent to setup handled, with state polling | 1.9–6.8 ms (3.1) | 0.8–3.3 ms (0.9) |
| First prompt to first text token | 0.3–1.8 ms (0.4) | 0.3–1.2 ms (0.3) |
| Later prompts to first text token | 0.2–0.5 ms (0.2) | 0.2–0.4 ms (0.2) |
| Prompt to final text token | 0.4–2.5 ms (0.4–0.5) | 0.3–1.5 ms (0.4) |

The first call in each instance is the slow outlier, because it loads the isolate. Setup counts as handled when the session is registered (orchestrated mode) or when the setup callback has run (relay-only mode, where the session starts on the first prompt). The same intervals read from `Date.now()` inside the object came out as 0 or 1 ms, since the runtime's clock only moves in 1 ms steps around I/O.

Other local measurements:

| Measurement | Result |
|---|---|
| Bundle size, `wrangler deploy --dry-run` | 10,689 KiB (1,050 KiB gzip) |
| Active startup CPU from `wrangler check startup` profiles, 4 runs | 37.5–44.9 ms (44.5 ms for the SMS spike's bundle on the same machine, same reading) |
| One call under `wrangler dev`, prompt to first token | 2.3 ms, with the same TwiML, tokens, and cleanup as in Miniflare |
| Two sockets held open for 210 seconds, one sent a small `info` message every 30 seconds, the other sent nothing | Both kept the same object instance, conversation ID, session, and socket, and both answered a prompt afterwards in 2–4 ms |

## How to rerun

1. Install the dependencies with `TAC_ANALYTICS_DISABLED=true npm install` in this directory.
2. Run `npm test`. It builds two bundles with `wrangler deploy --dry-run` (one without the `ws` alias, from `wrangler.without-ws-alias.toml`), starts them in Miniflare, and runs the fake calls. It takes about 15 seconds, most of it waiting for Segment's timer.
3. Run `npm run measure` for the timings, and `npm run idle` for the 210 second idle check.
4. Run `npm run dev` in one terminal and `npm run dev:call` in another to place one call against `wrangler dev` in local mode.

None of these commands needs a login. Miniflare's `outboundService` refuses and records any request that gets past the Worker's own interceptor, and every test asserts that it recorded none.

## Known limits

- The message shapes come from Twilio's documentation and the SDK's schemas. Nothing was captured from a real call. Whether Twilio signs the socket upgrade the way `TACServer` checks it, and whether the action callback reaches the object before or after the socket closes, need a real account to confirm. Visitline's real calls on December 10, 2026 later showed the upgrade signed with the account auth token, outside the webhook signing rule.
- After every clean close from the client, workerd fires an `error` event ("Network connection lost.") on the server socket, under both Miniflare and `wrangler dev`. The SDK logs it as a channel error. Cleanup still runs, but a production log would show one false error per call. The cause wasn't isolated.
- In orchestrated mode, the SDK's out-of-band Conversation Orchestrator webhooks (`CONVERSATION_UPDATED`) carry a conversation ID and no `CallSid`, so routing them to the right object needs a lookup this spike doesn't build.
- The local runtime doesn't apply Cloudflare's production limits or eviction. The idle run shows the code keeps its state when nothing evicts it. It doesn't show what Cloudflare does to a long call, or what happens on a deploy, which restarts objects and drops their sockets.
- Each object runs `TAC.create()`, so orchestrated mode reads the Conversation Configuration once per call.
- `endCall` releases the session but leaves the socket open until Twilio closes it.
- The glue reads only public SDK exports, but the adapter depends on which `ws` methods the provider calls, which is internal and not documented.
