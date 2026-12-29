---
title: Build with AI
description: Pick up a Twilio Agent Connect blueprint with your own AI coding tool. A prompt to start from, what the tool can read, and what to check yourself.
---

You can pick up any blueprint with the AI coding tool you already use, such as Claude Code, Codex, or Cursor. You choose the blueprint, decide what it may touch, and check what comes back.

## Start with a prompt

If you know what your agent needs to do but not which blueprint fits, paste this into your tool.

```text wrap
I'm building an AI agent with Twilio Agent Connect. Read https://blueprints.chrisbusse.com/llms.txt. Ask me what my agent needs to do, then tell me which blueprint fits and why, and what hasn't been tested yet. When I've picked one, help me run it on my computer with its fictional data. Ask me before you create anything in my Twilio account, spend money, or change my own project.
```

If you've already picked one, open its page and select **Build with AI**, beside or under the title. The prompt there names that blueprint.

- [Human approval](/blueprints/human-approval/), when a request outside your rules needs a person's decision
- [Multi-tenant Twilio Agent Connect](/blueprints/multi-tenant-agent-connect/), when one deployment serves several businesses
- [Per-conversation receipts](/blueprints/per-conversation-receipts/), when you need to know what each conversation costs
- [Twilio Agent Connect on Cloudflare Workers](/blueprints/agent-connect-on-cloudflare-workers/), when you want to run on Cloudflare Workers
- [Outbound reminders and rescheduling](/blueprints/outbound-reminders-and-rescheduling/) (upcoming release), when your agent should call the customer first
- [Supervision loop](/blueprints/supervision-loop/) (upcoming release), when a supervisor's ruling should change what the agent does next

The two upcoming releases run on your computer today, with made-up data. Their first tries on a real Twilio account are still to come, as they are for the other four.

[Per-conversation receipts](/blueprints/per-conversation-receipts/) is a good first try. It runs on your computer with two commands, and needs no Twilio account and no database server.

## Bring one into your own project

After you've run a blueprint and read its write-up, open your own project in your tool and use a prompt like this. Change the first line to say what you need. For receipts, name [its guide to using them in your own project](https://github.com/busse/blueprints-for-twilio/blob/main/blueprints/per-conversation-receipts/docs/adopting.md) in the prompt too.

```text wrap
I want people to approve some of my agent's requests before they take effect. Read https://blueprints.chrisbusse.com/blueprints/human-approval.md and the files its write-up names. Compare them with how my project works now, and show me a plan: what you'd copy, what you'd change, and which tests you'd bring along. Don't change any files until I agree to the plan.
```

When a newer version comes out, [Versions and updates](/versions/) has a prompt for comparing it with your copy.

## Two runs we timed

### From a prompt to another project

On December 28, 2026, we gave Claude Code the prompt from the receipts blueprint's page and an empty folder.

| Step | Time from the start |
|---|---|
| It read the page and the instructions, downloaded the code, and had the blueprint running | 1 minute 13 seconds |
| It compared the pattern with a small made-up bike shop app, proposed a plan, and moved the pattern in after a yes | 8 minutes 58 seconds |

The app's 3 tests still passed, and 15 of the 20 tests the blueprint had that day came along under their own names. The other five covered parts the app didn't use, or were changed, and the tool said which. It also told us what our documents had left out, so we wrote [the guide to using receipts in your own project](https://github.com/busse/blueprints-for-twilio/blob/main/blueprints/per-conversation-receipts/docs/adopting.md).

It was one run of one tool, on made-up data. Another AI tool wrote the developer's three messages, so it doesn't show how it goes for a person.

### From the home page's prompt

On December 29, 2026, we ran the home page's prompt with Claude Code. That's the run in the home page's film. The tool asked what the hard part was. The answer was that nobody could say what each conversation cost. It suggested receipts, listed what hadn't been tested, and had the sample conversation running about a minute later. It ended with a plan and changed nothing else. An AI tool played the developer again.

## What your tool can read

| Address | What it holds |
|---|---|
| [/llms.txt](https://blueprints.chrisbusse.com/llms.txt) | A short index: which blueprint fits which need, how to start each one, and what hasn't been tested |
| [/llms-full.txt](https://blueprints.chrisbusse.com/llms-full.txt) | Every page of this site in one file |
| Any page's address with `.md` in place of the last slash | That page as Markdown. **Copy as Markdown** on the page copies the same text |
| `AGENTS.md` in each blueprint's directory | How the code is laid out, which commands to run, and which rules to follow |

For Twilio's own products, use Twilio's documentation. Its [Building with AI](https://www.twilio.com/docs/ai) page covers the tools Twilio offers for this.

## What to check yourself

- Read the code before you ship it. The write-up names the files and lines that hold the pattern, so you can read those first.
- Run `make check` after each change. It includes the test that proves the blueprint's main claim. If the tool changed that test to make it pass, look closer.
- Keep keys and tokens out of the chat. Put them in `.env`, which Git ignores.
- Approve anything that costs money or reaches a real person: buying a number, placing a call, sending a text, or deploying.
- Look at what's been tested. No blueprint has run on a real Twilio account as its own project yet, and each page has a table that says so.
