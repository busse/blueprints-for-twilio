# Compliance

This page lists the prices, services, and packages the blueprint uses, with their sources and licenses, and says how the blueprint handles data.

This project is independent and is not affiliated with or endorsed by Twilio.

## Prices and their sources

Every price in `src/prices.ts` is a list price read from the vendor's public page on December 10, 2026. Version 2026-12-10 takes effect on December 10, 2026, and version 2026-12-11 on December 11, 2026. Version 2026-12-10 leaves out the prompt cache prices on purpose, so you can see a re-estimate change and a receipt marked partial.

| Item | Price | Unit | In versions | Source |
|---|---|---|---|---|
| Model input tokens, `claude-haiku-5-5` | $0.10 | Per million tokens, prompts up to 100,000 tokens | Both | [Anthropic pricing](https://platform.claude.com/docs/en/about-claude/pricing) |
| Model output tokens, `claude-haiku-5-5` | $0.50 | Per million tokens, prompts up to 100,000 tokens | Both | [Anthropic pricing](https://platform.claude.com/docs/en/about-claude/pricing) |
| Prompt cache reads, `claude-haiku-5-5` | $0.01 | Per million tokens | 2026-12-11 | [Anthropic pricing](https://platform.claude.com/docs/en/about-claude/pricing) |
| Prompt cache writes, 5-minute cache, `claude-haiku-5-5` | $0.125 | Per million tokens | 2026-12-11 | [Anthropic pricing](https://platform.claude.com/docs/en/about-claude/pricing) |
| Outbound SMS segment, US | $0.0083 | Per segment | Both | [Twilio SMS pricing, US](https://www.twilio.com/en-us/sms/pricing/us) |
| Inbound SMS segment, US | $0.0083 | Per segment | Both | [Twilio SMS pricing, US](https://www.twilio.com/en-us/sms/pricing/us) |
| Twilio Conversation Orchestrator ingestion | $0.0002 | Per 1,000 characters | Both | [Twilio conversational AI pricing](https://www.twilio.com/en-us/products/conversational-ai/pricing) |
| Twilio Conversation Memory recall | $0.007 | Per recall | Both | [Twilio conversational AI pricing](https://www.twilio.com/en-us/products/conversational-ai/pricing) |

These come from the price list of Visitline, the working demo this blueprint was cut from. Visitline read each page on that date. This blueprint didn't read the pages again. Check each page before you rely on a figure.

## Third-party packages

| Package | Purpose | License |
|---|---|---|
| `miniflare` | Runs D1 on your machine and in the tests | MIT |
| `@cloudflare/workers-types` | Workers and D1 type definitions | MIT OR Apache-2.0 |
| `typescript` | Type checking | Apache-2.0 |
| `vitest` | Tests | MIT |
| `tsx` | Runs the TypeScript scripts | MIT |
| `@types/node` | Node.js type definitions | MIT |

Check every license in `package-lock.json` before you publish.

## Data handling

- All data in the repo and in the tests is synthetic. The business and its customer are fictional, the phone number is in the 555-0100 to 555-0199 range, and the usage records are made up.
- A receipt holds counts, times, ids, the model's name, and an outcome. The saved figures of an open conversation hold its id, counts, times, and the model's name. Neither holds message text or a phone number.
- The stand-in model in `local/assistant.ts` reports fixed, made-up token counts, and sends nothing anywhere.
- The blueprint doesn't train or fine-tune a model.

## Responsible use

Every figure is an estimate at list prices. The report labels it that way, says when a total includes partial receipts, and the usage report shows what receipts leave out. Don't present a receipt total as a bill.
