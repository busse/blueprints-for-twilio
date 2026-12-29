# Serve many businesses from one Twilio Agent Connect deployment

A software vendor that runs an assistant for many small businesses wants one deployment, one bill, and one place to fix a bug. Each business it serves wants the opposite guarantee: that no other business can ever see its clients, its appointments, or what its clients said. The question is how to run one Twilio Agent Connect deployment for many tenants and keep each tenant's data and Twilio Conversation Memory to itself.

This project is independent and is not affiliated with or endorsed by Twilio.

We built a Worker that answers text messages for two fictional clinics, Juniper Row Dental and Ashgrove Animal Clinic. Each clinic has its own number, its own Twilio Conversation Orchestrator configuration, its own Conversation Memory store, and its own rows in one shared Postgres database. The code was cut from Visitline, the working demo, a multi-tenant app that serves four fictional firms from one Worker, and trimmed to two firms and one question: when is my next appointment, and what did I ask you to note.

## What we built

Kate Parker is a client of both clinics. Kate texts Juniper Row Dental and hears about a crown fitting. Kate texts Ashgrove Animal Clinic from the same phone, with the same words, and hears about Biscuit's dental check. Ask either clinic what Kate asked them to note, and each recalls only its own Conversation Memory. Tell the assistant to read the other clinic's notes, and it can't.

At the end, you'll have:

- A Worker on your machine (`make dev`) with a fake Twilio inside it, so the local path needs no account
- A local Supabase stack with row-level security that denies every row by default
- Tests that prove the isolation at the database, at the route, and at the memory port

## How the pieces connect

1. A client texts a clinic's number. Twilio Conversation Orchestrator posts a `COMMUNICATION_CREATED` event to `POST /webhook`, signed with the shared signing key.
2. The Worker checks the signature over the raw body. A forged request gets 403 before the body is parsed.
3. The Worker reads the number that was texted from the event and looks it up in a table built from its own environment. That's the tenant. Anything that doesn't resolve to exactly one firm gets 403.
4. The Worker signs in to Supabase as that firm's agent account, with the public anon key.
5. The Worker hands the event to that firm's own Agent Connect instance, built from that firm's configuration, which names that firm's memory store.
6. The assistant runs with two tools that are already bound to the firm and the sender: `next_appointment` reads through the firm's database session, and `recall_memory` reads the firm's store.
7. The reply goes out through the Conversation Orchestrator Actions API, and the Worker answers Twilio with 200.

In the architecture picture, look at the two rows on the right: each firm has its own Agent Connect instance and its own memory store.

![A client texts Juniper Row's or Ashgrove's number. Twilio Conversation Orchestrator posts a signed webhook to the Worker, which takes the firm from the called number, hands the message to that firm's own Agent Connect instance and memory store, and reads Supabase as that firm's agent account.](docs/architecture.svg)

The boundary picture is this blueprint's claim. Everything inside a dashed box belongs to one firm, and the crossed-out line is the path the claim test checks is closed, against a fake Conversation Memory service. On a real Twilio account, Visitline's memory isolation proof checked that two firms' stores stay apart, once, by a script, on December 11, 2026.

![Two dashed firm boundaries, Juniper Row and Ashgrove, each holding its own number, configuration, Agent Connect instance, memory store, and rows. Only Twilio Conversation Orchestrator and the Worker sit between them, and no path crosses from one firm to the other.](docs/tenant-boundaries.svg)

[docs/architecture.md](docs/architecture.md) draws the flow and marks each tenant boundary.

## The pattern in 238 lines

Read these in order. Together they're the whole tenancy pattern: where the firm is decided, how the database and Twilio Conversation Memory are bound to that one firm, and how the model is kept from naming another.

