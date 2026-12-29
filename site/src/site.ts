// Facts about the site that its pages, its Markdown copies, and its files for
// AI tools share. The Astro configuration and the tests read them too.

export const siteUrl = "https://blueprints.chrisbusse.com";
export const sourceRepositoryUrl = "https://github.com/busse/blueprints-for-twilio";
export const siteName = "Blueprints for Twilio";
export const studioName = "Bussetech Software Studio";
export const leadName = "Chris Busse";
export const leadUrl = "https://www.linkedin.com/in/chrisbusse";
export const independenceNotice =
  "This project is independent and is not affiliated with or endorsed by Twilio.";

export type Blueprint = {
  /** The page under /blueprints/. */
  page: string;
  /** The directory under blueprints/ in the repository. */
  folder: string;
  name: string;
  use: string;
  start: string;
  isReady: boolean;
};

export const blueprints: Blueprint[] = [
  {
    page: "human-approval",
    folder: "human-approval-over-a2h",
    name: "Human approval",
    use: "a request outside your rules needs a person's decision, signed with a passkey",
    start: "make setup, make db-start, make dev, then make conversation in a second terminal. Then run make browser-demo to approve the request with a virtual passkey, which needs Chrome or Chromium. No Twilio account needed.",
    isReady: true,
  },
  {
    page: "multi-tenant-agent-connect",
    folder: "multi-tenant-agent-connect",
    name: "Multi-tenant Twilio Agent Connect",
    use: "one deployment answers texts for several businesses that share a Twilio account, and their records and memory have to stay apart",
    start: "If each business has its own Twilio account and you run Node.js, start with the SDK's TACServer instead. Otherwise, run make setup, make db-start, make dev, then make conversation in a second terminal. No Twilio account needed.",
    isReady: true,
  },
  {
    page: "per-conversation-receipts",
    folder: "per-conversation-receipts",
    name: "Per-conversation receipts",
    use: "you need to know what each conversation and each result costs",
    start: "make setup, then make conversation. No Twilio account and no database server needed. It isn't connected to a live agent yet.",
    isReady: true,
  },
  {
    page: "agent-connect-on-cloudflare-workers",
    folder: "agent-connect-on-workers",
    name: "Twilio Agent Connect on Cloudflare Workers",
    use: "you want Agent Connect to answer texts and calls on Cloudflare Workers",
    start: "make setup-environment. Set section 1 of .env, and accept the AI/ML Features Addendum in the Twilio Console. Run make dev, then make tunnel in a second terminal. In a third, run make setup-twilio DOMAIN=<tunnel host>, then make update-webhooks. Restart make dev, then call the number. Needs a Twilio account.",
    isReady: true,
  },
  {
    page: "outbound-reminders-and-rescheduling",
    folder: "outbound-reminders",
    name: "Outbound reminders and rescheduling",
    use: "the agent calls the customer first, within consent and calling hours",
    start: "make setup, make db-start, make dev, then make conversation in a second terminal. No Twilio account needed.",
    isReady: false,
  },
  {
    page: "supervision-loop",
    folder: "supervision-loop",
    name: "Supervision loop",
    use: "a supervisor's ruling on a mistake has to become a limit the agent follows",
    start: "make setup, make db-start, make dev, then make conversation in a second terminal. Then run make operator-results, rule on the flag at http://localhost:8794, and run make conversation again to see the change. The README has the sign-in. No Twilio account needed.",
    isReady: false,
  },
];

export const folderUrl = (blueprint: Blueprint): string =>
  `${sourceRepositoryUrl}/tree/main/blueprints/${blueprint.folder}`;

/** A file in the repository as plain text, which an AI tool can read without rendering a page. */
export const rawFileUrl = (path: string): string =>
  `${sourceRepositoryUrl.replace("https://github.com/", "https://raw.githubusercontent.com/")}/main/${path}`;

/** Where a page's Markdown copy is. The home page's id is empty or "index". */
export const markdownPath = (pageId: string): string => `/${pageId === "" ? "index" : pageId}.md`;

export const blueprintOf = (pageId: string): Blueprint | undefined =>
  blueprints.find(({ page }) => pageId === `blueprints/${page}`);

const askFirst =
  "Ask me before you create anything in my Twilio account, spend money, or change my own project.";

/** The words a developer hands to an AI tool from a page. A person stays in charge of cost and changes. */
export const promptFor = (pageId: string): string => {
  if (pageId === "build-with-ai") return choosingPrompt;
  const blueprint = blueprintOf(pageId);
  const page = `${siteUrl}${markdownPath(pageId)}`;
  return blueprint === undefined
    ? `Read ${page} so I can ask you questions about it.`
    : `I want to use the "${blueprint.name}" blueprint for Twilio Agent Connect. Read ${page}, then ${rawFileUrl(`blueprints/${blueprint.folder}/AGENTS.md`)} and the README beside it. Tell me what it does, what has and hasn't been tested on a real Twilio account, and what I need to run it. Then help me run it on my computer with its fictional data. ${askFirst}`;
};

/** For a developer who hasn't picked a blueprint yet. The home page and the Build with AI page show it word for word. */
export const choosingPrompt = `I'm building an AI agent with Twilio Agent Connect. Read ${siteUrl}/llms.txt. Ask me what my agent needs to do, then tell me which blueprint fits and why, and what hasn't been tested yet. When I've picked one, help me run it on my computer with its fictional data. ${askFirst}`;
