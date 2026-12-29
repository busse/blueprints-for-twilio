---
title: Blueprints for Twilio
description: Six open-source projects for building voice and text agents with Twilio Agent Connect. By the Bussetech Software Studio, and not endorsed by Twilio.
template: splash
head:
  - tag: title
    content: Blueprints for Twilio
hero:
  title: Blueprints <span class="hero-title-relation">for Twilio</span>
  tagline: <span class="hero-byline">by the Bussetech Software Studio, led by <a href="https://www.linkedin.com/in/chrisbusse">Chris Busse</a><br><span class="hero-independent">Independent of Twilio</span></span> Your AI agent can answer the phone. What happens when a customer asks for something it shouldn't decide, or when you sign your second client? Six working projects for Twilio Agent Connect show you how to handle what comes next.
  image:
    html: <video class="hero-film" controls playsinline preload="none" width="1080" height="1080" poster="/film/blueprints-explainer-poster.jpg" aria-label="What each blueprint does, how they fit together, and how to use them. 1 minute 41 seconds, with sound."><source src="/film/blueprints-explainer.mp4" type="video/mp4"><track kind="captions" src="/film/blueprints-explainer.en.vtt" srclang="en" label="English"></video>
  actions:
    - text: See the blueprints
      link: "#blueprints"
      icon: down-arrow
    - text: Run the working demo
      link: /getting-started/
      variant: minimal
    - text: Build with your AI
      link: /build-with-ai/
      variant: minimal
---

<h2 id="blueprints">What do you need your agent to do?</h2>

<div class="blueprint-cards">
<article class="blueprint-card">
<h3><a href="/blueprints/human-approval/">Ask a person first</a></h3>
<p>A customer wants something outside your rules. The agent sends the request to a supervisor, who approves or declines it with a passkey. Until then, nothing changes.</p>
<p class="blueprint-name">Human approval</p>
</article>
<article class="blueprint-card">
<h3><a href="/blueprints/multi-tenant-agent-connect/">Serve many businesses</a></h3>
<p>Run one deployment for all your clients. Each business has its own phone number, memory, and records, and can't read anyone else's.</p>
<p class="blueprint-name">Multi-tenant Twilio Agent Connect</p>
</article>
<article class="blueprint-card">
<h3><a href="/blueprints/per-conversation-receipts/">Know what each conversation costs</a></h3>
<p>Every conversation gets a priced receipt for the model and for Twilio. A report turns the receipts into a cost per result, such as a saved appointment.</p>
<p class="blueprint-name">Per-conversation receipts</p>
</article>
<article class="blueprint-card">
<h3><a href="/blueprints/agent-connect-on-cloudflare-workers/">Run on Cloudflare Workers</a></h3>
<p>One assistant answers your number's texts and calls, with no server to look after. Each live call gets a Durable Object of its own.</p>
<p class="blueprint-name">Twilio Agent Connect on Cloudflare Workers</p>
</article>
<article class="blueprint-card">
<h3><a href="/blueprints/outbound-reminders-and-rescheduling/">Call the customer first</a></h3>
<p>The agent calls before a visit and offers a new time if the customer needs one. The database checks consent, opt-outs, and calling hours before each call.</p>
<p class="blueprint-name">Outbound reminders and rescheduling <span class="state">Upcoming release</span></p>
</article>
<article class="blueprint-card">
<h3><a href="/blueprints/supervision-loop/">Correct a mistake for good</a></h3>
<p>A supervisor reviews what went wrong in a conversation and rules on it. The ruling becomes a limit the agent follows from its next turn. A visit that's already booked wrong stays until someone changes it.</p>
<p class="blueprint-name">Supervision loop <span class="state">Upcoming release</span></p>
</article>
</div>

None of the six is ready for production as it is. "Upcoming release" marks two whose patterns are already in Visitline. Each waits for a first try on a real Twilio account as its own project before it gets a repository of its own.

<div class="pick-up">

## Pick one up with your AI

