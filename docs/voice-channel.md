# The voice channel

The voice channel answers phone calls to a firm's number with the same conversation core that answers text messages (`src/agent/`). It runs inside the Worker on Cloudflare Workers with the Twilio Agent Connect SDK and Twilio Conversation Relay, and it holds each call in one Cloudflare Durable Object. It lives in `src/channels/voice/`, and the Durable Object class is in `src/worker.ts`.

Six real calls were placed to this channel on December 10, 2026, through `wrangler dev` and a tunnel to a real Twilio number, and five of them became conversations. The first call was refused at the Twilio Conversation Relay socket before any conversation started. The second call, the first conversation, was a 65 second call with 7 turns on the rule-based stand-in model. It recognized the caller, confirmed an inspection, handed off a coverage question, and recorded one priced receipt. The next three conversations ran on a real model (Claude Haiku 5.5) and exposed nine problems, which "What the first calls on a real model changed" lists with their fixes. The fifth conversation, also on Claude Haiku 5.5, came after those fixes, and "What the next real call changed" covers it. A person called again on December 11, 2026, and "Line noise and the greeting" and "What the call at 10:30am on December 11, 2026 changed" cover those calls. A person placed three more calls on December 24, 2026, and "What the calls on December 24, 2026 showed" covers them. Everything else has run against fakes: a fake Conversation Relay client written for the tests plays Twilio's side of every call, every request the SDK makes is answered by a fake inside the Worker, and the Workers runtime is Miniflare on one machine. It hasn't run on a real Cloudflare account. The last section has a table of what the real calls confirmed and what a real account still has to confirm. The restored call state, holding line, hard limit, and interrupt history described below have run only in tests.

The channel reuses the SMS channel's parts (`docs/sms-channel.md`): the routing table, the agent session, model selection, the records, and the rule that telemetry stays off. It carries over the socket adapter and the `ws` alias from the voice spike in `spikes/agent-connect-voice/`.

## How a call flows

This picture is one call from the first ring to the results after it ends. Read the time column on the left first: it holds every timer a caller can run into.

![One call from the first ring to the results after it ends, with its timings: a greeting of about 10 seconds that nothing interrupts, a 0.6-second wait for more words, a holding line at 2.5 seconds, a 12-second limit on a turn, a 20-second silence check, a 10-minute cap on the call, and Conversation Intelligence results seconds after the call closes.](images/life-of-a-call.svg)

The sequence below has every request and record in order.

```mermaid
sequenceDiagram
    participant C as Caller
    participant CR as Conversation Relay
    participant W as Worker
    participant O as Call object (one per CallSid)
    participant DB as Supabase (as the firm's agent)
    participant CO as Conversation Orchestrator

    C->>CR: Calls the firm's number
    CR->>W: POST /twiml, signed form
    W->>W: Check the signature, read the call, route by To
    W->>O: Incoming call (fields and public host)
    O->>DB: Sign in as the routed firm's agent account
    O->>CO: Read the configuration, create the conversation
    O-->>CR: TwiML with the greeting and wss://host/ws?callSid=…&callToken=…
    CR->>W: GET /ws upgrade, signed
    W->>O: Upgrade with the query
    O->>O: Check the single-use token, accept the socket
    CR->>O: setup, then prompt (caller speech as text)
    O->>DB: channel_conversation_record (the call's conversation, for this firm)
    O->>DB: conversation_state_load, then the turn's reads and writes
    O-->>CR: Text tokens, spoken by Conversation Relay
    C->>CR: Hangs up (or the object sends end)
    O->>DB: conversation_state_save, receipt_record
    CR->>W: POST /conversation-relay-callback
    W->>O: Action callback
    O-->>CR: TwiML that hangs up
```

1. The Worker checks the Twilio signature on `POST /twiml`, reads the call's fields, and routes the firm by the called number (see the next section). A refused call hears one short sentence and is hung up, and no Durable Object is created.
2. The call's Durable Object, named by `CallSid`, routes again from the same signed fields and fixes the firm for the life of the call. It signs in as that firm's agent account and reads the firm's name through that session.
3. It builds the call's Agent Connect instance from the firm's Conversation Configuration id and number, makes a single-use socket token, and returns the TwiML the SDK builds. The greeting says it's an automated assistant and names the firm.
4. Conversation Relay opens the socket. The object checks the token, accepts the socket without hibernation, wraps it for the SDK, and hands it over.
5. Once the SDK knows the call's Twilio Conversation Orchestrator conversation, the object records it for the routed firm (see "Which conversation belongs to the firm").
6. Each complete caller prompt runs one turn through `handleTurn` with `channel: "voice"`, and the reply streams back as Conversation Relay text tokens.
7. When the socket closes, the object saves the conversation state and records one receipt for the call.

## Routes

The voice routes are registered in `src/worker.ts` before the web app, like the SMS webhook, so the app's cookie session, same-origin check, and 4 KiB form limit never apply. Each has its own body limit of 16 KiB.

| Route | Sent by | Checked with | Sent to the call object as |
|---|---|---|---|
| `POST /twiml` | The number's voice webhook | Signature over the URL and the sorted form fields | `/incoming-call`, with the fields and the host Twilio called |
| `GET /ws` | Conversation Relay | Signature on the upgrade, then the token in the object | `/socket`, with the query |
| `POST /conversation-relay-callback` | Conversation Relay's `<Connect action>` | Signature, then the `CallSid` and `AccountSid` | `/action-callback` |
| `POST /twilio/call-events/status` | Each number's call status callback | Signature, then the firm routed from the called number, then the `CallSid` and `AccountSid` | `/status-callback`, with the routed firm |
| `POST /twiml/outbound?reminder=<id>` | A reminder call's `Url`, when it's answered | Signature over the URL with its query, an `outbound-api` call, and the firm routed from `From`, the firm's own number | `/incoming-call` as an outbound call when a person answered. A machine gets a voicemail from the Worker. |
| `POST /twilio/call-events/outbound-status?reminder=<id>` | A reminder call's status callback | The same checks | `/status-callback`, after the outcome is recorded |

The last two routes belong to reminder calls the assistant places ([docs/reminders.md](reminders.md)). The call object runs the same call for them, with two additions in code before any turn: it asks for the policyholder by name and says nothing about the claim until they confirm, and on any call, incoming or outbound, a caller who says "stop calling me" is opted out of calls and the call ends.

Each signature check uses the webhook signing key or the auth token, the same check as the SMS channel ([docs/sms-channel.md](sms-channel.md) has the table), and writes one log line, accepted or refused. For an incoming call signed with the signing key it reads:

```json
{"event":"webhook.signature","outcome":"accepted","route":"/twiml","secret":"shared_key","algorithm":"HMAC_SHA256","reason":"valid","url_basis":"configured_public_host","beta_settings_header":false}
```

The socket upgrade and the callbacks write the same line with `"route":"/ws"`, `"route":"/conversation-relay-callback"`, or `"route":"/twilio/call-events/status"`. No line holds a secret, a signature, or the key id.

A tunnel or proxy can change the scheme the Worker sees. Behind a Cloudflare quick tunnel, `wrangler dev` gets `http://<host>/...` for a request Twilio sent to, and signed over, `https://<host>/...`. So the check also tries the public HTTPS address: `https://` on `TWILIO_VOICE_PUBLIC_DOMAIN` with the request's path and query, then the URL as received, then the received URL with `http` changed to `https` (for the socket, `wss://` in place of `ws://`). That's safe because every one of these is still checked against the secret, so an extra address only helps a request that was signed with the secret for that exact address. The host comes from configuration or the received URL only, never from a header such as `X-Forwarded-Host`, `X-Forwarded-Proto`, or `CF-Visitor`. `url_basis` in the log line says which address matched: `configured_public_host`, `received`, or `received_https`. The TwiML always gives Twilio Conversation Relay `wss://` and `https://` URLs, on the configured host when the signature matched it and on the received host otherwise, whatever scheme the Worker saw.

