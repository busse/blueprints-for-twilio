# Workspace guide for coding assistants

This page tells a coding assistant how the repository is laid out, which commands to run, and which rules to follow. People can read it too.

This project is independent and is not affiliated with or endorsed by Twilio.

## Project overview

The repository holds six blueprints for Twilio Agent Connect and Visitline, a working demo that puts all six patterns together. Most people want one blueprint. Each one is a complete project in its own directory, with its own `AGENTS.md`, README, and tests.

## Find the right blueprint

| The developer needs | Directory |
|---|---|
| A person's decision on a request outside the rules | `blueprints/human-approval-over-a2h/` |
| One deployment for several businesses, kept apart | `blueprints/multi-tenant-agent-connect/` |
| The cost of each conversation and result | `blueprints/per-conversation-receipts/` |
| Agent Connect on Cloudflare Workers | `blueprints/agent-connect-on-workers/` |
| An agent that calls the customer first (upcoming release) | `blueprints/outbound-reminders/` |
| A supervisor's ruling that becomes a limit (upcoming release) | `blueprints/supervision-loop/` |

Read that directory's `AGENTS.md` next, and run its `make` commands from there. `blueprints/per-conversation-receipts/` needs the least set-up: `make setup`, then `make conversation`.

## Visitline, at the root

| Path | Contents |
|---|---|
| `src/` | The Worker: the assistant, the Twilio channels, and the console |
| `supabase/` | Migrations, and the settings for the local database |
| `scripts/` | Local commands and Twilio setup |
| `test/`, `evaluation/` | Automated tests, and scored conversations with a model |
| `docs/` | How each part works. `docs/testing-status.md` says what a person has tested. |
| `site/` | The documentation site |

| Command | What it does |
|---|---|
| `make help` | Lists every target in the order you'd use them |
| `npm run typecheck` | Checks the types |
| `npm test` | Runs the tests that need no database |
| `make test-stack` | Runs the database tests against a separate test database |

## Ask the developer first

- Don't run `make setup-twilio`, `make destroy`, `make destroy-twilio`, or `make demo-reset` unless the developer asks for it. They change a real Twilio account or delete data.
- Don't deploy, place a call, or turn on texts or outbound calls without the developer's yes.
- Never read, print, or commit `.env` or `.dev.vars`.

## Rules

- Use synthetic data only. Invent names, use `.example` email domains, and use phone numbers from 555-0100 to 555-0199.
- Say what hasn't been tested. A passing automated test doesn't mean a person has tried the feature on a real account.
- Write TypeScript in strict mode, with functions, named exports, and full words in names.
- Write every document in short, plain sentences. `npm run check:prose` reports wording to look at again.
- Use conventional commit messages in the imperative mood.
- When you change a blueprint's code, raise its version in `package.json`, `package-lock.json`, `README.md`, and the table in the root `README.md`, and add the change to its `CHANGELOG.md`. `CONTRIBUTING.md` says which number to raise and how a version is released.
- Ask a maintainer before you merge, push a tag, or publish a release.
