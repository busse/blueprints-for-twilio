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
    html: <video class="hero-film" controls playsinline preload="none" width="1080" height="1080" poster="/film/blueprints-explainer-poster.jpg" aria-label="What each blueprint does, how to use one with an AI coding tool, and how to do it by hand. 1 minute 58 seconds, with sound."><source src="/film/blueprints-explainer.mp4" type="video/mp4"><track kind="captions" src="/film/blueprints-explainer.en.vtt" srclang="en" label="English"></video>
  actions:
    - text: Build with your AI
      link: "#build"
      icon: down-arrow
    - text: See the blueprints
      link: "#blueprints"
      variant: minimal
    - text: Run the working demo
      link: /getting-started/
      variant: minimal
---

<div class="phone-links">

[Blueprints](/blueprints/) [Demo videos](/demo-videos/) [Build with AI](/build-with-ai/) [What we learned](/what-we-learned/) [To production](/production/) [Versions](/versions/)

</div>

<div class="pick-up">

<h2 id="build">Build with the AI tool you already use</h2>

A blueprint is a small working project that shows one way to solve one problem. These six are for Twilio Agent Connect, the kit that connects your AI agent to Twilio's calls and texts. Tell your AI coding tool what your agent needs to do. It finds the blueprint that fits and says what hasn't been tested. Then it runs the blueprint on your computer, with made-up data. Paste this prompt to start.

```text wrap
I'm building an AI agent with Twilio Agent Connect. Read https://blueprints.chrisbusse.com/llms.txt. Ask me what my agent needs to do, then tell me which blueprint fits and why, and what hasn't been tested yet. When I've picked one, help me run it on my computer with its fictional data. Ask me before you create anything in my Twilio account, spend money, or change my own project.
```

<ol class="build-steps">
<li><strong>It asks and suggests.</strong> Every blueprint has instructions written for AI tools.</li>
<li><strong>It runs the blueprint.</strong> A test proves the main claim, and fails if a change breaks it.</li>
<li><strong>You decide what changes.</strong> Ask for a plan before it touches your own project, and approve anything that costs money.</li>
</ol>

**A good first try is receipts.** It needs no Twilio account and no database server. In [two runs we timed](/build-with-ai/), Claude Code had it running in about a minute. Cloudflare Workers needs a Twilio account, and the other four need a local database.

Prefer to do it by hand? Each blueprint has a write-up that names the lines that matter.

</div>

<h2 id="blueprints">What do you need your agent to do?</h2>

Six blueprints, of two kinds. One is a platform to run your agent on. Five are patterns for what your agent has to handle once it's running.

<h3 class="card-group">Choose where it runs</h3>

<div class="blueprint-cards blueprint-cards-platform">
<article class="blueprint-card">
<h4><a href="/blueprints/agent-connect-on-cloudflare-workers/">Run on Cloudflare Workers</a></h4>
<p>One assistant answers your number's texts and calls, with no server to look after. Each live call gets a Durable Object of its own. Twilio has packages for AWS, Microsoft, and Google Cloud, and this independent project adds one more place to run Agent Connect.</p>
<p class="blueprint-name">Twilio Agent Connect on Cloudflare Workers</p>
</article>
</div>

<h3 class="card-group">Handle what comes next</h3>

<div class="blueprint-cards">
<article class="blueprint-card">
<h4><a href="/blueprints/human-approval/">Ask a person first</a></h4>
<p>A customer wants something outside your rules. The agent sends the request to a supervisor, who approves or declines it with a passkey. Until then, nothing changes.</p>
<p class="blueprint-name">Human approval</p>
</article>
<article class="blueprint-card">
<h4><a href="/blueprints/multi-tenant-agent-connect/">Serve many businesses</a></h4>
<p>Run one deployment for all your clients. Each business has its own phone number, memory, and records, and can't read anyone else's.</p>
<p class="blueprint-name">Multi-tenant Twilio Agent Connect</p>
</article>
<article class="blueprint-card">
<h4><a href="/blueprints/per-conversation-receipts/">Know what each conversation costs</a></h4>
<p>Every conversation gets a priced receipt for the model and for Twilio. A report turns the receipts into a cost per result, such as a saved appointment.</p>
<p class="blueprint-name">Per-conversation receipts</p>
</article>
<article class="blueprint-card">
<h4><a href="/blueprints/outbound-reminders-and-rescheduling/">Call the customer first</a></h4>
<p>The agent calls before a visit and offers a new time if the customer needs one. The database checks consent, opt-outs, and calling hours before each call.</p>
<p class="blueprint-name">Outbound reminders and rescheduling <span class="state">Upcoming release</span></p>
</article>
<article class="blueprint-card">
<h4><a href="/blueprints/supervision-loop/">Correct a mistake for good</a></h4>
<p>A supervisor reviews what went wrong in a conversation and rules on it. The ruling becomes a limit the agent follows from its next turn. A visit that's already booked wrong stays until someone changes it.</p>
<p class="blueprint-name">Supervision loop <span class="state">Upcoming release</span></p>
</article>
</div>

