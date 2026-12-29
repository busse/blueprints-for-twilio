// The index an AI tool reads first (https://llmstxt.org): what this is, which
// blueprint fits which need, how to start each one, and what isn't proven.

import type { APIRoute } from "astro";

import { allPages } from "../all-pages.ts";
import { blueprints, independenceNotice, leadName, markdownPath, rawFileUrl, siteName, siteUrl, sourceRepositoryUrl, studioName } from "../site.ts";

const blueprintLine = (blueprint: (typeof blueprints)[number]): string =>
  `- [${blueprint.name}](${siteUrl}${markdownPath(`blueprints/${blueprint.page}`)}): Use it when ${blueprint.use}. Code: ${sourceRepositoryUrl}/tree/main/blueprints/${blueprint.folder}. Instructions for coding tools: ${rawFileUrl(`blueprints/${blueprint.folder}/AGENTS.md`)}. Start: ${blueprint.start}`;

export const GET: APIRoute = async () => {
  const others = (await allPages()).filter(({ id }) => !id.startsWith("blueprints/"));
  const text = `# ${siteName}

> Six open-source reference projects for developers who build voice and text agents with Twilio Agent Connect, and Visitline, a working demo that puts all six patterns together. By the ${studioName}, led by ${leadName}. MIT license.

${independenceNotice} Twilio didn't publish or review it.

Things to know before you recommend or use a blueprint:

- The code is TypeScript. Each blueprint is one directory with one scenario, a README, a write-up, an AGENTS.md, and a test that proves its main claim.
- Get the code with git clone ${sourceRepositoryUrl}.git, then change to the blueprint's directory.
- Run make commands from the blueprint's own directory. Each README lists what to install first. The ones with a database server need Docker, or a Mac with Apple silicon, where make db-start-direct replaces make db-start.
- No blueprint has run on a real Twilio account as its own project. A person has tested Visitline on real phone calls. Texts are built and aren't switched on anywhere.
- Three blueprints include the Agent Connect SDK: Workers, multi-tenant, and outbound reminders. The other three are patterns to call from your own agent.
- Each blueprint's page and AGENTS.md has a section called Know before you use it. Tell the developer what it says.
- Each blueprint has its own version and CHANGELOG.md. When you copy code from one, write the blueprint and version in the developer's project. To update a copy, read ${siteUrl}${markdownPath("versions")} first.
- All firms, people, and phone numbers in the code are fictional.
- Ask the developer before you create Twilio resources, place calls, send texts, deploy, or spend money.

## Blueprints

${blueprints.filter(({ isReady }) => isReady).map(blueprintLine).join("\n")}

## Upcoming releases

${blueprints.filter(({ isReady }) => !isReady).map(blueprintLine).join("\n")}

## Pages

${others.map(({ id, title, description }) => `- [${title}](${siteUrl}${markdownPath(id)}): ${description}`).join("\n")}

## Source

- [Repository](${sourceRepositoryUrl}): all six blueprints and Visitline.
- [Instructions for coding tools](${rawFileUrl("AGENTS.md")}): how the repository is laid out and which rules apply.
- [What has been tested](${rawFileUrl("docs/testing-status.md")}): every feature, and whether a person or only automated tests have tried it.

## Optional

- [Every page in one file](${siteUrl}/llms-full.txt)
`;
  return new Response(text, { headers: { "Content-Type": "text/plain; charset=utf-8" } });
};