Read a blueprint yourself, or hand it to the AI coding tool you already use. Each one has instructions written for these tools, and you stay in charge of what they change. Paste this prompt to get started.

```text wrap
I'm building an AI agent with Twilio Agent Connect. Read https://blueprints.chrisbusse.com/llms.txt. Ask me what my agent needs to do, then tell me which blueprint fits and why, and what hasn't been tested yet. When I've picked one, help me run it on my computer with its fictional data. Ask me before you create anything in my Twilio account, spend money, or change my own project.
```

[See how to build with AI](/build-with-ai/), or select **Build with AI** on any blueprint's page.

</div>

<div class="home-columns">
<div>

## What you get in each one

- One scenario, with code you can run on your own machine from fictional data.
- A test that proves the main claim, and fails if the behavior breaks.
- A write-up that names the files and lines that matter, in reading order.
- A workshop guide that takes you from a fresh copy to a working conversation.

The code is open under the [MIT license](/license/), so you can use it in your own work.

## See them work together

Visitline is the demo that the six blueprints were cut from, and it shows all six patterns together. Each blueprint works alone, and none plugs into another, so joining two is work you do in your own project. Visitline schedules inspections for insurance claims. A customer calls to move a visit to Saturday, the rules say a person has to decide, and the request reaches a supervisor on this page.

![The Approvals page in Visitline, with a request to move an inspection to a Saturday, why it needs a person, what the policyholder asked for, and the assistant's recommendation.](./console-approval.png)

[Run the demo](/getting-started/) on your own machine, or see [how the parts fit together](/how-they-fit-together/).

</div>
<aside class="tested-box" aria-labelledby="tested">

<h2 id="tested">What's been tested</h2>

<h3>By a person</h3>

- Visitline, on real phone calls through a real Twilio account, on December 10, 11, and 24, 2026.
- One approval in the human approval blueprint, with a real passkey, on December 25, 2026.

<h3>By automated tests only</h3>

- Everything else, against fakes of Twilio's services and a local database.
- Texts. They're built, and they aren't switched on anywhere.

<h3>Not yet</h3>

- No blueprint has run on a real Twilio account as its own project.

[See the full test record](https://github.com/busse/blueprints-for-twilio/blob/main/docs/testing-status.md)

</aside>
</div>

<details class="film-words">
<summary>Read the words of the film</summary>

Your AI agent can answer the phone. Great. Then a customer asks for something it shouldn't decide. You sign a second client. And someone wants to know what every call costs.

That's where Blueprints for Twilio comes in, by the Bussetech Software Studio. Six open-source projects. Here's what each one does, how they fit together, and how to put them to work.

Run on Cloudflare Workers. One assistant answers your number's calls and texts, with no server to look after.

Serve many businesses. One deployment, for all your clients. And none of them can read another's records.

Ask a person first. A request outside your rules waits, until a supervisor decides it with a passkey.

Know what each conversation costs. Every one gets a receipt. This sample came to about six cents.

And two more, that aren't ready yet. Call the customer first, if they've agreed to it. And correct a mistake for good, with a ruling the agent has to follow.

A working demo, that schedules insurance inspections for made-up firms.

Thaddeus asks for Saturday. Workers takes the message. Only the right firm's rules apply. And weekends need a person. So, a supervisor approves with a passkey. The visit moves. And the receipt estimates what it cost.

So how do you use them? Don't start with all six. Start with your problem. Open that one blueprint, and run it on your own computer, with made-up data. Five of the six don't even need a Twilio account.

Run its tests, and watch the main promise hold. Then follow the write-up to the lines that matter, and use them in your own project. The code is open.

So that's Blueprints for Twilio. Six answers, for what comes after hello. One demo, that puts them all together. Which one do you need first?

</details>

## Where to go next

- Read [what we learned](/what-we-learned/) before you build on a real Twilio account.
- See [what a conversation costs](/costs/), and how it's priced.
- Get the source from [busse/blueprints-for-twilio on GitHub](https://github.com/busse/blueprints-for-twilio), and see how to [contribute](/contributing/).
