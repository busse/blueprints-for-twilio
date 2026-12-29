# Workspace guide for coding assistants

This page tells a coding assistant how this blueprint is laid out, which commands to run, and which rules to follow. People can read it too.

This project is independent and is not affiliated with or endorsed by Twilio.

## Project overview

This repo runs Twilio Agent Connect on Cloudflare Workers, in TypeScript, for a fictional shop, Bramblewick Bike Repair. One assistant answers the shop's text messages in a Worker and its phone calls in a Durable Object per call, through Twilio Conversation Relay. It uses Twilio Conversation Orchestrator, Twilio Conversation Memory, and Twilio Conversation Intelligence, and it has no database. The Makefile is the single entrypoint.

## Know before you use it

Tell the developer these before you plan to use the blueprint in their project.

- Each text is answered on its own. The assistant doesn't see earlier texts, so it can take a message on a call but not by text. A call keeps its turns until it ends. To give texts a history, load the earlier turns in `src/sms.ts`.
- A message a caller leaves isn't stored or forwarded. It stays in the Twilio conversation, and may appear in its Conversation Intelligence summary. To deliver it, add your own code to the `/intelligence-webhook` route.
- A live call's state is in memory only. We expect a deploy or a restart to end the call, and haven't tested it.

## Versions

The version is in `package.json`, and `CHANGELOG.md` says what each one changed and what to do about it. When you copy code from here into another project, write this blueprint's name and version in that project. To update a copy, read [Versions and updates](https://blueprints.chrisbusse.com/versions.md) first.

## Project structure

| Path | Contents | Tracked in Git |
|---|---|---|
| `src/worker.ts` | The Worker's routes and the Durable Object class | Yes |
| `src/sms.ts` | The Conversation Orchestrator webhook and the SMS reply | Yes |
| `src/voice-webhooks.ts`, `src/call-session.ts` | The voice routes and the call's Durable Object | Yes |
| `src/signature.ts`, `src/call-token.ts` | Twilio signature checks and the socket's single-use token | Yes |
| `src/agent-connect.ts`, `src/node-style-socket.ts`, `src/ws-module-replacement.ts` | Agent Connect on Workers: the SDK instances, the socket adapter, and the `ws` alias | Yes |
| `src/assistant.ts`, `src/anthropic-model.ts` | The fact sheet and the model | Yes |
| `test/` | The claim test, its Worker under `test/claim/`, and unit tests for the scripts | Yes |
| `scripts/` | Setup, status, teardown, and tunnel scripts | Yes |
| `docs/` | Architecture and the workshop guide | Yes |
| `.env` | Credentials and resource ids | No |
| `node_modules/`, `.wrangler/` | Installed packages and Wrangler's build output | No |

## Commands

Run `make help` for the full list. These are the ones you'll use most:

| Command | What it does |
|---|---|
| `make setup-environment` | Checks prerequisites, installs dependencies, and creates `.env`. |
| `make check` | Runs the type check and every test, the claim test included. Run it before you finish any change. |
| `make bundle-check` | Builds the Worker with a Wrangler dry run and prints its size. It uploads nothing. |
| `make status` | Shows which `.env` values are set. It sends no request. |
| `make setup-twilio DRY_RUN=1` | Prints the setup plan without sending a request. |

Don't run `make setup-twilio`, `make update-webhooks`, `make tunnel`, `make run-local`, `make deploy`, or `make destroy-twilio` unless the person you're working with asks you to. They change a real Twilio or Cloudflare account.

## Environment variables

`.env.example` lists every variable in numbered sections. `make dev` passes the whole file to the Worker.

| Section | Contents | Set by |
|---|---|---|
| 1 | Account SID, auth token, phone number, project name, telemetry switch | The developer |
| 2 | API key, the webhook signing key, and the ids of the Twilio resources | `make setup-twilio` |
| 3 | The public host name Twilio sends webhooks to | `make setup-twilio` and `make update-webhooks` |
| 4 | The assistant's model, and the Anthropic key if it uses one | The developer |

## Rules

- Use synthetic data only. Invent names, use `.example` email domains, and use phone numbers from 555-0100 to 555-0199.
- Never commit `.env`, and never put a real credential in code, tests, or docs.
- Never print a secret. Scripts log through `scripts/lib/output.ts`, and the Worker logs ids and outcomes only, never what anyone said.
- Keep tests offline. Pass a fake `HttpFunction` to the scripts, and answer every Worker request inside the claim test's Worker.
- Keep `TAC_ANALYTICS_DISABLED=true`. The Worker refuses to start the SDK without it.
- Write TypeScript in strict mode, with functions, named exports, and full words in names. The Durable Object class in `src/worker.ts` is the one class, because the Workers runtime needs it.
- Use conventional commit messages in the imperative mood.

## Key decisions

| Decision | Reason |
|---|---|
| The Worker mounts the SDK's channels and never starts its Fastify server | Workers doesn't run a listening Node.js server. |
| One Durable Object per call, with `accept()` and no hibernation | The SDK keeps the call's state in memory for the life of the socket. |
| A single-use token in the socket URL | On the one real call observed, Twilio signed the Conversation Relay upgrade with the auth token and not the signing key. |
| Signatures checked against the public HTTPS address too | A tunnel hands the Worker `http://` for a request signed as `https://`. |
| An API key for Twilio's API, a signing key for webhooks | The auth token can't be scoped or revoked on its own. |
| A rule-based model by default | The blueprint and its claim test run with no model key. |
