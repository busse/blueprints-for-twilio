---
title: From blueprint to production
description: What stands between a Twilio Agent Connect blueprint and a service your customers use, and an order to do it in.
---

None of the six blueprints is ready for production as it is. This page gathers what's left, so you can plan the work before you start. It's for the person who has to say how long it takes and what could go wrong.

It's a starting list. No blueprint has run on a real Twilio account as its own project yet, and nobody has heard a real call with the reminders blueprint's current wording. What we know from real calls comes from Visitline, the working demo.

This project is independent and is not affiliated with or endorsed by Twilio.

## Start these first, because they wait on someone else

| What | Why it takes time |
|---|---|
| Registration for texts | US carriers deliver an application's texts only from a number registered for application-to-person (A2P 10DLC) messaging, or from a verified toll-free number. Registration can take days and needs a paid account. Calls work without it, so a pilot can start with calls. |
| The AI/ML Features Addendum | The account's owner accepts it in the Twilio Console. Until then, the first create call fails with HTTP 401. |
| Consent for outbound calls and texts | Laws differ by country and state, and some need written consent or a do-not-call check. Ask your own lawyer. The reminders blueprint enforces the consent you record. It can't tell you what consent you need. |

## Decide how your customers are kept apart

This matters if you're a software vendor or an agency, and one deployment will serve many businesses.

| Your situation | Start with |
|---|---|
| Each business has its own Twilio account or subaccount, and you run Node.js | Agent Connect's own `TACServer`, plus your own separation in the database |
| The businesses share one Twilio account, or you run on Cloudflare Workers | [Multi-tenant Twilio Agent Connect](/blueprints/multi-tenant-agent-connect/) |

Check the number of businesses early. The multi-tenant blueprint gives each one its own Conversation Memory store, and Twilio limits the stores in an account. Its [memory stores page](https://www.twilio.com/docs/conversations/memory/memory-stores) says up to 15, and its [limits page](https://www.twilio.com/docs/conversations/memory/limits) says up to 5 (both read December 11, 2026). Plan on 5 until Twilio tells you which applies. The first page recommends subaccounts for more.

## What each blueprint leaves to you

| Blueprint | Before customers use it |
|---|---|
| [Twilio Agent Connect on Cloudflare Workers](/blueprints/agent-connect-on-cloudflare-workers/) | Give texts a history. Deliver the messages callers leave. Find out what a deploy does to a live call. Keep a shared record of the events you've answered, so a retry doesn't get a second reply. |
| [Human approval](/blueprints/human-approval/) | Connect it to your agent. Protect the key that the Worker and the database share. |
| [Multi-tenant Twilio Agent Connect](/blueprints/multi-tenant-agent-connect/) | Add calls, since it answers texts only. Give texts a history. Prove on your own account that one business can't read another's memory. |
| [Per-conversation receipts](/blueprints/per-conversation-receipts/) | Connect it to your agent. Say which business a receipt belongs to. End quiet conversations, or they never get a receipt. |
| [Outbound reminders and rescheduling](/blueprints/outbound-reminders-and-rescheduling/) (upcoming release) | Have a number that answers when customers call back. Find reminders that stay in `sending`, and decide what to do with them. Listen to the first real calls. |
| [Supervision loop](/blueprints/supervision-loop/) (upcoming release) | Connect it to your agent. Build a page where a supervisor can read a flag and rule on it. |

The blueprints don't plug into each other. Joining two is work in your own project, and [How they fit together](/how-they-fit-together/) shows one way it was done.

## Run a small pilot, and measure four things

### Cost against the bill

Compare your receipts with Twilio's usage records on the first day. Our receipts said $0.08 to $0.16 a call when the real cost averaged about $0.73, because our price list had no line for real-time analysis. [Costs](/costs/) has the details. Set a Twilio [usage trigger](https://www.twilio.com/docs/usage/api/usage-trigger) so a surprise reaches you the same day.

### How long a caller waits

On one real call, the longest wait from the caller finishing to the first spoken word was 5.2 seconds. We've changed the code since, and haven't measured it on a real call again.

### How often a person steps in, and why

Every handoff is either a rule working or something the agent didn't understand. Read them all while there are few enough to read.

### What the agent got wrong without knowing it

On a real call, our assistant moved a visit and then told the caller it hadn't. Listen to calls, and don't rely on the agent's own account of them.

## An order to do it in

1. Pick the one problem that matters most, and run that blueprint on your own computer with its made-up data. [Your AI tool can do this with you](/build-with-ai/).
2. Start the registration, the addendum, and the consent questions.
3. Move the pattern into your own project, with its tests.
4. Call it yourself, on your own Twilio account. Read [what we learned](/what-we-learned/) first.
5. Try it with a few people who know it's a trial, and with a person ready to take over.
6. Compare the bill, the waits, and the handoffs, and fix what they show.
7. Open it to one group of customers, with a quick way to turn it off.

Before the last step, have someone review security, privacy, and accessibility for your own case. Each blueprint has a `SECURITY.md` and a `COMPLIANCE.md` that say what it does today. They aren't a review of your service.
