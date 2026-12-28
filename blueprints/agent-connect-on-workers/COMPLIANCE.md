# Compliance

This page lists the models, services, and packages the blueprint uses, with their licenses, and says how the blueprint handles data.

This project is independent and is not affiliated with or endorsed by Twilio.

## Models and services

| Component | Type | Terms |
|---|---|---|
| Rule-based stand-in (`src/assistant.ts`) | Code in this repo, the default model | MIT, the repo's license |
| Anthropic Messages API, `claude-haiku-5-5` by default | Hosted model, used only when `ASSISTANT_MODEL=anthropic` | Anthropic's commercial terms |
| Twilio Agent Connect SDK (`twilio-agent-connect` 2.8.0) | Open source package | MIT |
| Twilio Conversation Orchestrator | Twilio service | Twilio Terms of Service and the AI/ML Features Addendum |
| Twilio Conversation Memory | Twilio service | Twilio Terms of Service and the AI/ML Features Addendum |
| Twilio Conversation Intelligence | Twilio service | Twilio Terms of Service and the AI/ML Features Addendum |
| Twilio Conversation Relay | Twilio service | Twilio Terms of Service and the AI/ML Features Addendum |
| Cloudflare Workers and Durable Objects | Cloudflare service, used only when you deploy | Cloudflare's terms for your plan |

## Third-party packages

| Package | Purpose | License |
|---|---|---|
| `twilio-agent-connect` | The Agent Connect SDK, bundled into the Worker | MIT |
| `wrangler` | Runs, bundles, and deploys the Worker | MIT OR Apache-2.0 |
| `miniflare` | Runs the bundled Worker in the claim test | MIT |
| `@cloudflare/workers-types` | Workers type definitions | MIT OR Apache-2.0 |
| `typescript` | Type checking | Apache-2.0 |
| `vitest` | Tests | MIT |
| `tsx` | Runs the TypeScript scripts | MIT |
| `@types/node` | Node.js type definitions | MIT |

The SDK brings its own dependencies, including the `twilio` helper library and `pino`, which the Worker bundle includes. Check every license in `package-lock.json` before you publish.

## Data handling

- All data in the repo and in the tests is synthetic. The company is fictional, and phone numbers come from the 555-0100 to 555-0199 range.
- The blueprint stores nothing itself. A call's turns stay in its Durable Object's memory until the call ends.
- The Worker's logs hold no message text, phone number, token, or secret.
- With `ASSISTANT_MODEL=anthropic`, the caller's words and the fact sheet go to the Anthropic Messages API for each reply.
- Twilio stores conversation content, profiles, and summaries under the Twilio account's data policies.
- The blueprint doesn't train or fine-tune a model.

## Responsible use

The assistant answers only from its fact sheet and decides nothing on a caller's behalf. It opens every call by saying it's an automated assistant. A caller who wants a person leaves a message, which reaches the shop through the end-of-conversation summary. There's no live transfer to a person.

The rule-based stand-in hasn't been tested with callers, and the blueprint as a whole hasn't run on a real Twilio account. Before production use, test the replies across callers with different accents, languages, and needs, and give every caller a way to reach a person.
