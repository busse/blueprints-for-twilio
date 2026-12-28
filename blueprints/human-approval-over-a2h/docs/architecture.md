# Architecture

This page shows how a request outside policy becomes a proposal, how a supervisor's passkey decides it, and where each check sits. The [README](../README.md) has the overview, and the [write-up](../WRITEUP.md) explains each decision. The messages follow the [A2H (agent-to-human) protocol](https://github.com/twilio-labs/Agent2Human) v1.0, an open specification published by Twilio Labs.

This project is independent and is not affiliated with or endorsed by Twilio.

## Components

| Component | File | What it does |
|---|---|---|
| Assistant | `src/assistant.ts` | Reads the customer's visit, tries a reschedule, files a proposal when it's refused, and says what happened from the proposal's row |
| Pages | `src/app.ts`, `src/pages.ts` | The supervisor's sign-in, proposals, sign-off, and passkey pages, and the A2H view |
| Session | `src/session.ts` | Password sign-in through Supabase Auth, the session cookie, and the same-origin check |
| Sign-off | `src/signoff.ts` | The Worker's half of registration and decisions: challenge checks, verification, and the attestation |
| Verifier | `src/webauthn.ts` | WebAuthn registration and assertion checks on the Web Crypto API, and the attestation format |
| Verifier helpers | `src/cbor.ts` | Byte helpers, the CBOR decoder, authenticator data parsing, and the COSE key conversion the verifier uses |
| Passkey script | `src/passkey-script.ts` | The one script the pages serve, which runs the browser's passkey prompt and posts a form |
| A2H mapping | `src/a2h.ts` | The AUTHORIZE request, the RESPONSE, and the EXPIRED status for a proposal |
| Worker entry | `src/worker.ts` | The fetch handler and the cron's handler |
| Database | `supabase/migrations/` | Tables with row-level security, and the audited functions that are the only write path |

## The decision

```mermaid
sequenceDiagram
    participant Customer
    participant Assistant as Assistant (agent account)
    participant Supervisor as Supervisor's browser
    participant Worker
    participant Database as Supabase (as the caller)
    Customer->>Assistant: "Could you come Saturday at 10am instead?"
    Assistant->>Database: visit_reschedule
    Database-->>Assistant: VL001, weekend
    Assistant->>Database: proposal_create (evidence)
    Database-->>Assistant: proposal id, deadline, default decline
    Assistant-->>Customer: A supervisor has until the deadline
    Supervisor->>Worker: POST /approvals/<id>/approve/sign
    Worker->>Database: passkey_decision_begin
    Database-->>Worker: single-use challenge, bound to proposal, decision, person, business
    Worker-->>Supervisor: sign-off page with the challenge
    Supervisor->>Supervisor: navigator.credentials.get, user verification
    Supervisor->>Worker: POST /approvals/<id>/approve (assertion)
    Worker->>Worker: rebuild the challenge, verify the signature and counter
    Worker->>Database: proposal_decide_signed (attestation, assertion)
    Database->>Database: check attestation, spend challenge, decide, audit
    Worker-->>Supervisor: the proposal, approved
```

## Where each check sits

| Check | Where | What happens if it fails |
|---|---|---|
| The slot is within policy | `visit_reschedule`, `proposal_create` | `VL001`, and the assistant files a proposal |
| The caller may decide in this business | `proposal_for_decision`, at the start and at the decision | `42501`, or `P0002` for another business's proposal |
| The caller didn't file it | `proposal_for_decision` | `42501` with the hint `own_proposal` |
| The proposal waits and its deadline hasn't passed | `proposal_for_decision` | `VL003` |
| The caller has a passkey | `passkey_decision_begin` | `42501` with the hint `passkey_missing` |
| The challenge matches the URL, the person, and the business | `finishDecision`, by deriving it again | `wrong_challenge`, and nothing reaches the database |
| The signature, origin, relying party, flags, and counter | `verifyAssertion` | A verification refusal, and nothing reaches the database |
| The Worker vouched for this exact decision | `proposal_decide_signed` | `42501` with the hint `attestation_mismatch` |
| The challenge is unused, unexpired, and the caller's | `proposal_decide_signed`, with the row locked | `VL005` |
| The signed challenge value is the one this row issued | `proposal_decide_signed`, before the attestation | `42501` with the hint `assertion_invalid` |
| The passkey is the caller's, in this business, and still registered | `proposal_decide_signed` | `42501` with the hint `assertion_invalid` |
| The counter moved forward | `verifyAssertion` and `proposal_decide_signed` | `VL006` at the database |
| A decided proposal names a passkey | A CHECK on `proposals` | `23514`, even for the service role |
| The default is never approval | CHECKs on `proposals` and `business_policies` | `23514` |

## Data

| Table | What it holds | Who reads it |
|---|---|---|
| `businesses`, `memberships`, `business_policies`, `customers`, `visits` | The business, its people and roles, its policy, and its customers' visits | Active members of the business |
| `proposals` | Each request outside policy, its rules, evidence, deadline, default, outcome, the passkey that signed, and the assertion | Active members of the business |
| `passkey_credentials` | Each person's passkeys: public key, algorithm, counter, name, and removal | The owner, and the business's admins |
| `passkey_challenges` | Single-use challenges | Nobody through the API |
| `passkey_verifier` | The key the Worker shares with the database | Nobody through the API |
| `approval_numbers` | The number an approval request would be texted to | The owner |
| `audit_log` | One row per change, with the actor | The business's admins |

No API role holds a write grant on any table. Every change goes through an audited function that checks the caller and writes an audit row in the same transaction.
