# Compliance

This page lists the models, services, and packages the blueprint uses, with their licenses, and says how the blueprint handles data.

## Models and services

<!-- Fill in: add the model the agent uses, where it's hosted, and the terms that cover it. Remove any Twilio product the blueprint doesn't use. -->

| Component | Type | Terms |
|---|---|---|
| Model | Fill in | Fill in |
| Twilio Agent Connect SDK | Open source package | Fill in the license from the package |
| Twilio Conversation Orchestrator | Twilio service | Twilio Terms of Service |
| Twilio Conversation Memory | Twilio service | Twilio Terms of Service |
| Twilio Conversation Intelligence | Twilio service | Twilio Terms of Service |

## Third-party packages

<!-- Fill in: add each runtime dependency. Check every license before you publish. -->

| Package | Purpose | License |
|---|---|---|
| `typescript` | Type checking | Apache-2.0 |
| `vitest` | Tests | MIT |
| `tsx` | Runs the TypeScript scripts | MIT |
| `@types/node` | Node.js type definitions | MIT |

## Data handling

- All data in the repo and in the demo is synthetic. Names are invented, email domains end in `.example`, and phone numbers come from the 555-0100 to 555-0199 range.
- The blueprint doesn't train or fine-tune a model.
- Twilio stores conversation content and caller profiles under the Twilio account's data policies.

## Responsible use

<!-- Fill in: say what the agent may and may not decide on its own, how a caller reaches a person, and how you tested the agent's replies across different callers. -->

Before production use, test the agent's replies across callers with different accents, languages, and needs, and give every caller a way to reach a person.