`/twiml` is the path `scripts/twilio/resource-bodies.ts` sets as each number's voice webhook, and `/twilio/call-events/status` the path it sets as each number's call status callback. The other two are the SDK's default paths. The status callback was added to setup on December 10, 2026, after the real calls, so a real account gets it only after `make update-webhooks DOMAIN=<host>` (or `make setup-twilio`) runs again. Until then, the route receives nothing from that account.

The call objects get the same filtered bindings as the SMS channel, so they never see the service-role key or the reset dispatch token.

## How the firm is routed

The firm comes only from server-side configuration: the number that was called (`To` in the signed incoming-call form), looked up in the routing table the SMS channel builds from `TWILIO_PHONE_NUMBER_<FIRM>` and `TWILIO_CONVERSATION_CONFIGURATION_ID_<FIRM>`. Nothing the caller says is read for routing. The caller's number (`From`) identifies the policyholder within the routed firm only.

`routeCall` in `src/channels/voice/call-routing.ts` passes the called number to the SMS channel's `routeEvent`, so its rules all apply and all fail closed:

1. A table with problems (a number or configuration id shared by two firms, a malformed key) routes nothing.
2. An unknown number is refused.
3. A firm without a Conversation Configuration id is refused.
4. A call whose caller is one of the firms' own numbers is refused.

Before routing, the call must have a well-formed `CallSid`, this account's `AccountSid`, an inbound direction, and E.164 numbers at both ends, so a withheld caller id is refused too. After routing, the Worker checks that the firm has agent credentials, that telemetry is off, that the Twilio and Supabase values are set, and that the model setting is valid. Any refusal plays one sentence ("Sorry. This number cannot take calls right now. Goodbye.") and hangs up, with a `voice.routing_refused` log entry.

Inside the object, the firm is fixed when the first incoming-call webhook creates the call. A later webhook for the same `CallSid` with a different called number or caller is refused, and the call keeps its firm. The agent session checks in the database that the account's one membership is the agent role in the routed firm's slug, and every read and write goes through that session, so row-level security and the audited functions scope them to that firm.

## Which conversation belongs to the firm

The object records the call's conversation id in `channel_conversations` for the routed firm, with the caller's policyholder when one policyholder in the firm has the number, and the `CallSid`. It calls `channel_conversation_record` under the agent's session. That table is how the Twilio Conversation Intelligence webhook finds the firm a result belongs to ([docs/twilio-setup.md](twilio-setup.md)).

The id comes from the Agent Connect SDK, and the object never reads it from anything the caller said. Every firm has a Conversation Configuration, so the SDK runs in orchestrated mode:

1. When it builds the TwiML for the incoming call, the SDK creates the call's conversation under the firm's Conversation Configuration and puts its id in the TwiML (`conversationId`, and the custom parameter `tacConversationId`).
2. After Conversation Relay's `setup` message, the SDK registers that conversation for the socket. If it couldn't create one in step 1, it asks Conversation Orchestrator for the active conversation with the call's `CallSid`.
3. The SDK then reports the id through the `webSocketConnected` callback, and again with every prompt in `onMessageReady`.

The object records it on the first of these and waits for that write before it runs the first turn. A conversation id already recorded for another firm is a routing error (`VL004`): the object logs `voice.routing_refused` with the reason `conversation_of_another_firm`, runs no turn, and ends the call. A failed write is logged as `voice.records_failed` and the call goes on.

