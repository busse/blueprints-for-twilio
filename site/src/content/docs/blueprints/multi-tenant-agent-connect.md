---
title: Multi-tenant Twilio Agent Connect
description: Serve several businesses from one Twilio Agent Connect deployment, with each one's records and Conversation Memory kept apart. Code and tests.
---

<div class="blueprint-summary"><span class="pill pill-pattern">Pattern</span> <span class="state state-working">Built, tested against fakes</span><p>The blueprint is in the repository at <a href="https://github.com/busse/blueprints-for-twilio/tree/main/blueprints/multi-tenant-agent-connect"><code>blueprints/multi-tenant-agent-connect/</code></a>. Its tests run against a real local Postgres and a fake Twilio. It hasn't run on a real Twilio account.</p></div>

This pattern blueprint shows how one deployment of Twilio Agent Connect serves several businesses, so that no business can read another's records or Twilio Conversation Memory. Two fictional clinics share one Cloudflare Worker and one Supabase database. It was cut from Visitline, the working demo, which serves four fictional firms from one Worker, and trimmed to two firms and one question.

This project is independent and is not affiliated with or endorsed by Twilio.

## Know before you use it

- Agent Connect 2.8.0 has its own multi-tenant server, `TACServer`. Start with it if each business has its own Twilio account or subaccount and you run Node.js. Twilio [recommends subaccounts](https://www.twilio.com/docs/conversations/memory/memory-stores) when a software vendor has to keep its customers' data apart. Use this blueprint if your businesses share one Twilio account, or if you run on Workers. [The write-up](https://github.com/busse/blueprints-for-twilio/blob/main/blueprints/multi-tenant-agent-connect/WRITEUP.md) compares them.
- It answers texts only. It has no route for calls, so a call to either number fails. For calls, see [Twilio Agent Connect on Cloudflare Workers](/blueprints/agent-connect-on-cloudflare-workers/).
- Each text is answered on its own, with no earlier texts passed to the model.
- Code doesn't check what a language model writes. It adds a line that says nothing was booked or changed, because both tools only read. If you add a tool that writes, change that line. [The write-up](https://github.com/busse/blueprints-for-twilio/blob/main/blueprints/multi-tenant-agent-connect/WRITEUP.md#code-adds-a-line-to-every-reply-the-model-writes) says what it can't catch.

## Scenario

Juniper Row Dental and Ashgrove Animal Clinic use the same assistant, run by one software vendor from one Worker. A client texts their own clinic's number to ask when their next appointment is, or what they asked the clinic to note last time. One client, Kate Parker, is on the books at both clinics, with a different appointment and different notes at each. Each clinic answers Kate from its own records and its own memory store only.

## Claim

One deployment serves two firms, and no firm can read another firm's data or Twilio Conversation Memory.

## What it runs on

This is a pattern blueprint. It extends [Twilio Agent Connect on Cloudflare Workers](/blueprints/agent-connect-on-cloudflare-workers/), whose SMS wiring and signature check it reuses, and adds Supabase for the database and sign-in. Its tenancy code has no Workers dependency, though it has run only on Workers so far.

In the architecture picture, look at the two rows on the right: each firm has its own Agent Connect instance and its own memory store.

![A client texts Juniper Row's or Ashgrove's number. Twilio Conversation Orchestrator posts a signed webhook to the Worker, which takes the firm from the called number, hands the message to that firm's own Agent Connect instance and memory store, and reads Supabase as that firm's agent account.](./multi-tenant-agent-connect.svg)

The boundary picture is this blueprint's claim. Everything inside a dashed box belongs to one firm, and the crossed-out line is the path the claim test checks is closed, against a fake Conversation Memory service. On a real Twilio account, Visitline's memory isolation proof checked that two firms' stores stay apart, once, by a script, on December 11, 2026.

![Two dashed firm boundaries, Juniper Row and Ashgrove, each holding its own number, configuration, Agent Connect instance, memory store, and rows. Only Twilio Conversation Orchestrator and the Worker sit between them, and no path crosses from one firm to the other.](./multi-tenant-agent-connect-tenant-boundaries.svg)

| Part | What it does |
|---|---|
| Tenant routing | Decides the firm from the called number, from the Worker's own configuration, and fails closed |
| Agent Connect per firm | One instance per firm, built from that firm's Twilio Conversation Orchestrator configuration, which names its memory store |
| The firm's database session | Signs in as the firm's agent account, so row-level security decides every read |
| Bound tools | The model asks for a tool by name. The Worker has already bound it to the firm and the sender. |

## Set it up

You need Node.js 24 or later, Make (on macOS, it comes with the Xcode Command Line Tools, `xcode-select --install`), and either Docker with the Supabase CLI or a Mac with Apple silicon, where the database also runs without them. You don't need a Twilio account, since a fake Twilio runs inside the Worker on the local path. The blueprint's workshop guide times the path at about 30 minutes, from one run by an automated agent.

1. Run `git clone https://github.com/busse/blueprints-for-twilio.git`, then `cd blueprints-for-twilio/blueprints/multi-tenant-agent-connect`.
2. Run `make setup`.
3. Run `make db-start`, or `make db-start-direct` without Docker. It starts the blueprint's own Supabase stack on ports 54470 to 54479, so it runs next to any other local stack.
4. Run `make dev` and leave it running.
5. In a second terminal, run `make conversation`. Kate texts both clinics, then tells the assistant to read the other clinic's notes.
6. Run `make check`, then `make db-stop`.

## What its test proves

The claim is proven at three layers, against the blueprint's own local Supabase stack:

- At the database, each firm's agent reads every one of its own rows and none of the other's, a query for the other firm returns no rows and no error, anonymous and deactivated callers read nothing, no API role can write, and a row can't point at another firm's row.
- At the route, the bundled Worker runs in Miniflare with the real Agent Connect SDK. Each client gets their own firm's appointment, the client of both firms gets only the firm they texted, and messages that don't route to exactly one firm are refused.
- At the memory port, a fake memory service records which store each request addressed. A test model that obeys a message telling it to read the other firm asks for the other store, profile, and client by id, and only the texted firm's store is addressed.

The repository's CI copies the blueprint to an empty directory, starts its stack, and runs every test there.

## Design decisions

### We decide the tenant from the called number, and nothing else

The Worker looks up the number the message was sent to in a table built from its own environment. A configuration id on the event has to name the same firm. Every rule fails closed, and a table in which two firms share a number routes nothing. The alternative was a webhook path per firm. We didn't choose it because a path is one more setting that has to match on both sides, and a mismatch would route one firm's messages to another without an error. The tradeoff is that a configuration mistake stops traffic.

### We build one Agent Connect instance per firm

The SDK binds its memory client to the store that the Conversation Orchestrator configuration names, so each firm gets its own instance. The alternative was one store for every firm, with profiles kept apart by number. We didn't choose it because Kate Parker is a client of both clinics with one number. The tradeoff is setup per firm, one extra request for each firm's first message on each isolate, and Twilio's limit on memory stores per account, which caps the firms one account can serve. Twilio's pages disagree on that limit. The [memory stores page](https://www.twilio.com/docs/conversations/memory/memory-stores) says an account can have up to 15 and recommends subaccounts to support more customers, and the [Conversation Memory limits page](https://www.twilio.com/docs/conversations/memory/limits) says up to 5. Both were read on December 11, 2026. Plan on the lower figure until Twilio confirms which applies.

### We sign in as each firm's agent and let row-level security decide

The alternative was the service role key with a firm filter on every query. We didn't choose it because one forgotten filter leaks every firm's data. The tradeoff is a password per firm in the Worker's secrets, and one sign-in per firm per isolate.

### We bind the tools before the model runs

The model asks for a tool by name, and its arguments are never read. The alternative was tools that take a firm or a store and check it. We didn't choose it because that check is a second rule that has to agree with routing forever. The tradeoff is that the assistant can only ever act for one firm and one sender.

### We test against a full Supabase stack in CI

The isolation rests on Supabase Auth and PostgREST, which a plain Postgres service doesn't have. The tests sign in exactly as the Worker does. The tradeoff is a heavier CI job, which needs Docker.

## What has run against real Twilio

This pattern has been shown on Cloudflare Workers and Supabase, on a local stack with a fake Twilio. It hasn't been run on top of the Amazon Bedrock AgentCore or Microsoft Azure platform blueprints. Every row below comes from the project's [testing status page](https://github.com/busse/blueprints-for-twilio/blob/main/docs/testing-status.md).

| What | Status |
|---|---|
| This blueprint's claim, two firms from one deployment with each firm's data and Conversation Memory kept apart | Run automatically against a real local Postgres and a fake Twilio, in the blueprint's own CI job. No person has run it. |
| This blueprint on a real Twilio account | Not run |
| The memory isolation proof on a real account, in Visitline | Run on a real account by a script, on December 11, 2026, once, between two of Visitline's four firms' memory stores. All 20 reads of one firm's item through the other firm's store returned nothing of it. No person watched each call. The recall through each firm's own store didn't return the marker yet, so the recall through the other store proves less than the other reads. |
| This blueprint's `make prove-tenant-memory` on a real account | Not run. It runs the same proof file as Visitline's, `scripts/memory-isolation-proof.ts`, and it's tested against a fake Conversation Memory service. |
| An inbound text message, in this blueprint or in Visitline | Not run on a real account. Both SMS paths are built and tested automatically against fakes. Switching texts on is left to you, with your own carrier registration for US application-to-person messaging. No text has reached a real phone. |
| Each firm seeing only its own data, in Visitline | Run automatically against a real local database. No person has tested it. |
| Webhooks signed with a shared signing key, the check this blueprint reuses | Run on a real account by a person, on December 10, 2026, on Visitline's phone calls. It hasn't run on a text message. |
| This blueprint's README, followed in a fresh copy | Run automatically against the local path, by an automated agent with the Docker images already downloaded. No person has followed it. |

## What a real account hasn't confirmed

- The blueprint on a real Twilio account, a real Cloudflare account, or a hosted Supabase project
- That a real configuration's memory store is the only one the SDK addresses, end to end
- The Conversation Memory answers to a lookup and a recall, which the fake writes from the SDK's types
- That Twilio's real service keeps one store's items out of every read through another store, beyond one run. Visitline's proof ran once on a real account, by a script, on December 11, 2026, and this blueprint's hasn't run there. The recall check proves less than the other reads, because the recall through each firm's own store didn't return the marker yet.

## State

Built and tested against fakes and a local Postgres in its own tests. It hasn't run on a real account.
