# Workspace guide for coding assistants

This page tells a coding assistant how this blueprint is laid out, which commands to run, and which rules to follow. People can read it too.

This project is independent and is not affiliated with or endorsed by Twilio.

## Project overview

<!-- Fill in: describe the blueprint in two or three sentences. Name the fictional company, the scenario, and the Twilio products it uses. -->

This repo is a blueprint for Twilio Agent Connect, written in TypeScript. The Makefile is the single entrypoint. Scripts in `scripts/` create and delete the Twilio resources through the API, and `src/` holds the integration code.

## Project structure

| Path | Contents | Tracked in Git |
|---|---|---|
| `src/` | Integration code | Yes |
| `test/` | Claim test and unit tests for the scripts | Yes |
| `scripts/` | Setup, status, teardown, and tunnel scripts | Yes |
| `scripts/lib/` | The `.env` helper, the step runner, output masking, and the Twilio API calls | Yes |
| `docs/` | Architecture and the workshop guide | Yes |
| `.env` | Credentials and resource ids | No |
| `node_modules/` | Installed packages | No |

## Commands

Run `make help` for the full list. These are the ones you'll use most:

| Command | What it does |
|---|---|
| `make setup-environment` | Checks prerequisites, installs dependencies, and creates `.env`. |
| `make check` | Runs the type check and every test. Run it before you finish any change. |
| `make status` | Shows which `.env` values are set. It sends no request. |
| `make setup-twilio DRY_RUN=1` | Prints the setup plan without sending a request. |

Don't run `make setup-twilio`, `make run-local`, `make deploy`, or `make destroy-twilio` unless the person you're working with asks you to. They change a real Twilio account.

## Environment variables

`.env.example` lists every variable in numbered sections.

| Section | Contents | Set by |
|---|---|---|
| 1 | Account SID, auth token, phone number, project name, telemetry switch | The developer |
| 2 | API key, the webhook signing key, and the ids of the Twilio resources | `make setup-twilio` |
| 3 | The public host name Twilio sends webhooks to | `make run-local` |
| 4 | The blueprint's own settings | The developer |

## Rules

- Use synthetic data only. Invent names, use `.example` email domains, and use phone numbers from 555-0100 to 555-0199.
- Never commit `.env`, and never put a real credential in code, tests, or docs.
- Never print a secret. Log resource ids only, through the logger in `scripts/lib/output.ts`.
- Keep tests offline. Pass a fake `HttpFunction` to the scripts in tests.
- Write TypeScript in strict mode, with functions, named exports, and full words in names.
- Write every Markdown file in short, plain sentences, and keep the "Fill in" markers until the content is real.
- Use conventional commit messages in the imperative mood.

## Key decisions

<!-- Fill in: add one row per decision this blueprint makes. -->

| Decision | Reason |
|---|---|
| One `.env` file, in numbered sections | One place to look, in the order the targets fill it. |
| Setup writes each id as soon as it exists | A failed run resumes without creating duplicates. |
| Scripts take an injected HTTP function | Tests cover setup and teardown without an account or a network. |