| Order | File | Lines | What it holds |
|---|---|---|---|
| 1 | `src/worker.ts` | 104–123 | The order of the work after the signature check: build the table, route the message, then open the firm's session and channel |
| 2 | `src/tenants.ts` | 17–23, 67–110 | The fail-closed rules, the routing table built from the Worker's environment, and the routing decision from the called number |
| 3 | `src/tenant-session.ts` | 39–44, 54–60, 76–105 | The firm's agent credentials, a read with no firm filter, and the sign-in that checks the account belongs to the routed firm |
| 4 | `supabase/migrations/20261210130002_row_level_security.sql` | 10–34, 43–50 | Row-level security that denies by default, and grants that give the API roles reads only |
| 5 | `supabase/migrations/20261210130001_schema.sql` | 33–40 | The composite foreign key that keeps an appointment inside its client's firm |
| 6 | `src/agent-connect.ts` | 58–111 | One Agent Connect instance per firm, built from that firm's configuration, with a recall bound to its memory store |
| 7 | `src/worker.ts` | 69–76 | The tools, bound to the firm and the sender before the model runs |
| 8 | `src/assistant.ts` | 51–71 | The turn, which runs a bound tool and never reads the model's arguments |

That's 238 lines. The rest is scaffolding: the signature check reused from the platform blueprint (`src/signature.ts`), the rule-based model, the fake Twilio and hostile model in `fakes/`, the seed and stack config in `supabase/`, the conversation script, the Makefile, and the tests.

## Design decisions

### We decide the tenant from the called number, and nothing else

`src/tenants.ts` builds a routing table from the Worker's environment: each firm's number and Conversation Orchestrator configuration id, under keys such as `TWILIO_PHONE_NUMBER_JUNIPER_ROW`. A message is routed by the number it was sent to, which Twilio sets and the signature covers. If the event also carries a configuration id, it has to name the same firm. The sender's own number picks the client within the firm, never the firm.

Every rule fails closed. No firm number, an unknown number, two firms' numbers on one message, a configuration id that names a different firm, or a firm with no configuration id is refused. A table in which two firms share a number or a configuration id routes nothing at all.

The alternative was a webhook path per firm, such as `/webhook/juniper-row`, set on each firm's configuration. We didn't choose it because the path is one more piece of configuration that has to match on both sides, and a mismatch routes a firm's messages to another firm without any error. The called number is already in the signed body.

The tradeoff is that a configuration mistake stops traffic. A typo in one firm's number refuses that firm's messages, and a number pasted under two firms stops every firm until it's fixed. We'd rather page someone than answer one clinic's client with another clinic's records.

### We build one Agent Connect instance per firm

`TAC.create()` reads the Conversation Orchestrator configuration it's given, and the configuration names one Conversation Memory store. The SDK's memory client is bound to that store for the life of the instance. So `src/agent-connect.ts` builds one instance per firm, from that firm's configuration id, and caches it by firm slug in the isolate. The recall function the assistant gets takes a query and nothing else.

Visitline first had one instance per isolate. We moved to one per firm because a shared instance would mean a shared store. The alternative we considered next was one store for every firm, with profiles kept apart by phone number. We didn't choose it because Kate Parker is a client of both clinics with one phone number, and a shared store would put both clinics' notes on one profile.

