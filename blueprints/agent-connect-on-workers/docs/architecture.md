# Architecture

This page describes the parts of the blueprint, how a text message and a phone call move through them, and which Twilio resources setup creates.

This project is independent and is not affiliated with or endorsed by Twilio.

## Components

| Component | What it does | Provider |
|---|---|---|
| Twilio Agent Connect SDK (`twilio-agent-connect` 2.8.0) | Reads Conversation Orchestrator webhooks, builds Conversation Relay TwiML, drives the call's socket, and sends replies | Twilio |
| Twilio Conversation Orchestrator | Groups a number's calls and messages into conversations, posts their events to the Worker, and delivers SMS replies through its Actions API | Twilio |
| Twilio Conversation Memory | A store the Conversation Orchestrator configuration links. The blueprint recalls nothing from it. | Twilio |
| Twilio Conversation Intelligence | Writes a summary when a conversation ends and posts it to the Worker | Twilio |
| Twilio Conversation Relay | Carries a call to the Worker over a WebSocket, with speech recognition and text to speech | Twilio |
| Worker (`src/worker.ts`) | Checks every request's signature and routes it. Answers text messages itself. | Cloudflare Workers |
| Call object (`src/call-session.ts`) | One Durable Object per call, named by its `CallSid`. Holds the socket and the SDK's call state. | Cloudflare Durable Objects |
| Assistant (`src/assistant.ts`) | The fact sheet, and the model: a rule-based stand-in, or the Anthropic Messages API | This repo, Anthropic |

## SMS flow

```mermaid
sequenceDiagram
    participant customer as Customer
    participant orchestrator as Conversation Orchestrator
    participant worker as Worker (POST /webhook)
    participant sdk as Agent Connect SMS channel
    participant model as Assistant

    customer->>orchestrator: Text message to the shop's number
    orchestrator->>worker: COMMUNICATION_CREATED, JSON, signed with the shared key
    worker->>worker: Check the signature and bodySHA256, skip an event already answered
    worker->>sdk: processWebhook(body)
    sdk->>orchestrator: Read the conversation's participants
    sdk->>worker: onMessageReady(message, session)
    worker->>model: answerCaller(turns)
    model-->>worker: Reply text
    worker->>sdk: sendResponse(session, reply)
    sdk->>orchestrator: SEND_MESSAGE action
    orchestrator->>customer: The reply by SMS
    worker-->>orchestrator: 200 answered
```

The Worker holds the webhook open until the reply has gone out (`src/sms.ts`). It remembers answered event ids in the isolate's memory only.

## Call flow

```mermaid
sequenceDiagram
    participant caller as Caller
    participant relay as Conversation Relay
    participant worker as Worker
    participant call as Call object (one per CallSid)
    participant orchestrator as Conversation Orchestrator

    caller->>relay: Calls the shop's number
    relay->>worker: POST /twiml, form, signed with the shared key
    worker->>worker: Check the signature, the account, and the number
    worker->>call: Incoming call, with the public host
    call->>orchestrator: Read the configuration, create the conversation
    call-->>relay: TwiML with the greeting and wss://host/ws?callSid=…&callToken=…
    relay->>worker: GET /ws upgrade, signed with the auth token
    worker->>call: Upgrade with the query
    call->>call: Check the single-use token, accept() the socket
    relay->>call: setup, then prompt (the caller's words as text)
    call-->>relay: Reply as text tokens, spoken by Conversation Relay
    relay->>call: interrupt (the caller talks over the reply)
    call-->>relay: Empty final token, the rest is dropped
    call-->>relay: Goodbye, then the end message
    relay->>worker: POST /conversation-relay-callback, signed
    worker->>call: Action callback
    call-->>relay: TwiML that hangs up
```

The call object ends any call after 10 minutes, and closes the socket 10 seconds after its end message if Twilio hasn't.

## Resources that setup creates

`make setup-twilio` creates these in order and writes each id to `.env` as soon as it exists. The first request uses the auth token to create the API key. Every later one uses the API key. `make destroy-twilio` deletes them in the reverse order, with the API key, and deletes the API key last, with the auth token.

