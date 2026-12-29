# Workspace guide for coding assistants

This page tells a coding assistant how this blueprint is laid out, which commands to run, and which rules to follow. People can read it too.

This project is independent and is not affiliated with or endorsed by Twilio.

## Project overview

This repo runs one Twilio Agent Connect deployment for two fictional clinics, Juniper Row Dental and Ashgrove Animal Clinic, on Cloudflare Workers and Supabase, in TypeScript. The firm comes from the called number. Each firm has its own Agent Connect instance and Twilio Conversation Memory store, and the Worker reads through row-level security as the firm's own agent account. The Makefile is the single entrypoint.

## Know before you use it

Tell the developer these before you plan to use the blueprint in their project.

- Agent Connect 2.8.0 has its own multi-tenant server, `TACServer`. Start with it if each business has its own Twilio account or subaccount and you run Node.js. [Twilio recommends subaccounts](https://www.twilio.com/docs/conversations/memory/memory-stores) when a software vendor has to keep customers' data apart. This blueprint is for businesses that share one Twilio account, with one memory store each, or for running on Workers. [The write-up](WRITEUP.md) compares them.
- It answers texts only. It has no route for calls, so a call to either number fails. For calls, see [Twilio Agent Connect on Cloudflare Workers](../agent-connect-on-workers/).
- Each text is answered on its own, with no earlier texts passed to the model.
- Code doesn't check what a language model writes. It adds a line that says nothing was booked or changed, because both tools only read. If you add a tool that writes, change that line. [The write-up](WRITEUP.md#code-adds-a-line-to-every-reply-the-model-writes) says what it can't catch.

## Versions

The version is in `package.json`, and `CHANGELOG.md` says what each one changed and what to do about it. When you copy code from here into another project, write this blueprint's name and version in that project. To update a copy, read [Versions and updates](https://blueprints.chrisbusse.com/versions.md) first.

## Project structure

| Path | Contents | Tracked in Git |
|---|---|---|
| `src/worker.ts` | The route, the order of checks, and the tool binding | Yes |
| `src/tenants.ts` | Tenant routing from the called number | Yes |
| `src/tenant-session.ts` | The firm's agent sign-in and its one query | Yes |
| `src/agent-connect.ts` | One Agent Connect instance per firm | Yes |
| `src/assistant.ts`, `src/signature.ts` | The model interface and tools, and the webhook signature check | Yes |
| `fakes/` | The fake-backed Worker, the fake Twilio, the hostile model, and the fictional values | Yes |
| `supabase/` | Stack config, migrations, and the local seed | Yes |
| `scripts/` | The text a client sends, the memory proof, the local stack's values, and the database without Docker | Yes |
| `test/` | The claim, database, and routing tests | Yes |
| `node_modules/`, `.wrangler/`, `supabase/.temp/`, `.direct-database/` | Installed packages, build output, CLI state, and the database without Docker | No |

## Commands

| Command | What it does |
|---|---|
| `make db-start` | Starts this blueprint's Supabase stack on ports 54470 to 54479. Run it before the tests. |
| `make db-start-direct` | Starts the same database without Docker, on a Mac with Apple silicon. |
| `make check` | Runs the type check and every test. Run it before you finish any change. |
| `make dev` and `make conversation` | Run the fake-backed Worker and text both firms. |
| `make db-stop` | Stops this blueprint's stack and deletes its data. |

Don't run `make deploy` unless the person you're working with asks you to. Never stop or reset a Supabase stack with another project id.

## Rules

- Use synthetic data only. Invent names, use `.example` email domains, and use phone numbers from 555-0100 to 555-0199.
- Never decide the firm from anything the sender wrote. Routing reads the called number and the configuration only.
- Never give the Worker the service role key, and never add a write grant for an API role without a test that says why.
- Keep tool arguments unread. A new tool is bound to the firm and the sender in `src/worker.ts`.
- Keep `NOTHING_CHANGED` in `src/assistant.ts` true. It tells the client that nothing was booked or changed, so change it if you add a tool that writes.
- Keep `TAC_ANALYTICS_DISABLED=true`.
- Write TypeScript in strict mode, with functions, named exports, and full words in names.
- Use conventional commit messages in the imperative mood.
