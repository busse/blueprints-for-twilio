---
title: License
description: Blueprints for Twilio and the working demo are released under the MIT license. This page also lists the licenses of the work it builds on.
---

Blueprints for Twilio and Visitline, the working demo, are released under the MIT license. The full text is in the repository's [LICENSE](https://github.com/busse/blueprints-for-twilio/blob/main/LICENSE) file, and it starts "Copyright (c) 2026 Chris Busse." Each blueprint directory carries its own copy of `LICENSE`, so a blueprint you copy out on its own keeps its license.

The MIT license lets you use, copy, change, and share the code, in your own projects too, as long as you keep the copyright notice and the license text with it. The code comes with no warranty.

Contributions are accepted under the same license.

## Source

The source is on GitHub at [busse/blueprints-for-twilio](https://github.com/busse/blueprints-for-twilio). Each blueprint is a directory in it:

| Blueprint | Source |
|---|---|
| [Multi-tenant Twilio Agent Connect](/blueprints/multi-tenant-agent-connect/) | [blueprints/multi-tenant-agent-connect](https://github.com/busse/blueprints-for-twilio/tree/main/blueprints/multi-tenant-agent-connect) |
| [Outbound reminders and rescheduling](/blueprints/outbound-reminders-and-rescheduling/) | [blueprints/outbound-reminders](https://github.com/busse/blueprints-for-twilio/tree/main/blueprints/outbound-reminders) |
| [Human approval](/blueprints/human-approval/) | [blueprints/human-approval-over-a2h](https://github.com/busse/blueprints-for-twilio/tree/main/blueprints/human-approval-over-a2h) |
| [Supervision loop](/blueprints/supervision-loop/) | [blueprints/supervision-loop](https://github.com/busse/blueprints-for-twilio/tree/main/blueprints/supervision-loop) |
| [Per-conversation receipts](/blueprints/per-conversation-receipts/) | [blueprints/per-conversation-receipts](https://github.com/busse/blueprints-for-twilio/tree/main/blueprints/per-conversation-receipts) |
| [Twilio Agent Connect on Cloudflare Workers](/blueprints/agent-connect-on-cloudflare-workers/) | [blueprints/agent-connect-on-workers](https://github.com/busse/blueprints-for-twilio/tree/main/blueprints/agent-connect-on-workers) |
| The template for a new blueprint | [blueprints/template](https://github.com/busse/blueprints-for-twilio/tree/main/blueprints/template) |

## Work this project builds on

| Work | How it's used | License |
|---|---|---|
| [Amazon Bedrock AgentCore and Twilio Agent Connect reference](https://github.com/aws-samples/sample-bedrock-agentcore-twilio-agent-connect-reference), commit `ff185d2` | The structure of the blueprint template and the Twilio setup scripts. No text or code was copied. The patterns were rewritten in TypeScript and in this project's own words. | MIT No Attribution (MIT-0) |
| `twilio-agent-connect` 2.8.0, the Twilio Agent Connect TypeScript SDK | An npm dependency of the working demo. No SDK file was copied or patched. | MIT |
| `twilio` 5.13.1, the Twilio helper library | An npm dependency of the working demo | MIT |

The repository's [PROVENANCE.md](https://github.com/busse/blueprints-for-twilio/blob/main/PROVENANCE.md) lists every pattern that was adapted, with the files in this repository and the source files they came from.

## Affiliation

This project is independent and is not affiliated with or endorsed by Twilio, and Twilio didn't publish it. Twilio product names are used to describe what the work runs on.