| Resource | Variable in `.env` | API host |
|---|---|---|
| API key | `TWILIO_API_KEY`, `TWILIO_API_SECRET` | `api.twilio.com` |
| Webhook signing key (a SharedKey) | `TWILIO_WEBHOOK_SIGNING_KEY_ID`, `TWILIO_WEBHOOK_SIGNING_SECRET` | `webhooks.twilio.com` |
| Webhook signing setting, which signs with the key using HMAC-SHA256 | `TWILIO_WEBHOOK_SIGNING_SETTING_ID` | `webhooks.twilio.com` |
| Webhook signing rule, which applies the setting to `https://<host>/` | `TWILIO_WEBHOOK_SIGNING_RULE_ID` | `webhooks.twilio.com` |
| Conversation Memory store | `MEMORY_STORE_ID` | `memory.twilio.com` |
| Conversation Intelligence configuration, with one end-of-conversation summary rule | `CONVERSATION_INTELLIGENCE_CONFIGURATION_ID` | `intelligence.twilio.com` |
| Conversation Orchestrator configuration, which captures calls to the number and text messages both ways, and closes a call's conversation when the call ends (voice `statusTimeouts` null, which Twilio recommends) | `TWILIO_CONVERSATION_CONFIGURATION_ID` | `conversations.twilio.com` |

The memory store and the orchestrator configuration are created asynchronously. Setup polls the status URL that Twilio returns until the operation completes. Twilio answers a signing rule create, update, or delete with an Operation too, and the scripts wait up to 4 minutes for it.

Setup names each resource `<PROJECT_NAME>-<suffix>`, and the longest suffix is 13 characters, so `PROJECT_NAME` can be up to 19 characters and every name fits Twilio's 32-character limit.

`make setup-twilio SKIP_SIGNING_KEY=1` leaves out the three signing rows, for an account without the feature. The Worker then needs `TWILIO_AUTH_TOKEN` to check webhooks.

## Webhook signatures

Two credentials go in opposite directions. The API key proves who the blueprint is when it calls Twilio. The webhook signing key proves to the Worker that a webhook came from Twilio.

Twilio applies a signing Setting only when a Rule points a matching URL at it, so setup creates a Rule for every URL that starts with `https://<host>/`. Twilio then signs those webhooks with the signing key and adds `X-Twilio-Webhooks-Signature-Settings: key=<sharedKeyId>,algorithm=<algorithm>`. Without that header, the auth token signed the request.

`src/signature.ts` checks every request the Worker answers:

1. With the settings header, it accepts only the key id in `TWILIO_WEBHOOK_SIGNING_KEY_ID` and `HMAC_SHA1` or `HMAC_SHA256`, and checks `X-Twilio-Signature` with `TWILIO_WEBHOOK_SIGNING_SECRET`. It never falls back to the auth token.
2. Without it, it checks the signature with `TWILIO_AUTH_TOKEN`, or refuses when the Worker has none.
3. It tries the configured public HTTPS address, the URL as received, and the received URL over HTTPS, since a tunnel hands the Worker `http://` for a request signed as `https://`.

On a real call on December 10, 2026, Visitline, the working demo this blueprint was cut from, saw the voice webhook, the action callback, and the Conversation Orchestrator events signed with the signing key, and the Conversation Relay socket upgrade signed with the auth token. So the Worker binds each socket to its call with a single-use token from the TwiML (`src/call-token.ts`), and checks the upgrade's signature as well only when it has the auth token.

## Webhooks

`make update-webhooks`, and `make tunnel` once setup has run, point these at the host. Each waits for the signing rule to move, up to 4 minutes.

| Webhook | Path | Set on |
|---|---|---|
| Voice | `/twiml` | The phone number |
| Conversation status | `/webhook` | The Conversation Orchestrator configuration |
| Summary | `/intelligence-webhook` | The webhook action in the Conversation Intelligence configuration |

The SDK builds the Conversation Relay socket URL (`/ws`) and the action callback (`/conversation-relay-callback`) into each call's TwiML, so neither is set on a resource. The phone number needs no SMS URL: text messages reach the Worker through the Conversation Orchestrator capture rules and status callback.