None of the six is ready for production as it is. [From blueprint to production](/production/) says what's left to do. "Upcoming release" marks two whose patterns are already in Visitline. None of the six has run on a real Twilio account as its own project yet.

## What a real bill taught us

On December 10, 2026, we compared our receipts with Twilio's usage records for four real test calls. The receipts said $0.08 to $0.16 a call. The real cost averaged about $0.73.

Most of the difference was one setting. A check of the caller's mood ran on every message, and Twilio bills each check on the conversation's transcript. We turned it off. The next call cost $0.19, and its receipt said $0.16. Then we added the missing prices to the list.

It's five calls on one day, so treat it as one example. [See the whole comparison](/costs/#december-10-by-hand), or start with [per-conversation receipts](/blueprints/per-conversation-receipts/).

<div class="home-columns">
<div>

## What you get in each one

- One scenario, with code you can run on your own machine from fictional data.
- A test that proves the main claim, and fails if the behavior breaks.
- A write-up that names the files and lines that matter, in reading order.
- A workshop guide that takes you from a fresh copy to a working conversation.

The code is open under the [MIT license](/license/), so you can use it in your own work.

## See them work together

Visitline is the demo that the six blueprints were cut from, and it shows all six together. Each blueprint works alone, and none plugs into another, so joining two is work you do in your own project. Visitline schedules inspections for insurance claims. A customer calls to move a visit to Saturday, the rules say a person has to decide, and the request reaches a supervisor on this page.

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

First, a place to run it. Run on Cloudflare Workers. One assistant answers your number's calls and texts, with no server to look after.

Then, five patterns. Serve many businesses. One deployment, for all your clients. And none of them can read another's records.

Ask a person first. A request outside your rules waits, until a supervisor decides it with a passkey.

Know what each conversation costs. Every one gets a receipt. This sample came to about six cents.

And two upcoming releases. Call the customer first, if they've agreed to it. And correct a mistake for good, with a ruling the agent has to follow.

They all come from Visitline. A working demo, that schedules insurance inspections for made-up firms.

A customer asks for Saturday. Workers takes the message. Only the right firm's rules apply. And weekends need a person. So, a supervisor approves with a passkey. The visit moves. And the receipt estimates what it cost.

So how do you use them? Hand one to the AI coding tool you already use. Paste the prompt from the site. It asks what you need. Say it in your own words. Then it suggests a blueprint, and tells you what hasn't been tested.

Next, it runs the blueprint on your computer, with made-up data. In our run, that took about a minute. Then, ask it for a plan. Nothing in your own project changes, until you say yes.

On screen: that part is from a real run on December 29, 2026, shortened. An AI tool played the developer, and the yes at the end is drawn.

Would you rather do it by hand? The same commands work for you, and a write-up takes you to the lines that matter. The code is open.

So that's Blueprints for Twilio. Six answers, for what comes after hello. One demo, that puts them all together. Which one do you need first?

</details>

## Where to go next

- Read [what we learned](/what-we-learned/) before you build on a real Twilio account.
- Plan the work [from blueprint to production](/production/).
- See [what a conversation costs](/costs/), and how it's priced.
- Check [versions and updates](/versions/) before you update a copy.
- Get the source from [busse/blueprints-for-twilio on GitHub](https://github.com/busse/blueprints-for-twilio), and see how to [contribute](/contributing/).
