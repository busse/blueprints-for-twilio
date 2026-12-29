# Workspace guide for coding assistants

This page tells a coding assistant how this blueprint is laid out, which commands to run, and which rules to follow. People can read it too.

This project is independent and is not affiliated with or endorsed by Twilio.

## Project overview

This repo runs a supervision loop for two fictional claims firms, Quarrystone Adjusting and Cobalt Fen Claims, on Cloudflare Workers and Supabase, in TypeScript. Twilio Conversation Intelligence operator results become flags by a fixed rule, a supervisor's ruling publishes typed guidance, and the assistant's tools and database enforce it. The Makefile is the single entrypoint.

## Know before you use it

Tell the developer these before you plan to use the blueprint in their project.

- It doesn't include the Agent Connect SDK, or a phone or text channel. You connect `handleTurn` to your own agent.

## Versions

The version is in `package.json`, and `CHANGELOG.md` says what each one changed and what to do about it. When you copy code from here into another project, write this blueprint's name and version in that project. To update a copy, read [Versions and updates](https://blueprints.chrisbusse.com/versions.md) first.

## Project structure

| Path | Contents | Tracked in Git |
|---|---|---|
| `src/worker.ts`, `src/intelligence-webhook.ts`, `src/signature.ts` | The Worker, the webhook's order of checks, and the signature check | Yes |
| `src/operators.ts`, `src/flags.ts` | The operator definitions, the strict reader, and the fixed rule | Yes |
| `src/guidance.ts`, `src/turn.ts`, `src/requested-time.ts`, `src/slots.ts`, `src/model.ts` | The guidance guard, the turn and its tools, the checks that a message asks for a time or turns one down, open slots, and the model seam | Yes |
| `src/database.ts` | Every database call, as the agent or the supervisor | Yes |
| `src/app.ts`, `src/pages.ts`, `src/guidance-words.ts`, `src/visit.ts`, `src/ruling-form.ts`, `src/session.ts`, `src/styles.ts` | The supervisor's pages: the routes, the HTML, the sentences about guidance and about a visit, the ruling form's reader, sign-in, and the stylesheet | Yes |
| `fakes/` | The stand-in and obeying models, the operators' stand-in, the fictional values, and the local Worker config | Yes |
| `scripts/` | The conversation, operator results, supervisor commands, operator setup, and the database without Docker | Yes |
| `supabase/` | Stack config, migrations, and the local seed | Yes |
| `test/` | The claim, database, page, unit, and setup tests | Yes |
| `node_modules/`, `.wrangler/`, `.local/`, `supabase/.temp/`, `.direct-database/` | Installed packages, build output, the last local conversation, CLI state, and the database without Docker | No |

## Commands

| Command | What it does |
|---|---|
| `make db-start` | Starts this blueprint's Supabase stack on ports 54500 to 54509. Run it before the tests. |
| `make db-start-direct` | Starts the same database without Docker, on a Mac with Apple silicon. |
| `make check` | Runs the type check, every test, and the Worker bundle. Run it before you finish any change. |
| `make dev`, then `make conversation` | Run the Worker and the scenario's conversation. The supervisor's pages are at http://localhost:8794, and the README has the local sign-in. |
| `make setup-operators DRY_RUN=1` | Prints the operator setup and sends nothing. |
| `make db-stop` | Stops this blueprint's stack and deletes its data. |

Don't run `make deploy` or `make setup-operators` without `DRY_RUN=1` unless the person you're working with asks you to. Never stop or reset a Supabase stack with another project id.

## Rules

- Use synthetic data only. Invent names, use `.example` email domains, and use phone numbers from 555-0100 to 555-0199.
- Never let text reach a flag, a guidance entry, or the prompt. Operator results are enums and booleans, and guidance is a kind with typed parameters.
- Keep every guidance kind enforced in both places: the guard in `src/guidance.ts` and `guidance_allows_slot` in the database.
- Let the database decide what a supervisor may do. The pages call its functions as the signed-in supervisor and turn its error codes into sentences.
- A ruling from a page goes through `supervision_rule_if_unchanged`, with the ruling the page showed, so nobody replaces one they never saw.
- A ruling never moves the flagged visit. Say what is true of it from the stored appointment, with the sentences in `src/visit.ts`.
- Keep the pages free of scripts and inline styles. The content security policy forbids both.
- Never give the Worker or the scripts the service role key. Only `test/helpers.ts` uses it, to reset rows.
- Write TypeScript in strict mode, with functions, named exports, and full words in names. `src/worker.ts` keeps its default export, which Workers needs.
- Use conventional commit messages in the imperative mood.
