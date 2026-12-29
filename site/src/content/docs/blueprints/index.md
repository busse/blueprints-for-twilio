---
title: Blueprints
description: The six Twilio Agent Connect blueprints, what each one's test proves, and where each one stands today.
---

A blueprint is a small reference project for Twilio Agent Connect with one directory, one scenario, and one write-up. Each of the six is cut from working code in the Visitline demo and trimmed to one scenario. All six are built, each in its own directory under the repository's `blueprints/`. None has run on a real Twilio account as its own project yet.

Four are in the first release. We plan to give each of those a repository of its own, and those repositories don't exist yet, so start from the directory. Outbound reminders and the supervision loop are upcoming releases. Both patterns are already in Visitline.

This project is independent and is not affiliated with or endorsed by Twilio.

## What every blueprint has to meet

A reviewer checks each blueprint against a written checklist before it's marked done. These are some of the checks:

- The README's scenario and the write-up describe the same single scenario.
- A developer who forks the repo can reach a working conversation in under 60 minutes, using only the steps in the workshop guide. No person outside the project has tried it yet. For five of the six, an automated agent followed the README in a fresh copy, on the local path, and no person has.
- The write-up names the files and lines that are the pattern itself, in reading order, with their count. The rest of the code is scaffolding, such as the local stack, fakes, setup scripts, and tests.
- A platform blueprint names its platform, and a pattern blueprint names the platform it was shown on and the platform blueprints it hasn't been run on.
- `test/claim.test.ts` checks the README's claim, fails when the behavior breaks, and is green in CI.
- Every company, person, number, and record is fictional, and phone numbers come from the 555-0100 to 555-0199 range.
- The README and the write-up carry the non-affiliation notice.

New blueprints start from a template in the repository, `blueprints/template/`. It ships with a placeholder scenario, a placeholder claim with a test that proves it, setup and teardown scripts for the Twilio resources, and pages for security, compliance, and contributing. It has no server yet.

## The six blueprints

### The platform

It answers where your agent runs. Twilio's [Agent Connect documentation](https://www.twilio.com/docs/conversations/agent-connect/overview) (read December 29, 2026) has packages for AWS Bedrock, Microsoft Foundry, and Google Cloud, and an adapter for OpenAI. This blueprint adds one more place to run it, for teams who build on Cloudflare.

The same page says that Agent Connect keeps track of open conversations in one server's memory. With several servers, a message can reach a different one from the one that holds the conversation, so Twilio recommends a shared store or routing by conversation. On Workers, this blueprint gives each call its own Durable Object, where the call's voice webhooks and its live connection meet. Texts are answered one at a time, without a history yet. Nothing has been deployed to Cloudflare.

| Blueprint | Release | What its test proves | State today |
|---|---|---|---|
| [Twilio Agent Connect on Cloudflare Workers](/blueprints/agent-connect-on-cloudflare-workers/) | First | A text message and a phone call are both answered by Agent Connect running on Cloudflare Workers, with the call's Twilio Conversation Relay socket held in a Durable Object. | Built and tested against fakes in its own tests. Cut from Visitline, which ran five conversations on six real calls on a real Twilio account on December 10, 2026. Not yet run on a real account as its own project. |

### The patterns

Each one handles something that comes up once an agent is running, wherever it runs.

| Blueprint | Release | What its test proves | State today |
|---|---|---|---|
| [Human approval](/blueprints/human-approval/) | First | The database refuses a decision without a verified passkey assertion, each challenge decides once, the filer can't decide, and a proposal past its deadline takes its default. | Built and tested against a local Postgres in its own tests, and run in a headless Chrome. A person has approved one proposal with a real passkey. Not yet used with a real account. |
| [Multi-tenant Twilio Agent Connect](/blueprints/multi-tenant-agent-connect/) | First | One deployment serves two firms, and no firm can read another firm's data or Twilio Conversation Memory. | Built and tested against fakes and a local Postgres in its own tests. Not yet run on a real account. |
| [Per-conversation receipts](/blueprints/per-conversation-receipts/) | First | Recorded conversations' receipts add up to a known total to the micro-dollar, a missing figure marks a receipt partial, and a new price list version changes the estimate without rewriting a receipt. | Built and tested against fakes in its own tests. Not yet compared with a real account's bill. |
| [Outbound reminders and rescheduling](/blueprints/outbound-reminders-and-rescheduling/) | Upcoming | No reminder is released without consent, after an opt-out, in quiet hours, or outside fixed contact hours, each goes out once, and the call checks identity in code before it names the visit. | Built and tested against fakes and a local Postgres in its own tests. No call has been placed through it on a real account. |
| [Supervision loop](/blueprints/supervision-loop/) | Upcoming | The same conversation books a different, correct time after a supervisor's ruling publishes guidance, enforced by the tools and the database, and attacks in a message, an operator result, or a staff note change nothing. | Built and tested against fakes and a local Postgres in its own tests. In Visitline, the operators' first real results arrived on December 11, 2026, and correctly raised no flag. |

Each pattern blueprint solves a problem that comes up on any platform, and each was shown on Cloudflare Workers only. None has been run on top of the Amazon Bedrock AgentCore or Microsoft Azure platform blueprints. In the working demo, all five patterns run on the Worker channels that the Cloudflare Workers platform blueprint was cut from.

Each blueprint's page has a table of what has run against real Twilio. Most of its rows say automated tests against fakes or a local database, because no blueprint has run on a real Twilio account as its own project yet.

## A planned seventh blueprint

A bounded learning loop is planned as a seventh, pattern blueprint. It would help a firm see where the assistant didn't understand people, and propose a fix that a person approves, without letting the assistant learn anything on its own. It has no directory under `blueprints/` yet. Its first slice is built into Visitline: the Misses tab in the firm console, which counts where the assistant didn't understand a caller or a texter and links to each conversation. The [repository's misses page](https://github.com/busse/blueprints-for-twilio/blob/main/docs/misses.md) describes it, and the later steps, which aren't built.
