---
title: From blueprint to production
description: What stands between a Twilio Agent Connect blueprint and a service your customers use, and an order to do it in.
---

None of the six blueprints is ready for production as it is. This page gathers what's left, so you can plan the work before you start. It's for the person who has to plan it and say what could go wrong. It gives no total time, because nobody has taken a blueprint all the way yet.

It's a starting list. No blueprint has run on a real Twilio account as its own project yet, and nobody has heard a real call with the reminders blueprint's current wording. What we know from real calls comes from Visitline, the working demo, which ran on a developer's computer behind a tunnel. Nothing here has been deployed to Cloudflare.

This project is independent and is not affiliated with or endorsed by Twilio.

## Start these early, because they wait on someone else

| What | Why it takes time |
|---|---|
| Registration for texts | To text people in the US, you need a local number registered for application-to-person messaging (A2P 10DLC), a verified toll-free number, or a short code. Registration can take days, and [needs a paid account](https://www.twilio.com/docs/usage/tutorials/how-to-use-your-free-trial-account). If you register on behalf of your own customers, Twilio has [a separate route for software vendors](https://www.twilio.com/docs/messaging/compliance/a2p-10dlc). Calls work without it, so most pilots can start with calls. The multi-tenant blueprint can't, because it answers texts only. |
| The AI/ML Features Addendum | The account's owner accepts it in the Twilio Console. Until then, the first create call fails with HTTP 401. |
| Consent for outbound calls and texts | Laws differ by country and state, and some need written consent or a do-not-call check. Ask your own lawyer. The reminders blueprint enforces the consent you record. It can't tell you what consent you need. |

## Decide how your customers are kept apart

This matters if you're a software vendor or an agency, and one deployment will serve many businesses. Twilio recommends subaccounts when a software vendor has to keep its customers' data apart, on its [memory stores page](https://www.twilio.com/docs/conversations/memory/memory-stores) (read December 29, 2026). The same page says to create one store per client when you serve several companies. Start by asking whether each customer can have a subaccount. The multi-tenant blueprint is for businesses that share one account, and it gives each one its own store.

| Your situation | Start with |
|---|---|
| Each business has its own Twilio account or subaccount, and you run Node.js | Agent Connect's own `TACServer`, plus your own separation in the database |
| The businesses share one Twilio account, or you run on Cloudflare Workers | [Multi-tenant Twilio Agent Connect](/blueprints/multi-tenant-agent-connect/) |

Check the number of businesses early. The multi-tenant blueprint gives each one its own Conversation Memory store, and Twilio limits the stores in an account. Its [memory stores page](https://www.twilio.com/docs/conversations/memory/memory-stores) says up to 15, and its [limits page](https://www.twilio.com/docs/conversations/memory/limits) says up to 5 (both read December 11, 2026). Plan on 5 until Twilio tells you which applies. The first page recommends subaccounts for more.

## Plan for more than one server

Agent Connect keeps track of open conversations in one server's memory. Twilio's [Agent Connect documentation](https://www.twilio.com/docs/conversations/agent-connect/overview) (read December 29, 2026) says that with several servers behind a load balancer, a webhook can reach the wrong one. It recommends a shared store, or routing by conversation, before you go live.

On Cloudflare Workers, the [platform blueprint](/blueprints/agent-connect-on-cloudflare-workers/) gives each call a Durable Object of its own, so a call's voice webhooks and its live connection meet in one place. Texts aren't covered: you still need a shared record of the ones you've answered.

## What each blueprint leaves to you

These are the main ones. Each blueprint's security page has the full list, linked below the table.

| Blueprint | Before customers use it |
|---|---|
| All of them | Test a real model with hostile messages. Limit how often each route, person, or business can call. Decide how long you and Twilio keep conversations. Keep every credential in a secret store, and plan how to change it. |
| [Twilio Agent Connect on Cloudflare Workers](/blueprints/agent-connect-on-cloudflare-workers/) | Give texts a history. Deliver the messages callers leave. Find out what a deploy does to a live call. Keep a shared record of the events you've answered, so a retry doesn't get a second reply. |
| [Human approval](/blueprints/human-approval/) | Connect it to your agent, in place of the sample's rule-based assistant. Tell supervisors when a request is waiting. Protect the key that the Worker and the database share. Review the passkey check, or replace it with a maintained library. Renew sign-ins, which end after an hour. |
| [Multi-tenant Twilio Agent Connect](/blueprints/multi-tenant-agent-connect/) | Add calls, since it answers texts only. Give texts a history. Prove on your own account that one business can't read another's memory. Keep a shared record of the texts you've answered. Give each business's agent account a generated password. Review each new business before you add it, because one wrong number stops them all. |
| [Per-conversation receipts](/blueprints/per-conversation-receipts/) | Connect it to your agent. Say which business a receipt belongs to. Put the cost report behind a sign-in. Decide how long to keep receipts, because the table refuses to delete one. End quiet conversations, or they never get a receipt. |
| [Outbound reminders and rescheduling](/blueprints/outbound-reminders-and-rescheduling/) (upcoming release) | Record how each customer gave consent. Have a number that answers when customers call back. Find reminders that stay in `sending`, and decide what to do with them. Limit the calls each run places, and get an alert when several fail in a row. Listen to the first real calls. |
| [Supervision loop](/blueprints/supervision-loop/) (upcoming release) | Connect it to your agent. Give supervisors a stronger sign-in than a password, and tell them when a flag is waiting. Measure how often the checks are right on real conversations before you rely on a flag. |

The full lists of what a production deployment must add: [Workers](https://github.com/busse/blueprints-for-twilio/blob/main/blueprints/agent-connect-on-workers/SECURITY.md), [human approval](https://github.com/busse/blueprints-for-twilio/blob/main/blueprints/human-approval-over-a2h/SECURITY.md), [multi-tenant](https://github.com/busse/blueprints-for-twilio/blob/main/blueprints/multi-tenant-agent-connect/SECURITY.md), [receipts](https://github.com/busse/blueprints-for-twilio/blob/main/blueprints/per-conversation-receipts/SECURITY.md), [reminders](https://github.com/busse/blueprints-for-twilio/blob/main/blueprints/outbound-reminders/SECURITY.md), and [supervision](https://github.com/busse/blueprints-for-twilio/blob/main/blueprints/supervision-loop/SECURITY.md).

The blueprints don't plug into each other. Joining two is work in your own project, and [How they fit together](/how-they-fit-together/) shows one way it was done.

## Run a small pilot, and measure four things

### Cost against the bill

Compare your receipts with Twilio's usage records after the first day, and again two days later, because some charges appear late. Our receipts said $0.08 to $0.16 a call when the real cost averaged about $0.73, because our price list had no lines for Conversation Intelligence or transcription. [Costs](/costs/#december-10-by-hand) has the details. A Twilio [usage trigger](https://www.twilio.com/docs/usage/api/usage-trigger) can tell you about a surprise sooner. It calls a web address that you provide.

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
4. Deploy it to a test environment. No blueprint has been deployed, so expect to find things we haven't.
5. Call or text it yourself, on your own Twilio account. Read [what we learned](/what-we-learned/) first.
6. Try it with a few people who know it's a trial, and with a person ready to take over.
7. Compare the bill, the waits, and the handoffs, and fix what they show.
8. Have someone review security, privacy, and accessibility for your own case. Each blueprint has a `SECURITY.md` and a `COMPLIANCE.md` to start from. They aren't a review of your service.
9. Open it to one group of customers, with a quick way to turn it off.
