---
title: What we learned building on the platform
description: Findings from building on Twilio Agent Connect and the Twilio conversation products, each marked with how it was confirmed.
---

These are the findings we'd want to know before starting a project on Twilio Agent Connect and the products around it. This project is independent and is not affiliated with or endorsed by Twilio. The real-account findings come from Visitline, the working demo. Six real calls were placed to one firm's number on December 10, 2026. The first was refused at the Twilio Conversation Relay socket before any conversation, and the other five were conversations, one on the rule-based stand-in model and four on Claude Haiku 5.5. A person called the same number twice more on December 11, 2026, and three more times on December 24, 2026. Each one says how we know it: on a real Twilio account, with the date, in a local test with fakes, or from the SDK's own code. The last section lists what a real account hasn't confirmed yet.

## Before your first setup run

| Finding | How we know |
|---|---|
| The account has to accept the Predictive and Generative AI/ML Features Addendum in the Twilio Console first. Until it does, the first create call gets HTTP 401 with a terms of service message. The addendum covers Twilio Conversation Intelligence, Twilio Conversation Memory, Enterprise Knowledge, Twilio Conversation Orchestrator, and Twilio Conversation Relay. | Real account, December 10, 2026 |
| Conversation Intelligence checks its webhook URLs when you create the configuration. A host that isn't a public HTTPS address, or doesn't resolve, gets HTTP 400. Use a real tunnel or deployed host from the start. | Real account, December 10, 2026 |
| A Conversation Configuration display name over 32 characters gets HTTP 400. Plan resource names to fit. | Real account, December 10, 2026 |
| A standard API key created in the Console can't read its own key record. It gets HTTP 401. Twilio's [API keys overview](https://www.twilio.com/docs/iam/api-keys) documents this: a standard key can't access the Accounts or Keys resources (read December 11, 2026). | Real account, December 10, 2026, and Twilio's documentation |
| The API key works for creating the Conversation Intelligence configuration, the Conversation Memory store, and the Conversation Configuration, and for reading them back. | Real account, December 10, 2026 |
| A Conversation Configuration accepts a status callback in its create body, and empty capture rules for a firm with no phone number. | Real account, December 10, 2026 |

## Webhook signing

| Finding | How we know |
|---|---|
| A standard API key can create a webhook signing key, its setting, and a rule. The AI/ML addendum didn't block them. | Real account, December 10, 2026 |
| Twilio's docs say a setting applies only when a rule points a matching webhook URL at it. A rule create answered HTTP 202 with an operation to poll, and `retry-after: 60`. | Real account, December 10, 2026 |
| A rule create's operation stayed running for about 75 seconds before it completed. | Real account, December 10, 2026 |
| A standard API key can update the rule. Moving its prefix answered HTTP 202. Whether other updates and any delete accept the key isn't confirmed. | Real account, December 10, 2026 |
| With a rule for the app's host, the voice webhook, the Conversation Relay action callback, and Conversation Orchestrator's webhooks arrived signed with the signing key, using HMAC-SHA256, and passed the app's check. | Real call, December 10, 2026 |
| The Conversation Relay socket upgrade arrived signed with the account auth token. Signing rules don't apply to it, so an app without the auth token needs another way to trust the socket. | Real call, December 10, 2026 |

## Calls and conversation events

| Finding | How we know |
|---|---|
| Conversation Orchestrator sends a call's events to the status callback URL too, 38 of them in one 65 second call, the first conversation. An SMS handler on that URL sees them and has to ignore what isn't SMS. | Real call, December 10, 2026 |
| Conversation Intelligence posted 35 times during the same 65 second call. The Worker had no route for them on that day, so each post was redirected to sign-in. It has one now, `POST /intelligence-webhook`. | Real call, December 10, 2026 |
| Both counts are documented. Twilio's [Conversation lifecycle](https://www.twilio.com/docs/conversations/orchestrator/concepts/lifecycle) page says Twilio Conversation Relay writes "each TTS fragment" as "a separate communication," three to five for one spoken reply, so webhook handlers "receive more events than anticipated," and operators with the `COMMUNICATION` trigger "fire per-fragment (cost multiplier)." The page recommends the `CONVERSATION_END` trigger for per-turn analysis. | Twilio's documentation, read December 11, 2026 |
| For voice, the same page recommends closing the conversation when the call ends, with `"statusTimeouts": null` on the voice channel. Our earlier setup used its "callback window" option, `{"inactive": 5, "closed": 30}`, taken from a public reference project. The end-of-conversation summary then ran only 30 minutes after the last communication, so none reached the app during testing, and a call back within the window joined the same conversation. Setup now uses null, and `make update-webhooks` applies it to an existing account. It was applied to the real account on December 11, 2026, and a call's summary then arrived 2 seconds after the call's receipt. | Twilio's documentation, read December 11, 2026, and the earlier setup's code |
| Speech recognition sends each part of a paused sentence as its own complete prompt. "Next Saturday." and "Anytime after 4pm." arrived 3 seconds apart. | Real call on Claude Haiku 5.5, December 10, 2026 |
| A text-to-speech voice read "8 00am" as "eight zero AM", so times need rewriting for speech. | Real call, December 10, 2026 |

## Models in a live conversation

| Finding | How we know |
|---|---|
| A model that reads its own earlier replies, with nothing behind them, can decide they were wrong. After moving an inspection, the assistant told the caller it hadn't. We now give the model a record of the appointment and the completed actions every turn. | Real call on Claude Haiku 5.5, December 10, 2026 |
| On the longest of the 3 conversations on Claude Haiku 5.5 before the fixes, 6 turns took 16.9 seconds of model time, and the longest wait from the caller finishing to the first spoken word was 5.2 seconds. The changes made since then haven't been measured on a real call. | Real calls on Claude Haiku 5.5, December 10, 2026 |
| A harmless question about how many customers were ahead in the queue was flagged as an attack, and the call ended. Mentioning other customers or a queue is no longer a signal. | Real call on Claude Haiku 5.5, December 10, 2026 |

## Running the SDK on Workers

These come from running the Twilio Agent Connect SDK on Cloudflare Workers.

| Finding | How we know |
|---|---|
| The Agent Connect SDK sends usage events to Segment unless `TAC_ANALYTICS_DISABLED` is `true`. In a Durable Object that stays awake for a call, its client flushes on a 10 second timer. | Local spike and tests in the Workers runtime |
| `SMSChannel.processWebhook()` returns before the `onMessageReady` callback finishes, so the host has to wait on the turn itself. | Local tests in the Workers runtime |
| The SDK's duplicate check lives in one isolate's memory, so a retried webhook on another isolate runs again unless the app claims events in shared storage. | The SDK's code, version 2.8.0 |
| The SDK refuses a configuration with an empty auth token, even on paths that never use it. | The SDK's code, version 2.8.0 |
| The SDK needs its `pino` and `ws` imports aliased in Wrangler to run in Workers. Without the `ws` alias, the first spoken reply fails. | Local spikes |

## What's still open

A real Twilio account hasn't confirmed these yet:

- The real inbound SMS payload, and that an inbound SMS arrives signed with the signing key
- That the Actions API accepts the reply message the SDK builds
- How Twilio retries a webhook that gets 403 or a slow 200
- The Conversation Intelligence payload's full shape, and which secret signs it. One end-of-conversation summary reached the app on December 11, 2026.
- A supervision flag raised from a real operator result. The three custom supervision operators' first results arrived on December 11, 2026, after a reminder call that moved no visit, so they correctly raised none.
- Whether update calls other than the signing rule's, the phone number webhook update among them, accept an API key, and whether any delete call does
- That a firm's Conversation Configuration reaches only that firm's Conversation Memory store, end to end
- How a Durable Object holding a call behaves on a real Cloudflare account, including during a deploy

The pages for each blueprint list the open items that apply to it.
