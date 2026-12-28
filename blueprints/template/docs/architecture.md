# Architecture

This page describes the parts of the blueprint, how one call moves through them, and which Twilio resources setup creates.

## Components

<!-- Fill in: add the blueprint's own components, such as its platform, its model, and its data store. Remove any Twilio product the blueprint doesn't use. -->

| Component | What it does | Provider |
|---|---|---|
| Twilio Agent Connect SDK | Connects the blueprint's server to the Twilio conversation products | Twilio |
| Twilio Conversation Orchestrator | Groups messages into conversations and links memory and intelligence to them | Twilio |
| Twilio Conversation Memory | Keeps a profile and observations for each caller across conversations | Twilio |
| Twilio Conversation Intelligence | Analyzes conversations and posts the results to a webhook | Twilio |
| Twilio Conversation Relay | Carries a voice call to the server over a WebSocket, with speech recognition and text to speech | Twilio |
| Blueprint server | Answers the caller. As shipped, the template has no server. | This repo |

## Call flow

<!-- Fill in: redraw the sequence for this blueprint's scenario. -->

```mermaid
sequenceDiagram
    participant caller as Caller
    participant relay as Conversation Relay
    participant orchestrator as Conversation Orchestrator
    participant memory as Conversation Memory
    participant server as Blueprint server

    caller->>relay: Calls the Twilio phone number
    relay->>server: POST /twiml
    server-->>relay: TwiML that connects Conversation Relay
    relay->>server: Opens a WebSocket
    orchestrator->>server: Status callback to /webhook
    server->>memory: Reads the caller's profile
    relay->>server: Caller's words as text
    server-->>relay: Agent's reply as text
    relay-->>caller: Reply as speech
```

## Resources that setup creates

`make setup-twilio` creates these in order and writes each id to `.env` as soon as it exists. `make destroy-twilio` deletes them in the reverse order, because the orchestrator configuration refers to the others.

| Resource | Variable in `.env` | API host |
|---|---|---|
| API key for the Agent Connect SDK | `TWILIO_API_KEY`, `TWILIO_API_SECRET` | `api.twilio.com` |
| Webhook signing key (a SharedKey) | `TWILIO_WEBHOOK_SIGNING_KEY_ID`, `TWILIO_WEBHOOK_SIGNING_SECRET` | `webhooks.twilio.com` |
| Webhook signing setting, which signs with the key using HMAC-SHA256 | `TWILIO_WEBHOOK_SIGNING_SETTING_ID` | `webhooks.twilio.com` |
| Webhook signing rule, which applies the setting to `https://<host>/` | `TWILIO_WEBHOOK_SIGNING_RULE_ID` | `webhooks.twilio.com` |
| Conversation Memory store | `MEMORY_STORE_ID` | `memory.twilio.com` |
| Conversation Intelligence configuration | `CONVERSATION_INTELLIGENCE_CONFIGURATION_ID` | `intelligence.twilio.com` |
| Conversation Orchestrator configuration, which closes a call's conversation when the call ends | `TWILIO_CONVERSATION_CONFIGURATION_ID` | `conversations.twilio.com` |

Setup sets the voice channel's `statusTimeouts` to null, and `--update-webhooks` sets it on a configuration that exists. Twilio's [Conversation lifecycle](https://www.twilio.com/docs/conversations/orchestrator/concepts/lifecycle) page (read December 11, 2026) recommends it for voice: "Close immediately when the call ends (recommended)." Its other option, a callback window such as `{"inactive": 5, "closed": 30}`, keeps the conversation open so a call back joins it, and an end-of-conversation rule then runs only when the window closes. The same page says Twilio Conversation Relay writes each text-to-speech fragment as its own communication, so an operator with the `COMMUNICATION` trigger runs several times per spoken reply. Prefer the `CONVERSATION_END` trigger unless you need each fragment.

The memory store and the orchestrator configuration are created asynchronously. Setup polls the status URL that Twilio returns until the operation completes. Twilio answers a signing rule create, update, or delete with an Operation too.

`make setup-twilio SKIP_SIGNING_KEY=1` leaves out the three signing rows, for an account without the feature.

## Webhook signatures

Two credentials go in opposite directions. The API key proves who the blueprint is when it calls Twilio. The webhook signing key proves to the blueprint that a webhook came from Twilio.

Twilio's webhook configuration page says "Twilio applies a Setting only when a Rule points a matching webhook URL at it," so setup creates a rule that matches every URL starting with `https://<host>/`. Twilio then signs those webhooks with the signing key and adds `X-Twilio-Webhooks-Signature-Settings: key=<sharedKeyId>,algorithm=<algorithm>`. Without that header, the auth token signed the request.

<!-- Fill in: check the signature on every webhook the server answers, as below, and say here where the check lives. -->

The server checks each webhook this way:

1. With the settings header, it accepts only the key id in `TWILIO_WEBHOOK_SIGNING_KEY_ID` and `HMAC_SHA1` or `HMAC_SHA256`, and checks `X-Twilio-Signature` with `TWILIO_WEBHOOK_SIGNING_SECRET`. It never falls back to the auth token.
2. Without it, it checks the signature with the auth token, or refuses when the server has none.

The rule matches by host, so `scripts/setup-twilio.ts --update-webhooks <domain>` moves it with the tunnel. On a real call on December 10, 2026, Twilio signed the voice webhook and the Conversation Orchestrator webhooks with the signing key, and signed the Conversation Relay WebSocket upgrade with the auth token: signing rules don't apply to the upgrade. A server with no auth token can't check that upgrade's signature, so bind the socket to its call another way, such as a single-use token in the socket URL that only the signed incoming-call webhook's answer carries. Visitline, the working demo in [Blueprints for Twilio](https://github.com/busse/blueprints-for-twilio), has a working version of both checks in `src/channels/webhook-signature.ts` and `src/channels/voice/webhook.ts`.

## Webhooks

`make run-local` runs `scripts/setup-twilio.ts --update-webhooks <domain>` with the tunnel's host name. It points these at the server:

| Webhook | Path | Set on |
|---|---|---|
| Voice | `/twiml` | The phone number |
| Conversation status | `/webhook` | The Conversation Orchestrator configuration |
| Analysis results | `/ci-webhook` | Each webhook action in the Conversation Intelligence configuration |

<!-- Fill in: change the paths in WEBHOOK_PATHS in scripts/lib/twilio-api.ts if the server uses others, and update this table to match. -->
