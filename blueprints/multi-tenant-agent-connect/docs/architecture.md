# Architecture

This page shows how a text message reaches one firm's records and one firm's Twilio Conversation Memory store, and where each tenant boundary sits. Messages arrive from Twilio Conversation Orchestrator, and each firm has its own Twilio Agent Connect instance. The [README](../README.md) has the overview, and the [write-up](../WRITEUP.md) explains each decision.

This project is independent and is not affiliated with or endorsed by Twilio.

## Components

| Component | File | What it does |
|---|---|---|
| Worker | `src/worker.ts` | Checks the method, the size, and the signature, reads the event, routes it, and runs the turn |
| Signature check | `src/signature.ts` | Checks `X-Twilio-Signature` with the shared signing key, against both the request URL and the public HTTPS host Twilio called |
| Tenant routing | `src/tenants.ts` | Builds the routing table from the Worker's environment and decides the firm from the called number |
| Firm's database session | `src/tenant-session.ts` | Signs in as the firm's agent account and reads that firm's next appointment for a number |
| Agent Connect per firm | `src/agent-connect.ts` | Builds one Agent Connect instance per firm from its own configuration, and binds memory recall to it |
| Assistant | `src/assistant.ts` | The model interface, the two tools, the step limit, and a rule-based stand-in |
| Database | `supabase/migrations/` | Four tables, row-level security on each, read policies only, and no API write grants |

## The message flow

```mermaid
sequenceDiagram
    participant Twilio as Conversation Orchestrator
    participant Worker
    participant Routing as Tenant routing
    participant Database as Supabase (as the firm's agent)
    participant TAC as The firm's Agent Connect instance
    participant Memory as The firm's memory store
    Twilio->>Worker: POST /webhook, signed
    Worker->>Worker: Check the signature, or 403
    Worker->>Routing: Called number and configuration id
    Routing-->>Worker: One firm, or 403
    Worker->>Database: Sign in as the firm's agent (once per isolate)
    Worker->>TAC: processWebhook(event)
    TAC->>Worker: onMessageReady(message)
    Worker->>Database: next_appointment, under row-level security
    Worker->>TAC: recall_memory(query)
    TAC->>Memory: Lookup and recall, in the firm's store only
    Worker->>TAC: sendResponse(reply)
    TAC->>Twilio: SEND_MESSAGE through the Conversation Orchestrator Actions API
    Worker-->>Twilio: 200
```

## Where the tenant boundaries sit

| Boundary | What enforces it | Proven by |
|---|---|---|
| Which firm a message belongs to | `routeToTenant`, from the called number in the signed event and the Worker's own configuration | `test/tenants.test.ts` and the refusal cases in `test/claim.test.ts` |
| Which rows the assistant can read | Postgres row-level security, with the agent signed in as the firm's own account | `test/database.test.ts` |
| Which rows can point at which | Composite foreign keys on `(id, firm_id)` | `test/database.test.ts` |
| Which memory store a turn can reach | One Agent Connect instance per firm, built from that firm's configuration | The memory and hostile-model cases in `test/claim.test.ts` |
| What the model can ask for | Tools bound before the model runs, with the model's arguments dropped | `test/tenants.test.ts` and the hostile-model cases in `test/claim.test.ts` |

## The fake-backed path

`make dev` and the claim test run `fakes/worker.ts`, which is the real Worker with three additions: a fake Twilio installed in place of `fetch` before any SDK module loads, the fictional environment from `fakes/values.ts`, and a few routes under `/fake/` that let `scripts/converse.ts` and the tests register a conversation and read what the Worker sent. Requests to the local Supabase stack pass through. Anything else is refused. The deployable Worker in `wrangler.toml` has none of this.