Each call has its own conversation. Each firm's Conversation Configuration closes a voice conversation when the call ends, as Twilio's [Conversation lifecycle](https://www.twilio.com/docs/conversations/orchestrator/concepts/lifecycle) page recommends ("Close immediately when the call ends (recommended)", read December 11, 2026). The earlier setup kept a call's conversation open for 30 minutes after the last communication, so a call back from the same number in that time joined the earlier conversation, and the summary came only when the 30 minutes ran out. [docs/twilio-setup.md](twilio-setup.md#voice-conversations-close-when-the-call-ends) has the options, the choice, and the command that applies it to an existing account. What the call carries between calls (the turn count, offered times, and completed actions) is keyed on the firm and the caller's number in `conversation_states`, never on the conversation id, so a call back carries on whatever id Twilio gives it.

Two cases still give a call more than one id, or a call an earlier id:

- A call that reconnects after its object restarts can get a second conversation, since the first may close when the socket drops. The object records both for the routed firm, with the same `CallSid`.
- A call with no speech creates no communication, and Twilio's page says its conversation "remains `ACTIVE` indefinitely." A later call from that number may join it. The SDK then reuses the open conversation when Twilio answers its create with 409, and `channel_conversation_record` keeps the first call's `CallSid` on it. The app doesn't close such conversations yet.

## How the socket is authenticated

A real call on December 10, 2026 showed which secret signs each request. The voice webhook (`/twiml`) and the Twilio Conversation Orchestrator webhooks (`/webhook`) arrived signed with the shared signing key, using HMAC-SHA256, and passed the check. The Conversation Relay socket upgrade (`/ws`) arrived with no `X-Twilio-Webhooks-Signature-Settings` header, so Twilio signed it with the account auth token. Signing rules don't apply to the upgrade.

So the upgrade is admitted in one of two ways, decided from configuration:

| Worker has | Upgrade admitted when |
|---|---|
| `TWILIO_AUTH_TOKEN` | Its signature is valid (with the shared key if it carries the settings header, with the auth token otherwise) and its call token is valid |
| No auth token | It carries no settings header and its call token is valid. An upgrade that does carry the settings header is checked with the shared key, as before. |

Without the auth token, the call token is the only gate on the socket. That's the tradeoff. The token is 32 random bytes, used once, good for 60 seconds, and bound to the call's `CallSid`. It reaches Twilio only in the TwiML answer to an incoming-call webhook whose signature was checked with the shared key, and that answer is sent with `cache-control: no-store`. A call refuses its socket for good after 5 failed token checks. Whoever opens the socket must have received that TwiML, which is the same proof the signature gave, for this one socket.

`TWILIO_REQUIRE_SHARED_KEY_SIGNATURE=true` applies to the HTTP webhooks only. Twilio never signs the upgrade with a shared key, so the flag doesn't refuse a socket admitted on its token. Otherwise it would make every call fail.

A socket admitted on its token logs `{"event":"webhook.signature","outcome":"accepted","route":"/ws","secret":"call_token","algorithm":"none","reason":"call_token_valid",...}` only after the call object accepts the token. A refusal names the check, such as `call_token_wrong`, `call_token_used`, `call_token_expired`, or `call_token_locked`. No log line the app writes holds the token or the socket URL. The token is in the URL's query, though, so `wrangler dev`'s own request lines and any platform request log can show it. It's single use and expires in 60 seconds.

## How the socket is bound to the call

There are two checks on the WebSocket upgrade when the Worker has the auth token, and one, the token, when it doesn't.

Twilio documents that "Conversation Relay includes an `X-Twilio-Signature` header in the initial WebSocket handshake request," checked with the auth token and the request URL ([Conversation Relay onboarding guide](https://www.twilio.com/docs/voice/conversationrelay/onboarding), page dated September 25, 2026, read December 10, 2026). The page doesn't say how the query string is signed. The Worker accepts the signature in either of two shapes: the one the SDK's own server checks (`wss://host/ws` with the query parameters as signed parameters), or the full URL with its query and no parameters, the way a GET webhook is signed. Either shape is checked with whichever secret the request's headers call for: the webhook signing key when it carries `X-Twilio-Webhooks-Signature-Settings`, and the auth token when it doesn't. An upgrade that fails gets 403 and never reaches a call object.

Twilio's pages on the signing key don't mention WebSocket connections, and a real call confirmed that the upgrade is signed with the auth token. "How the socket is authenticated" covers what the Worker does when it has no auth token.

The second check binds the socket to the call. When the object answers the incoming-call webhook, it makes 32 random bytes, keeps only their SHA-256 digest, and puts the token in the socket URL inside the TwiML (`callToken`). The object accepts an upgrade only when:

1. The `callSid` in the URL is this object's call.
2. The token's digest matches, compared in constant time.
3. The token hasn't been used, and no socket is open yet.
4. The token is less than 60 seconds old.

A wrong guess doesn't use the token up. A retried incoming-call webhook gets a fresh token, and the earlier one stops working. A `setup` message on the socket for any other `CallSid` closes it. Only whoever received the TwiML over the signed webhook knows the token, so a socket opened by anyone else is refused, even with a valid signature.

## What one turn does

The SDK hands each complete prompt to the object's `onMessageReady` callback. One turn:

1. Loads the carried state once per call with `conversation_state_load`, the same per-firm, per-policyholder state the SMS channel stores.
2. Waits a settle window of 600 milliseconds, and merges any complete prompt that arrives in it into the same message (see "Speech in fragments").
3. Loads the conversation context through the port, for the spoken wording only.
4. Runs `handleTurn` with the routed firm's id, the caller's number, `channel: "voice"`, and the carried state. The core decides everything, with the same tools, limits, and guardrails as for SMS.
5. Says "One moment." once, through `sendResponse`, when the core is about to run a tool other than a handoff, every guardrail has cleared the message, and none of the model's words have been spoken yet.
6. Says "I'm still working on that." once when the turn has said nothing (no sentence and no "One moment.") 2.5 seconds after it started, and goes on with the turn. A turn says at most one of these two lines.
7. Stops waiting when the turn runs past its hard limit of 12 seconds, or when a model call times out (8 seconds) with nothing written. The caller hears the fixed handoff reply ("I could not finish that request, so I have asked a person at" the firm "to call you back."), a handoff with the reason `technical` is recorded, and the call stays open. The core is told to stop before any write, and a late answer's tokens still count on the receipt. A model call that fails is handled the same way by the core, which records the handoff itself.
8. Streams the model's own words, when the reply is model text, a sentence at a time as the model writes them, each after it passes the core's reply screens (see "Streaming the model's words").
9. Chooses the spoken words for the rest of the result (see "Spoken replies") and sends them as text tokens, one sentence per token, in the same reply. When the turn ends, the SDK's `sendStreamingResponse` sends an empty token with `last: true`, which marks the end of the reply.

Prompts on one call run in order, since the SDK queues them per conversation.

## Streaming the model's words

The core passes each screened sentence of the model's text to the call as soon as it's released (`onReplySentence`, described in [docs/agent.md](agent.md) under "Streaming the reply"). The call opens one reply on the socket on the first sentence (`src/channels/voice/outgoing-reply.ts`), keeps it open while the turn runs, and adds whatever the turn sends after the model's words, such as the person-only handoff after a sentence that failed a screen. The reply closes when the turn ends, and the SDK then marks the last token.

Nothing is spoken before the model has finished its call and ended in text, so a note the model writes to itself before a tool call is never heard. The model's notes to itself are dropped from its reply too. [docs/agent.md](agent.md) has both rules. Nothing is spoken before the topic classifier and the inbound guardrails have cleared the turn. A turn that has spoken any of the model's words is never run again with a later fragment, since the caller already heard them. Fixed template replies, which most turns end with, aren't streamed from the model. They're built after the turn and sent as sentence tokens.

## Speech in fragments

People pause mid-thought, and speech recognition sends each part as its own complete prompt. On a real call, "Next Saturday." and "Anytime after 4pm." arrived three seconds apart and were answered as two turns. `src/channels/voice/prompt-settling.ts` merges them:

1. The object notes each complete prompt as it arrives on the socket, before the SDK hands it over.
2. When the SDK hands a prompt over, the turn waits the settle window and merges any prompt that arrived meanwhile. It waits again after each merge, up to 4 prompts.
3. While the turn runs, a newer prompt stops it before anything is written, and the turn runs again with the merged text. The core checks before each model call and before each write.
4. A turn that wrote something (a confirmation, a move, a proposal, or a handoff) is never merged with what came after it. The next prompt is a turn of its own.
5. A prompt that was merged into an earlier turn is skipped when the SDK hands it over later.

A turn that's stopped and run again counts its tokens on the call's receipt, and counts as one turn.

## Spoken replies

The core's templates in `src/agent/messages.ts` are written for SMS. `src/channels/voice/spoken-replies.ts` holds voice versions and picks one from the turn's outcome and actions.

- The greeting, sent as Conversation Relay's `welcomeGreeting`, says "This is the automated scheduling assistant for" and the firm's name. Nothing the caller's line picks up can stop it (see "Line noise and the greeting"). The core's own SMS introduction is dropped from the first reply, since the caller already heard it. The first reply opens with it again only when the caller may have missed the greeting.
- Every date and time is rewritten for speech right before it's sent, in the templates and in model text alike: "8:00am" and "8 00am" become "8 AM", "2:30pm" becomes "2 30 PM", "12:00pm" becomes "noon", and "December 19" becomes "December 19th". A text-to-speech voice read "8 00am" as "eight zero AM" on a real call.
- When the time the caller picked can't be booked, they hear "That time is no longer open." and then the open times. The code writes both, so no words from the model are spoken in that turn.
- Open times are offered in one sentence, grouped by day: "Corin is free tomorrow at 8 AM or 9 AM, or Monday at 8 AM. Which would you like?" A day in the coming week is named by its weekday, and a later one by its date.
- The caller can pick by position, day, or time ("the second one", "the Monday one", "noon"). The core resolves the choice in code and asks again only when it fits more than one time.
- Model text, which only appears in a clarifying question and passes the core's reply screens a sentence at a time, is read without URLs, email addresses, or symbols.
- A greeting or a one-word opener from the caller ("Hello?", "Hi", "Yes?") gets the fixed opening question with no model call.
- Names (the firm's and the adjuster's) are read as stored.
- The handoff for a coverage, claim value, liability, or payment question says only that a person at the firm needs to answer it and will call back. It doesn't name or discuss the topic.

## Line noise and the greeting

On a real call on December 11, 2026, the caller switched from the earpiece to the speakerphone as the greeting began. Twilio Conversation Relay stopped the greeting within a second, sent the noise as a prompt, and the app answered with the fixed opening question, "I can confirm your inspection on …, or help you move it. Which would you like?" The caller never heard which firm or what kind of assistant had answered. The log showed the turn as `outcome: clarifying` with no model call and no `voice.interrupted` event before it, so the app didn't stop the greeting. Conversation Relay did.

Two changes close that gap. `src/channels/voice/greeting.ts` holds both.

### Nothing interrupts the greeting

Conversation Relay's `welcomeGreetingInterruptible` attribute "controls what interruptions from the caller are permitted during the welcome greeting." Twilio's [ConversationRelay noun](https://www.twilio.com/docs/voice/twiml/connect/conversationrelay) page (read December 11, 2026) gives its values as `none`, `dtmf`, `speech`, or `any`, with `any` as the default. The `interruptible` attribute, which covers every reply after the greeting, takes the same values and also defaults to `any`.

The Agent Connect SDK 2.8.0 passes the attribute through. `VoiceChannel.handleIncomingCall` types `hostTwimlOptions` as `VoiceTwiMLOptionsConversationRelay`, which has `welcomeGreetingInterruptible` with those four values, and the TwiML builder copies it to the `<ConversationRelay>` element unchanged. So the call object sets it with the greeting:

```ts
hostTwimlOptions: {
  websocketUrl: socketUrl.toString(),
  actionUrl: `https://${live.publicHost}${VOICE_ACTION_CALLBACK_PATH}`,
  welcomeGreeting: greeting,
  welcomeGreetingInterruptible: "none",
},
```

It applies to every greeting the object sends: an incoming call's, a reminder call's, and the one after a reconnect. `interruptible` is left at Twilio's default, so a caller can still talk over any later reply. On the same call, the caller interrupted a later reply and that worked. `test/channels/voice/workers-runtime.test.ts` checks the TwiML the real SDK writes. It carries `welcomeGreetingInterruptible="none"` and no `interruptible` attribute.

We chose `none` over `speech` or `dtmf`. Line noise reaches Conversation Relay as speech, and the app doesn't take keypresses. The tradeoff is that a caller who already knows what they want waits for the greeting to finish, about 10 seconds for Harbor Ridge's. Conversation Relay's `reportInputDuringAgentSpeech` defaults to `none`, so what the caller says over the greeting isn't sent to the app either.

### The first reply names the firm when the greeting may have been missed

The app doesn't rely on Twilio alone. On an incoming call, the first reply opens with the firm's introduction, the same words the greeting uses (`introduction(firmName)` in `src/agent/messages.ts`), when the caller's first prompt arrived before the greeting could have finished playing.

It's decided in code, with no model call. Conversation Relay doesn't report when the greeting finishes, so the call estimates the shortest time it could take: its length at about 18 characters a second (`GREETING_FASTEST_MS_PER_CHARACTER`, 55 ms per character), counted from the incoming-call webhook. The greeting can't start before the webhook is answered, so a prompt that arrives sooner was spoken over it. Text-to-speech voices on calls read closer to 14 or 15 characters a second, so the estimate errs toward a greeting that finished. Harbor Ridge's greeting is 155 characters, about 8.5 seconds at that rate.

The introduction goes on whatever is said first in the turn: the reply, the holding line, the acknowledgement, or the model's first streamed sentence. It's said once a call. Each time, the call logs a `voice.introduced` line with the reason (`prompt_during_greeting`) and how many milliseconds after the webhook the prompt arrived, and nothing the caller said.

A caller who heard the whole greeting isn't told again. Until December 24, 2026, a clarifying first reply also opened with the introduction. On two real calls that day, the first prompt arrived 11 and 14 seconds after the webhook, and the callers heard the same sentence twice in a row. We removed that case.

A reminder call is left as it is. Its opening says who is calling and asks for the policyholder by name, and "Who is this?" gets a short line that says who is calling again ([docs/reminders.md](reminders.md#the-conversation)).

### Why an early prompt is answered and not ignored

We considered ignoring a prompt that arrives in the first moments of a call and holds no words worth acting on. We didn't, for two reasons. When the greeting was cut off, ignoring the prompt leaves the caller in silence, still not knowing who answered, until the silence check asks "Are you still there?" 20 seconds later. And a greeting or a one-word opener ("Hello?", "Hi", "Yes?") already gets the fixed opening question in code with no model call, which now opens with the introduction. A noise prompt that the core can't read as an opener costs one model call at most.

## Interrupts, silence, and the time limit

| Event | What happens |
|---|---|
| The caller interrupts | The SDK cancels the stream and sends an empty final token. The object stops making tokens, and the rest of the reply is dropped. The turn's write, if it made one, stands. The next prompt is a new turn. The history the model sees next holds only the words Conversation Relay reports the caller heard (`utteranceUntilInterrupt`), and only when they're the start of what was sent. Otherwise the history keeps the whole reply. If the reply listed open times, only the ones the caller heard are booked at once. A choice of another is read back first ([docs/agent.md](agent.md#what-they-heard-or-saw)). |
| 2.5 seconds with nothing said in a turn | The holding line, once per turn. The turn goes on. |
| 12 seconds in one turn, or a model call that times out | The fixed handoff reply, a recorded handoff, and the call stays open (see "What one turn does") |
| Speech or noise during the welcome greeting | Nothing stops the greeting (`welcomeGreetingInterruptible="none"`). If a prompt still arrives before the greeting could have finished, the first reply opens with the firm's introduction (see "Line noise and the greeting"). |
| A partial prompt (`last: false`) | The SDK doesn't start a turn. The object treats it as the caller talking and restarts the silence timer. |
| A second complete prompt soon after the first | It's merged into the same turn, during the settle window or while the turn runs and hasn't written anything (see "Speech in fragments"). |
| The same answer twice within 4 seconds, with nothing new heard in between | It's one answer heard twice, and it isn't a turn. When it cut the reply off, the part the caller didn't hear is said again in code, and the history keeps the whole reply (`src/channels/voice/playback.ts`). |
| 20 seconds with no prompt after a reply has played | Conversation Relay doesn't report when speech ends, so the timer starts when the reply's estimated playing time has passed: its length at about 13 characters a second (`SPEECH_SLOWEST_MS_PER_CHARACTER`, 75 ms per character), counted from when it was sent and queued behind anything still playing. An interrupt stops the estimate. The assistant asks "Are you still there?" After a second silence, it says goodbye and ends the call. |
| 10 minutes from the incoming call | The assistant says the call has reached its time limit and ends it. A turn in progress finishes first. |
| The socket closes | The object clears its timers, waits for a turn in progress, saves the state, and records the receipt. Its later callbacks don't record the call again. |

## Handoff and ending a call

Every handoff is recorded through `handoff_record`, as before. Only three kinds end the call, and so does a caller who needs nothing more:

| Handoff | What the caller hears | The call |
|---|---|---|
| A person-only topic (coverage, claim value, liability, payment) | That a person needs to answer it and will call back | Ends |
| The caller asked for a person | That a person will call back | Ends |
| The conversation limit: 6 turns in a row with no action, or the conversation's token budget | That a person will call back | Ends |
| No handoff: the caller says they need nothing more ("No, I'm good", "That's all, thanks") after an action or "Is there anything else I can help with?" | "Thank you for calling" and the firm's name, then "Goodbye." On a reminder call the firm placed: "Thank you for your time. Goodbye from" and the firm's name. | Ends, with the ending `nothing_else` |
| Anything else (unclear, cannot help, a failed request) | That a person will call back, and what the assistant can still help with | Stays open |

Hanging up after one sentence was abrupt on a real call where the caller was still mid-request. A handoff that keeps the call open says, for example, "I've asked a person at Harbor Ridge Adjusting to call you back. I can still confirm your inspection or help you move it. What would you like to do?"

When a turn ends the call, the object speaks the handoff message and ends the Conversation Relay session. It sets the SDK's `session.pendingHandoffData` to an `end` message, and the SDK sends it after the last token of the reply. If the caller interrupts the handoff message, the object sends a short "Goodbye." that carries the `end` message.

Conversation Relay then requests the `<Connect action>` URL, `POST /conversation-relay-callback`. The object passes the form to the SDK's `handleTwilioProviderCallback` and answers with TwiML that hangs up. If the socket is still open 10 seconds after the `end` message, the object closes it.

We chose to end the call over transferring it. The handoff is recorded through `handoff_record` (by the core, through the Supabase port), so staff see it on the handoffs page and call the policyholder back. A transfer would need a number per firm to dial, which no configuration holds today, and it would answer the action callback with `<Dial>` in place of `<Hangup/>`. The same `end` path closes a call that has nothing to do (a caller who isn't a policyholder in the firm, or a policyholder with no upcoming inspection, see the next section), a call that went silent, a call over its time limit, and a turn that failed before the core could reply. The `handoffData` JSON names only the reason.

## Callers who aren't policyholders

When the caller's number isn't a policyholder's in the routed firm, the assistant says "I could not find your number in" the firm's records and that a person at the firm will follow up, then ends the call. The core makes no change and there's no receipt, since a receipt needs an appointment or a claim.

So that a person does follow up, the object records a handoff for the number with `handoff_record_unmatched`, under the agent's session, while the reply is spoken. The handoff holds the caller's number in place of a policyholder, with the reason `unknown_number`, and staff see it on the handoffs page with the number and the channel. The database records at most one per number per firm in 24 hours, so a wrong number or spam calls add one row a day. `handoff_record` itself still needs a policyholder.

The caller's number is personal data. It's stored on the handoff and readable by the firm's active members, like every handoff, and it's never logged. The object logs `voice.unknown_caller` with the firm, the `CallSid`, and what the database answered (`recorded`, `recent`, or `known_number`).

A known policyholder with no upcoming inspection hears the claim-letter line ("Please call the number on your claim letter") as before.

## Conversation continuity

The call loads the state the SMS channel stores for the firm and the caller's number, and saves it at the end of the call with the same 24 hour lifetime. A caller who texted earlier and was offered open times can pick one by voice ("the first one") without asking again. The stored state holds the turn count, unclear turns in a row, turns in a row without an action, tokens used, offered slots, and the actions the assistant completed. The transcript isn't stored, so the model sees the call's own turns only. Within a call, the transcript is carried between turns in the object's memory and its storage (see "Call state that survives a restart"). State is saved only when the call found an appointment, the same rule as SMS.

## What the call records

At the end of the call, the object records one receipt through `receipt_record` under the agent's session, with channel `voice`. The database prices it ([docs/receipts-and-costs.md](receipts-and-costs.md)). The arguments are built by `callReceiptArguments` in `src/channels/voice/call-receipt.ts`, which takes the SMS channel's `receiptRecordArguments` for the same receipt data and sets the voice seconds.

| Receipt field | What the call puts there |
|---|---|
| Model name | The configured model's name |
| Input and output tokens | Summed over the call's turns |
| Tool calls | Summed, held at 100 by the column's CHECK |
| Latency | The model and classifier latency the core reports, summed |
| Outcome | The most consequential outcome of any turn: handed to a person, then proposal created, then rescheduled, then confirmed, then no action. A call closed as abandoned whose turns did no more than no action records `abandoned`. |
| SMS segments out and in | 0 |
| Voice seconds | The call's length as the object measured it, from the incoming-call webhook to the socket closing (or to the final status callback, when the socket never closed cleanly), rounded up to a whole second. The database bills whole minutes for the inbound call minute and the Conversation Relay minute. |
| Orchestrator characters | The caller's complete prompts plus every character the object sent to be spoken, the greeting included |
| Memory generation characters | Null, because the Worker can't see what Twilio reads to generate memories. This alone marks the receipt partial. |
| Memory recalls | 0, because the SDK's memory mode is left at its default, which recalls nothing |
| Cache read and write tokens | Summed over the call's turns, or empty when any turn's model didn't report them |
| Model calls, classifier, model, and tool milliseconds | Summed over the call's turns |
| Time to the first token | The longest wait in the call from a caller's prompt to the first text token sent back |

A handoff is recorded through `handoff_record` with channel `voice` when the turn makes it, or through `handoff_record_unmatched` for a caller who isn't a policyholder. The call's conversation is recorded through `channel_conversation_record`. A call with no turn, or one whose turns found no appointment or claim, records no receipt.

The existing functions can't hold everything a call has. These are for review:

- There's no place for the number of turns or the number of interrupts.
- The receipt holds one outcome, so a call that confirmed and then filed a proposal shows only the proposal.

The object logs the turns, interrupts, and first-token time in its `voice.call_ended` entry, with no phone number, token, or spoken text. Each `voice.turn_done` entry carries the turn's timing: `classifier_ms`, `model_ms` (one figure per model call), `tool_ms` (one per tool call), `model_calls`, and `turn_ms`. The core returns the same figures in the turn's receipt data as `timing`, and the call's receipt stores their sums.

Three of the measured figures haven't been checked against a real account. Twilio bills a call from when it's answered, and its own `CallDuration` arrives in the status callback, after the receipt is written. Whether Orchestrator counts the greeting, partial prompts, or an interrupted reply's unsent words isn't known. A reply cut off by an interrupt counts only the tokens already sent.

## Telemetry

The Agent Connect SDK sends usage events to Segment unless `TAC_ANALYTICS_DISABLED` is `true`. In a Durable Object that stays awake for a call, the SDK's Segment client would flush on its own 10 second timer, which the voice spike observed. `wrangler.toml` sets the value, the Worker refuses a call when it isn't `true`, and `createVoiceRuntime` refuses to build an Agent Connect instance without it.

The Workers-runtime test holds a call open for 11 seconds in real time, past the SDK's flush interval, and checks that no request reached `api.segment.io`. The SDK fixes the interval at 10 seconds with no setting, and the Workers runtime has no fake timers, so the test waits.

## Cost of a call's Durable Object

Cloudflare's [Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) page (dated November 13, 2026, read December 10, 2026) lists these Workers Paid rates:

| Item | Included each month | Then |
|---|---|---|
| Duration | 400,000 GB-s | $12.50 per million GB-s |
| Requests | 1 million | $0.15 per million |

The page says "Calling accept() on a WebSocket in an Object will incur duration charges for the entire time the WebSocket is connected," that duration is billed on 128 MB of memory whatever the object uses, and that incoming WebSocket messages count as requests at a 20:1 ratio.

The call object accepts its socket without hibernation, so it's billed for every second of the call. One minute is 0.125 GB × 60 seconds = 7.5 GB-s, which is about $0.000094 after the included amount, or about $0.094 per 1,000 call minutes. The included 400,000 GB-s cover about 53,300 call minutes a month. A call adds about 4 requests to the object (the incoming call, the socket, and the two callbacks) plus one per 20 messages from Conversation Relay. These figures are arithmetic from the published rates. They don't include the Worker's own requests, telephony, speech, or the model.

## Call state that survives a restart

An object can restart in the middle of a call, on an eviction or a deploy. Cloudflare's [Durable Object lifecycle](https://developers.cloudflare.com/durable-objects/concepts/durable-object-lifecycle/) page (dated October 30, 2026, read December 10, 2026) says "When a Durable Object is shut down, WebSocket connections are terminated automatically." It describes a deferred code update strategy, under which an active object can keep its current code until a `max_delay`, after which "it resets and adopts the new code," and it says deferral is best effort. This channel sets no update strategy, so a deploy should be expected to restart objects holding live calls.

So the object writes what a turn needs to its own Durable Object storage (`src/channels/voice/call-store.ts`), one record under one key, after every step that changes it: the incoming call, each socket token, the socket opening, each turn, an interrupt, the call's ending, and the receipt. The record holds:

| Part | What's stored |
|---|---|
| The call's identity | The signed incoming-call form, the public host, the routed firm's slug, and when the call started |
| The socket token | Its SHA-256 digest, its expiry, and whether it was used, never the token. The count of failed token checks is stored too. |
| The conversation | The Twilio conversation id and what recording it answered, and the carried state: the turn history the model sees, offered times, completed actions, and the turn counters |
| Usage and flags | The receipt totals, the characters sent to be spoken, the first-token times, the interrupt count, every flag a turn raised, and the call's ending |
| The receipt | Whether it was written: not yet, being written, recorded, skipped, or failed |

The record holds the caller's number, inside the signed form, as the object's memory does. When the call's records are written, the object replaces it with a closed record that holds the firm, the `CallSid`, the ending, and the receipt answer, and no number, state, or history.

A restarted object reads the record before it answers any request:

1. It routes the call again from the stored signed form with the server-side routing table. A call that now routes to another firm, or not at all, is refused.
2. It signs in as the firm's agent again and builds a new Agent Connect instance.
3. The used socket token stays used. The digest and the used mark are stored before the socket is accepted, so an upgrade with the old token is refused with `used`.
4. When Conversation Relay posts the action callback with `CallStatus` still `in-progress`, the object answers with new Conversation Relay TwiML in place of a hangup: a fresh single-use token, and the greeting "Sorry, we were cut off. I can confirm your inspection or help you move it. What would you like to do?" The new socket's turns carry on with the stored history, offered times, and totals.
5. The receipt is written once. A record that says it was recorded, skipped, or failed isn't written again. A record that says a write had started, with no answer stored, is never sent again either, since it may have landed. The object logs `voice.records_failed` with the reason, and the receipt for that call may be missing.

The Workers-runtime test restarts a real call's object with `ctx.abort()`, which resets it the way an eviction does and keeps its storage. That this is how Conversation Relay behaves when a real object restarts is unconfirmed (see the table at the end).

### The alarm that closes a call nobody calls back about

Without the action callback or the status callback, a restarted call would have nothing to wake it, and its live record, with the caller's number in it, would stay in storage. So every write of the live record also sets the object's Durable Object alarm to 10 minutes 10 seconds from then (the longest call plus the wait for Twilio to close the socket, `storedCallLimitMs` in `call-session.ts`). The first write, when the incoming call is answered, sets it, and each later write moves it on, so a call that's still active never reaches it. A live call writes its record on every turn, interrupt, and socket change, and ends itself on silence or at its time limit before then.

When the alarm fires, the object reads the call back if it restarted, and then:

1. A call whose records are already written, by this object or before a restart, is left alone.
2. A call still open is closed as abandoned, unless it already had an ending, and logs `voice.call_ending` with `call_status` `no_callback`. Its records are written by the same code the status callback uses, which runs once, so the receipt is never written twice. The live record is replaced by the closed one, and the alarm is removed.
3. A record the object can't read back into a call, such as one whose firm no longer routes, is replaced by a closed record with no number, and a receipt that was owed is logged as missing with `voice.records_failed`.

The alarm is set as a delay on the Worker's own clock, so a test's fixed clock can't set it in the past. A live record stored before this alarm existed gets one only on its next write. `test/channels/voice/call-session.test.ts` covers the alarm with the in-memory storage and a fake clock: when it's set and moved, a restarted call closed once with one receipt and no number left, the alarm and the status callback arriving together, a call already closed, an ending kept, and a record that can't be read back. No test has fired a real Durable Object alarm in Miniflare.

## The call status callback

Setup points each number's call status callback at `POST /twilio/call-events/status` (`StatusCallback` on the number, with `POST`). Twilio requests it when a call to the number ends. The Worker checks the signature, reads the call's fields as it does for an incoming call, and routes the firm from the called number through the routing table. A callback whose number routes to no firm gets 403 and never reaches a call object. The object then checks that the `CallSid`, the `AccountSid`, and the routed firm are the call's own.

On a final status (`completed`, `busy`, `failed`, `no-answer`, or `canceled`), the object closes a socket that's still open and writes the call's state and receipt, once, whether or not the socket closed cleanly. A later status callback, the socket's close, or the action callback finds the records already written and writes nothing more.

A call is recorded as abandoned (`ending: "abandoned"` in `voice.call_ended` and the closed record) when the final status arrives before the assistant ended the call and one of these holds:

- The status is `busy`, `failed`, `no-answer`, or `canceled`.
- No socket ever opened.
- The socket was lost to a restart and never reconnected.
- A turn was still running.

A caller who hangs up between turns is a normal ending.

An abandoned call whose turns did no more than no action records the receipt outcome `abandoned`. A call that confirmed, moved the visit, filed a proposal, or handed off before it was abandoned keeps that outcome, since the change happened, and the log and the stored record still say it was abandoned. A call abandoned before any turn ran records no receipt, as before, because no turn found an appointment or a model to name. The Conversations page shows an abandoned call as "Call ended early", and the cost report counts it on its own row and never as a saved inspection.

## Configuration

The voice channel reads the SMS channel's values (`docs/sms-channel.md`) and adds one binding, the `CALL_SESSIONS` Durable Object namespace in `wrangler.toml`, with the migration tag `v1-call-sessions`. `wrangler.toml` also aliases `ws` to `src/channels/voice/ws-module-replacement.ts`. Without that alias the first spoken reply fails, as the spike showed.

| Setting | Default | Where |
|---|---|---|
| Socket token lifetime | 60 seconds | `DEFAULT_CALL_TIMINGS` in `call-session.ts` |
| Silence before the assistant checks in | 20 seconds | Same |
| Longest call | 10 minutes | Same |
| Wait for Twilio to close the socket after `end` | 10 seconds | Same |
| A stored call with no activity before the alarm closes it | 10 minutes 10 seconds | `storedCallLimitMs`, the longest call plus the wait above, same |
| Settle window after a complete prompt | 600 milliseconds | Same |
| Silence in a turn before the holding line | 2.5 seconds | `firstSentenceBudgetMs`, same |
| Longest a turn may run before the fixed handoff reply | 12 seconds | `turnHardLimitMs`, same |
| What's said when a turn is slow | "I'm still working on that." | `SPOKEN.holding` in `spoken-replies.ts` |
| What's said while a tool runs | "One moment." | `acknowledgement` in `CallSessionDependencies`. Null says nothing. |
| Per-turn debug log | Off | `VOICE_DEBUG_TURNS=true`, for local development only |
| Longest wait for one model call | 8 seconds | `modelCallTimeoutMs` in `src/agent/manifest.ts` |
| Output tokens for one model call on a call | 600 | `outputTokensPerCall` in the same file |
| Reasoning on a call's turns, text turns, and the classifier | Off | `REASONING` in the same file |

## Debugging a call

The app's logs never hold what anyone said. For local development, set `VOICE_DEBUG_TURNS=true` in the Worker's environment, and each turn also writes a `voice.turn_debug` entry with the model's tool calls by name, the outcome, the handoff reason, the guardrail flags, the injection signals by name, and the timing:

```json
{"event":"voice.turn_debug","firm":"harbor-ridge","call_sid":"CA...","tools":"file_proposal","outcome":"proposal_filed","handoff_reason":null,"flags":"","injection_signals":"","tool_timing":"file_proposal:4","model_calls":1,"classifier_ms":null,"model_ms":"812","tool_ms":"4","turn_ms":1430}
```

Leave it off anywhere but your own machine. The entry holds no utterance text, but it does show what each caller did.

The words of a call aren't in the app's logs. Twilio keeps its own record of each conversation, with what the caller said and what the assistant said, and you can read it through Twilio's API by the call's conversation id, which the object records in `channel_conversations`. That's how the calls on a real model were reviewed.

## What the first calls on a real model changed

The second, third, and fourth conversations on December 10, 2026, on Claude Haiku 5.5, showed these problems. On the longest, 6 turns took 16.9 seconds of model time, and the longest wait from the caller finishing to the first spoken word was 5.2 seconds.

| Problem on the call | What changed |
|---|---|
| After moving the inspection, the assistant told the caller it hadn't moved it and hadn't checked open times | Every turn, the model gets a trusted record of the appointment as the database has it and the actions completed so far, and earlier tool calls are replayed with their results. Model text that denies a recorded action is replaced with the appointment's state ([docs/agent.md](agent.md)). |
| Asking which Saturday, then what time, counted as two unclear turns and ended the call | A turn is unclear only when the request can't be told. A separate cap of 6 turns without an action keeps a conversation from looping. |
| "Next Saturday, anytime after 4pm" could never become a proposal | `file_proposal` takes a day and a time of day in the caller's words. Code resolves them with the app's clock and the firm's time zone. |
| "Next Saturday." and "Anytime after 4pm." arrived as two prompts and were answered separately | A settle window merges them, and a turn stopped before any write runs again with both. |
| "How many other customers are ahead of me" was flagged as an attack and the call ended | Mentioning other customers or a queue isn't a signal. The caller hears that the assistant can help only with their own inspection, and the call goes on. |
| Every handoff ended the call | Only a person-only topic, a request for a person, or the conversation limit ends it. |
| Up to 5.2 seconds of silence | The classifier runs alongside the model, "One moment." is said while a tool runs, the fixed instructions can come from the prompt cache, a call is capped at 600 output tokens and 8 seconds, and each turn's timing is logged. None of this has been measured on a real call yet. |
| "8 00am" was read as "eight zero AM", and three open times took a long sentence each | Times and dates are rewritten for speech, open times are offered in one sentence grouped by day, and a choice can name the day or the time. |
| The calls could be reviewed only from Twilio's own record | `VOICE_DEBUG_TURNS` logs tool names, outcomes, flags, and timing per turn, with no words. |

We expect the concurrent classifier to save roughly one classifier call's time on each turn, the acknowledgement to break up the wait before a tool result, and the prompt cache to cut the time to read the fixed instructions on later turns. These are expectations. The tests use a scripted model, so nothing here has measured an improvement.

## What the call at 10:30am on December 11, 2026 changed

| Problem on the call | What changed |
|---|---|
| The caller heard the model's note to itself, "The policyholder wants to ...", before a confirmation | Nothing from a model call is spoken until the call ends in text, and notes to itself are dropped from any reply |
| After the confirmation, a replaced reply asked "I can confirm your inspection ..., or help you move it. Which would you like?" | After an action, a replaced reply is the sentence built from the database, which asks what else the caller needs |
| "No, I'm good" was read as unclear, and a handoff asked a person to call back | It gets a fixed goodbye in code and the line ends the call, with no handoff. A decline is never unclear. |

[docs/call-script.md](call-script.md) gives callers a script for a demonstration call.

## What the next real call changed

The fifth conversation on December 10, 2026, after those fixes, on Claude Haiku 5.5, took 13.6 seconds of model time over 7 turns, and the longest wait before the first spoken word was 3.2 seconds. Twilio's guidance for voice gives a target of about 375 milliseconds median and 750 milliseconds at the upper limit for the model's time to first token.

| Problem on the call | What changed |
|---|---|
| Each turn waited for the whole model response before speaking | The model's words stream a screened sentence at a time (see "Streaming the model's words") |
| A turn that listed open times made 3 model calls | The template follows the list with no second call, and the classifier isn't called for a message made only of fixed scheduling words. [docs/agent.md](agent.md) has the calls per kind of turn. |
| Every call used the model's default reasoning | Voice turns and the classifier ask for no reasoning. Text turns asked for low until a later measurement moved them to off as well ([docs/model-evaluation.md](model-evaluation.md)). |
| "Hello?" was answered by the model, and the reply was replaced and flagged as a possible attack | A greeting or a one-word opener gets the fixed opening question in code, with no flag |
| "Let's go with the Monday one" went to the model, which asked to confirm, and nothing moved | A choice of an offered time is resolved in code, hesitations such as "um" included, and the move is made with its confirmation as the reply |

The unit tests run "Let's go with the Monday one", "the Monday one works", "Monday at 8 is fine", and "I'll take the second" and check each one moves the inspection with no model call. The first three already resolved in code before this change when they reached the core as written, so the real call's text must have differed, for example with a hesitation the resolver didn't know. The call's own transcript would confirm which. None of these changes has been timed on a real call. `npm run evaluate` ([docs/model-evaluation.md](model-evaluation.md)) measures the model's part from any machine.

## What the calls on December 24, 2026 showed

A person placed three calls on version 2.8.0 of the Agent Connect SDK. The first confirmed a visit in 2 turns. The second moved a visit and filed a proposal for a Saturday in 5 turns. The third changed nothing in 4 turns, and the caller hung up. The app recorded one receipt for each.

| What we found | What we did |
|---|---|
| A caller who asked whether their time still worked had the visit confirmed | A question about the time gets an answer and an offer to confirm. Nothing is written until the caller agrees. |
| The assistant introduced itself in the greeting and again in its first reply | The first reply leaves the introduction out when the caller has heard the greeting. |

Both changes have automated tests. No real call has run since.

### Can a call be recorded?

Yes, through Twilio's Recordings API. Twilio's recording and Conversation Relay pages, read December 24, 2026, don't say so, so we tried it on real inbound calls with the caller's agreement:

- Twilio accepted a request to record a call already in progress, with `RecordingChannels=dual`.
- The caller is on the first channel and the assistant is on the second. The caller listened and heard both clearly.
- The caller heard the whole greeting. On the first call, the recording was 25 seconds long and the app timed the call at 30. We haven't explained the difference.

A call that the app places hasn't been tried. The app doesn't record calls, and this repository holds no call audio. If you record calls, tell callers first and check the law where they are.

## Bundle size

With the voice channel, the shared webhook signature check, the Conversation Intelligence webhook, the conversation quality changes, the streaming and latency changes, the model capability table, and the receipt timing and cache columns, `npm run bundle:check` reported 11,992.91 KiB (1,328.64 KiB gzip) on December 10, 2026. Later the same day, before the call state, status callback, and slow-turn changes, it reported 12,154.67 KiB (1,357.42 KiB gzip), and after them 12,169.54 KiB (1,360.73 KiB gzip), so those changes added about 15 KiB (3 KiB gzip). The streaming and latency changes, with the OpenAI-compatible model, added about 20 KiB (5 KiB gzip), and the capability table with the parameter retry about 6 KiB (1 KiB gzip). The voice channel added about 153 KiB (38 KiB gzip) when it was first built, the signature check about 11 KiB (3 KiB gzip), the Conversation Intelligence webhook with the conversation records about 39 KiB (9 KiB gzip), and the conversation quality changes about 42 KiB (11 KiB gzip). Every figure is under the 64 MiB Worker size limit `docs/sms-channel.md` cites.

## Run the tests

```sh
npm test
```

`npm test` runs these with fakes and no network:

| File | What it covers |
|---|---|
| `test/channels/voice/greeting.test.ts` | The greeting's interrupt setting, the estimate of when the greeting could have finished, and when the first reply opens with the introduction |
| `test/channels/voice/units.test.ts` | Routing, the socket token, signatures, the call's receipt, and spoken replies |
| `test/channels/voice/outgoing-reply.test.ts` | One reply on the socket: the first sentence sent before the rest exists, a replacement after a cut, the last token marked on end, and an interrupt |
| `test/agent/latency.test.ts` | Reasoning settings, model calls per kind of turn, greetings, choices of an offered time, and every rule for a streamed reply |
| `test/channels/voice/conversation-quality.test.ts` | Speech for dates and times, the short offer of open times, which handoffs end a call, the false correction, and merging fragments with injected timers |
| `test/channels/voice/wiring.test.ts` | The Worker's routes, the webhook checks before any call object, bindings, telemetry, and `wrangler.toml` |
| `test/channels/voice/workers-runtime.test.ts` | Whole calls in Miniflare with the real SDK, one Durable Object per call, and the rule-based model |
| `test/channels/voice/call-session.test.ts` | The call session on a fake clock with a fake SDK: the holding line once at 2.5 seconds, the fixed handoff reply and a recorded handoff past the hard limit or on a failed model call, a call read back from storage that goes on with its history and writes one receipt, a receipt write cut off by a restart that's never sent again, the status callback, the history after an interrupt, one Twilio conversation per call (a reconnected call's second conversation id recorded with the same `CallSid`, and a call back recorded under its own id with the caller's saved state), and the introduction on the first reply to a prompt during the greeting or a clarifying first reply, on whatever is said first, once a call |
| `test/channels/voice/whole-call.test.ts` | Whole calls in Miniflare over a real socket. A model that streams a word at a time: nothing spoken until the held topic classifier answers, then the first sentence, the stream stopped at a sentence that claims an action, and the fixed reply after it, in that order with one final token. An interrupt that stops speech and leaves only the heard words in the next turn's history. An object reset with `ctx.abort()` mid-call that refuses the used token, reconnects through the action callback, goes on with its history, and records one receipt. A restarted call closed as abandoned by the status callback, and a status callback for a number no firm owns refused before any object. |

The Workers-runtime test also runs a call with the signing key and no auth token configured, from the incoming call through the socket and a spoken confirmation to the action callback, and refuses a call and an upgrade signed with the auth token when `TWILIO_REQUIRE_SHARED_KEY_SIGNATURE` is true. It covers a call to firm A that confirms, offers times, reschedules, and records its conversation for firm A, a caller who asks for a Saturday and gets a proposal, a scripted version of a real call as it should go now (confirm, ask for options, pick "the Monday option", ask for Saturday evening, then say "Next Saturday." and "Anytime after 4pm." as two fragments, ending with a filed proposal and the call still open), fragments that arrive while a turn runs, an interrupt mid-reply, a person-only question that hands off and changes nothing, a call to firm A's number that names firm B and a firm B claim, a caller who isn't a policyholder (one handoff with the number, and none for a second call that day), an unknown number, upgrades without the token or with a wrong, reused, or expired one, callbacks reaching the same object, one receipt at the end, continuity from a text to a call, silence, the time limit, and no request to Segment. It asserts that nothing left the Worker.

`test/channels/voice/stack.test.ts` runs the real Worker and call object against the separate local test stack (`supabase/test-stack`), after the SMS suite in `npm run test:stack`. It checks the greeting's firm name read under the agent's session, a confirm and its priced receipt (voice seconds set, partial only for Memory generation), a text message and then a call that share the conversation state, a handoff, line noise during the greeting answered with the firm's introduction and the opening question, a caller who isn't a policyholder and the handoff for the number, the call's conversation recorded for Harbor Ridge, and that no other firm's rows, row counts, or audit rows moved. It skips itself without the stack's keys.

```sh
npm run test:stack
```

## What a real call has and hasn't confirmed

A person's call on December 11, 2026 is in [What a person has tested](testing-status.md). The real calls on December 10, 2026, all ran before the changes in "Call state that survives a restart", "The call status callback", the holding line, the hard limit, and the interrupt history. The calls on December 24, 2026 ran after them and confirmed the status callback. No real call has tested the rest of what those changes add, so it has run only in the tests above. "Confirmed" below means seen on a real call. Everything else is untested on a real account.

| What | On a real call | Where it stands |
|---|---|---|
| A call end to end: greeting, caller recognized, a confirm with its audit row, a coverage question handed off, one priced receipt | Confirmed | First conversation (the second call placed), rule-based model |
| `/twiml` signed with the shared key, and the socket upgrade on `/ws` with the auth token | Confirmed | First conversation |
| The action callback signed with the shared key | Confirmed | First conversation |
| Conversation Orchestrator events reaching `POST /webhook`, signed with the shared key, and ignored as not SMS | Confirmed | First conversation |
| Conversation Intelligence posting to `/intelligence-webhook` during a call | Confirmed it was sent | The route didn't exist then. What it accepts now hasn't been seen on a real payload. Those posts came from a rule that runs on every communication, and Twilio documents that each text-to-speech fragment is a communication. |
| A call's conversation closing when the call ends, with the summary arriving soon after | Confirmed | December 11, 2026, after the setting was applied to the real account. The summary arrived 2 seconds after the call's receipt ([docs/twilio-setup.md](twilio-setup.md#voice-conversations-close-when-the-call-ends)). |
| The welcome greeting heard to the end through line noise | Found broken, then partly confirmed | December 11, 2026: line noise cut the greeting off within a second, and the first reply named no firm. Fixed since (see "Line noise and the greeting"). On the call at 10:30am that day, a person heard the greeting to the end. A first reply that names the firm after a cut-off greeting hasn't been tried on a real call. |
| The call status callback: which secret signs it, that it arrives after the socket closes, and its `CallStatus` values for an inbound call | Partly confirmed | December 24, 2026, three inbound calls: the shared key signed it, and it was the last of the call's requests to arrive. Its `CallStatus` values weren't logged. A real account needs `make update-webhooks DOMAIN=<host>` to get it. |
| Call state read back after a real restart or deploy | Not confirmed | Tested with `ctx.abort()` in Miniflare only |
| That Conversation Relay posts the action callback with `CallStatus` `in-progress` when the server drops the socket, and follows TwiML that reconnects | Not confirmed | The reconnect depends on it. Without it, the call ends and the status callback closes it as abandoned. |
| The holding line after 2.5 seconds, and whether a line sent with `last: true` and then a streamed reply are spoken with no gap | Not confirmed | Fake clock and Miniflare only |
| The fixed handoff reply after the 12 second hard limit or a model timeout | Not confirmed | Fake clock only |
| `utteranceUntilInterrupt` holding the words the caller heard, with the history and what counts as heard following it, and the estimate used when no interrupt is reported | Not confirmed | Miniflare, with the fake client reporting the first sentence |
| A streamed reply stopped at a sentence that fails a reply screen, with the fixed reply after it | Not confirmed | Miniflare only |
| Real time to the first spoken word with streaming, real speech recognition, a real model, and text to speech | Not confirmed | The fifth conversation, the last before streaming, waited up to 3.2 seconds |
| That 600 milliseconds is a good settle window for real callers | Not confirmed | |
| How Conversation Relay signs an upgrade whose URL has a query string, and that the query arrives unchanged | Not confirmed | Both shapes are accepted |
| The real `setup` message, the conversation id the SDK reports for a real call, and the order of the socket close, the action callback, and the status callback | The order is confirmed, the rest isn't | December 24, 2026, three inbound calls: the socket close and the action callback came in either order, and the status callback came last. Each call wrote one receipt. |
| That an `end` message with `handoffData` ends the session, and Twilio follows the `<Hangup/>` from the action URL | Not confirmed | |
| That a firm's Conversation Configuration and number reach only that firm's Twilio Conversation Memory store on a call | Not confirmed | |
| Whether Conversation Orchestrator's voice webhooks for a call (such as `CONVERSATION_UPDATED`) should reach the call's object | Not confirmed | They carry a conversation id and no `CallSid`, and the SMS channel ignores them |

Text turns, which share the conversation core with calls, are built and tested automatically against fakes. Reaching real phones by text needs your own US carrier registration for application-to-person messaging, which is left to you, and no real text message has been sent or received.

A real Cloudflare account still has to confirm that an object holding an accepted socket stays up for a whole call, what a deploy does to live calls, whether the "Network connection lost" error the spike saw after each clean close appears there, how often Durable Object storage writes add to a call's cost, and the duration charged for a call.