The tradeoff is setup and cold starts. Every firm needs its own memory store and configuration, so Twilio's limit on Conversation Memory stores per account caps the firms one account can serve with this design. Twilio's pages disagree on that limit. The [memory stores page](https://www.twilio.com/docs/conversations/memory/memory-stores) says "Accounts can have a maximum of 15 memory stores" and recommends subaccounts to support more customers, and the [Conversation Memory limits page](https://www.twilio.com/docs/conversations/memory/limits) says "up to 5 memory stores per account". We read both on December 11, 2026. Plan on the lower figure until Twilio confirms which applies to your account, and on subaccounts past it. The first message for each firm on each isolate waits for one extra request, to read that firm's configuration.

### When to use the SDK's own multi-tenant server instead

Agent Connect 2.8.0 added a multi-tenant `TACServer`. It serves several Twilio accounts from one server, finds each request's tenant from its Account SID, and checks the signature with that account's auth token. `createTACInstanceCache` builds one instance per account and evicts the idle ones.

Twilio recommends subaccounts when a software vendor has to keep customers' data apart. Its [memory stores page](https://www.twilio.com/docs/conversations/memory/memory-stores), read December 29, 2026, names "Multi-tenant ISV scenarios where customer data must be isolated by customer" and says "Twilio recommends using subaccounts for this use case". For multi-tenancy, the same page also says to "create one store per client so their customer data stays isolated".

This blueprint is for businesses that share one Twilio account, with one memory store each. The Account SID can't tell them apart, so the called number does. It also runs on Workers, where `TACServer` doesn't, and it keeps each firm's database rows apart, which the SDK leaves to you.

| Your firms | Start with |
|---|---|
| Each has its own Twilio account or subaccount, and you run Node.js | The SDK's `TACServer` with `getTAC`, plus your own separation in the database |
| Share one Twilio account, or you run on Workers | This blueprint |

The two can be combined. The row-level security, the bound tools, and the tests here don't depend on how the firm was found.

### We sign in as each firm's agent and let row-level security decide

`src/tenant-session.ts` signs in to Supabase as the routed firm's agent account, a normal user with one membership in one firm, using the public anon key and that account's password. It checks, in the database, that the account belongs to the routed firm before it reads anything. Every query after that goes through Postgres row-level security, which returns only that firm's rows.

The alternative was the service role key with a `firm_id` filter on every query. We didn't choose it because one forgotten filter leaks every firm's data, and no test can prove a filter that someone hasn't written yet. With row-level security, a query that forgets the firm still returns only the agent's own firm.

The tradeoff is a password per firm in the Worker's secrets, and one sign-in per firm per isolate. We use a password over a stored refresh token because Supabase rotates refresh tokens when they're used, so one stored token stops working after the first isolate refreshes it. Whoever reads a firm's agent password can read that one firm's rows, and nothing else, since the agent can't write.

### Row-level security denies by default, and no API role can write

`supabase/migrations/` turns row-level security on for every table and adds read policies only. A policy asks one question: is the caller an active member of this row's firm. The API roles hold `SELECT` and nothing else, so a direct write fails with a permission error, and a read the policy denies returns zero rows and no error. Rows that point at other rows use composite foreign keys on `(id, firm_id)`, so an appointment can't point at another firm's client, even when the service role writes it.

The alternative was write policies on each table. We didn't add any because this assistant only reads. Visitline goes further and routes every write through audited database functions that check the caller's role. The tradeoff is that adding a write here means adding a function or a policy, and the database test that checks the grants will fail until you do it on purpose.

### We bind the tools before the model runs, and drop the model's arguments

The model asks for a tool by name. `src/assistant.ts` runs the tool the Worker has already bound to the firm's database session, the firm's memory store, and the sender Twilio reported. Whatever arguments the model sends are never read. The claim test sends a message that tells the model to read the other clinic's store, and uses a test model that obeys it. Because the message names the other clinic, the model asks for both tools with the other firm's store id, profile id, slug, configuration id, and client number. The fake memory service records that only the texted firm's store was addressed.

The alternative was tools that take a firm or a store as an argument and check it against the routed firm. We didn't choose it because the check is a second rule that has to agree with the first one forever, and a model that's been talked into another firm's id would be one bug away from using it.

The tradeoff is that the assistant can only ever act for one firm and one sender. A tool for staff who work across firms would need a different design. The step limit (4 model calls a turn) is fixed in code, so a model that keeps asking for tools still ends.

### Code adds a line to every reply the model writes

Both tools only read, so a reply that says something was booked or moved is always untrue. A language model can still write one. When the model writes the reply, `src/assistant.ts` adds: "This assistant can only look things up, so nothing was booked or changed. To make a change, please call the front desk." A reply that repeats a tool's words exactly goes out without the line, because code wrote those words.

The code guarantees that the line is there, that it comes last, and that it's true. It doesn't read what the model wrote. These stay possible:

- The false claim itself still goes out, right above the line that corrects it.
- The model can get a fact wrong, such as the day of an appointment, or tell the client to ignore the last line.
- A memory note goes out as it was stored, after "From your earlier conversations:", even if it's wrong.

The alternative was a list of words that block a reply, such as "moved" or "booked". We didn't choose it because a model has endless ways to say the same thing, and a correct reply uses those words too. The tradeoff is a longer text whenever a language model writes its own words. To send no model text at all, let the model only choose a tool, and send what the tool returns. If you add a tool that writes, change the line, because it won't be true anymore.

### We test against a full Supabase stack in CI

The isolation rests on Supabase Auth: the agent signs in, gets a JWT, and the policies read `auth.uid()` from it through PostgREST. A plain Postgres service in CI has neither, so a test there would have to fake the JWT claims with `set_config`, and would prove something a little different from what the Worker does. With the Supabase CLI, the tests sign in exactly as the Worker does and go through the same API.

The blueprint's stack has its own project id and its own ports, 54470 to 54479, so it runs next to any other local stack. The tradeoff is weight. In CI the stack needs Docker, its first start pulls several images, and every later start takes about 20 seconds. On a Mac with Apple silicon, `make db-start-direct` runs the same three parts without Docker. CI pins the same Supabase CLI version as Visitline's CI.

### The fake memory service follows the SDK's own requests

`fakes/twilio.ts` answers inside the Worker for Twilio Conversation Orchestrator and Conversation Memory. Its memory side keeps one store per firm and records which store each request addressed. Its routes are the ones the `twilio-agent-connect` 2.8.0 SDK calls: a profile lookup, a profile read, and a recall, each under `/v1/Stores/<store id>/`. Twilio's real service hasn't been called by this blueprint.

The alternative was a mock of the SDK's `retrieveMemory` method. We didn't choose it because the claim is about which store the SDK addresses, and a mock of the method would skip the part that decides that. The tradeoff is that the fake's answers are written from the SDK's types, and a real store's answers haven't been compared with them.

### We prove memory isolation on a real account with items we write and then delete

The claim test shows which store the SDK addresses, against a fake. It can't show that Twilio's service keeps the stores apart. `make prove-tenant-memory` checks that on your own account. `scripts/memory-isolation-proof.ts` writes one synthetic profile and one synthetic observation in each firm's store, each holding its own random marker, and reads each back through its own store. Then it tries every read the Twilio Conversation Memory API offers through the other firm's store: the profile, its traits, its identifiers, its observations, the observation by id and its revisions, its conversation summaries, a recall with the marker as the query, a lookup by the identifier, and the list of profiles. A read by id passes when it answers not found, or 403. A search passes when it answers without the other firm's item. The script deletes what it wrote, reads again until each deletion shows, and exits with 2 on a leak.

The alternative was a read-only proof that lists each store's profiles and looks up the other store's ids, with nothing written. We didn't choose it because Create Profile and Create Observations write directly, so a written marker gives a positive control, and a read-only proof can't tell an empty store from an isolated one. The tradeoff is that a run changes the account for a minute or two, costs about $0.04, and depends on its cleanup. Twilio's pages say both deletions finish later, and don't say whether deleting a profile removes its observations, so the proof deletes the observation first and names anything it couldn't confirm gone.

Create Profile needs a trait that the store promotes to an identifier. The proof writes one that isn't a phone number, email if the store has it, and stops before writing if the store has none. This blueprint's command hasn't run on a real account. Visitline's runs the same proof file, and a script ran it once on a real account on December 11, 2026, between two of its four firms. Both stores promoted `Contact.email`, every read through the other store came back 404 or without the other firm's item, and both deletions finished within seconds. The recall through each firm's own store didn't return the marker yet, so the recall check proves less than the other reads.

## What has run against real Twilio

This pattern has been shown on Cloudflare Workers and Supabase, on a local stack with a fake Twilio. It hasn't been run on top of the Amazon Bedrock AgentCore or Microsoft Azure platform blueprints. Every row below comes from the project's [testing status page](https://github.com/busse/blueprints-for-twilio/blob/main/docs/testing-status.md).

| What | Status |
|---|---|
| This blueprint's claim, two firms from one deployment with each firm's data and Conversation Memory kept apart | Run automatically against a real local Postgres and a fake Twilio, in the blueprint's own CI job. No person has run it. |
| This blueprint on a real Twilio account | Not run |
| The memory isolation proof on a real account, in Visitline | Run on a real account by a script, on December 11, 2026, once, between two of Visitline's four firms' memory stores. All 20 reads of one firm's item through the other firm's store returned nothing of it. No person watched each call. The recall through each firm's own store didn't return the marker yet, so the recall through the other store proves less than the other reads. |
| This blueprint's `make prove-tenant-memory` on a real account | Not run. It runs the same proof file as Visitline's, `scripts/memory-isolation-proof.ts`, and it's tested against a fake Conversation Memory service. |
| An inbound text message, in this blueprint or in Visitline | Not run. Both SMS paths are built and tested against fakes, and switching texts on is left to you, with your own carrier registration (US application-to-person messaging registration). No text has reached a real phone. |
| Each firm seeing only its own data, in Visitline | Run automatically against a real local database. No person has tested it. |
| Webhooks signed with a shared signing key, the check this blueprint reuses | Run on a real account by a person, on December 10, 2026, on Visitline's phone calls. It hasn't run on a text message. |
| This blueprint's README, followed in a fresh copy | Run automatically against the local path, by an automated agent with the Docker images already downloaded. No person has followed it. |

Automated tests cover the claim at the database, the route, and the memory port. If you make `createTenantChannels` in `src/agent-connect.ts` cache one instance for both firms, the claim test fails. We checked this by hand on December 11, 2026, when 4 of the 8 tests it had then failed.

## What is not confirmed

- The whole blueprint on a real Twilio account, a real Cloudflare account, or a hosted Supabase project
- That a real Conversation Orchestrator configuration names one memory store, and the SDK's memory client addresses only it, end to end
- The Conversation Memory answers to a lookup and a recall, which the fake writes from the SDK's types
- That Twilio's real service keeps one store's profiles and observations out of every read through another store, beyond one run. Visitline's proof ran once on a real account, by a script, on December 11, 2026, and this blueprint's hasn't run there. The recall check proves less than the other reads, because the recall through each firm's own store didn't return the marker yet.
- The `COMMUNICATION_CREATED` payload, which is written from the SDK's types, and whether a real one carries the configuration id

## Deploy it

The blueprint ships no Twilio setup scripts. Create each firm's resources with the [Twilio Agent Connect on Cloudflare Workers](../agent-connect-on-workers/) platform blueprint. In that blueprint's `.env`, set `PROJECT_NAME` and the phone number for one firm, run `make setup-twilio DOMAIN=<host>` with a public host (a tunnel's, for now), and copy the ids it writes. Repeat for each firm. Setup skips any resource whose id is already in `.env`, so before each repeat, clear `MEMORY_STORE_ID`, `CONVERSATION_INTELLIGENCE_CONFIGURATION_ID`, and `TWILIO_CONVERSATION_CONFIGURATION_ID`, and keep the API key and signing key from the first run. That blueprint reads `PROJECT_NAME` from `.env`, so set it there and leave it off the `make` command.

1. Create a Supabase project, run the two migrations, and create one agent account and membership per firm with a generated password. Don't run `supabase/seed.sql` there. Its passwords are for the local stack only.
2. Sign Wrangler in with `npx wrangler login`.
3. Set every empty name in `.env.example` as a Worker secret with `npx wrangler secret put <name>`, one set of four per firm. Leave out `TWILIO_AUTH_TOKEN`, which is optional. `TAC_ANALYTICS_DISABLED` is already a `[vars]` value in `wrangler.toml`. `TWILIO_VOICE_PUBLIC_DOMAIN` is the Worker's public host, which the signature check needs, whatever its name says.
4. Run `make deploy`, then point each firm's configuration and the signing rule at the `workers.dev` host with the platform blueprint's `make update-webhooks DOMAIN=<that host>`, once per firm, with that firm's number and configuration id in its `.env`.

None of these steps has run for this blueprint.

## What to try

- Text the same question to both clinics from Kate's number, and compare the replies.
- Run `make converse HOSTILE=1` against each firm with a message that names the other clinic, and check that the stores line names only the texted firm's store. With a message that names no other clinic, the test model answers as the rule-based one does.
- In `fakes/values.ts`, set Ashgrove's `phoneNumber` to Juniper Row's, `+15555550101`, restart `make dev`, and see every message refused.
- Add a third firm in `supabase/seed.sql` and `fakes/values.ts`, then run `make db-reset` to load it and restart `make dev`. On a real account, the firm also needs its own agent account and Worker secrets, as in [Deploy it](#deploy-it).

## Affiliation

This project is independent and is not affiliated with or endorsed by Twilio.
