// Astro and Starlight configuration for the Blueprints for Twilio
// documentation site. The site builds to plain static files in dist/, which
// .github/workflows/pages.yml deploys with GitHub Pages from the public
// repository. No analytics, external fonts, or third-party scripts are added.
// Search comes from Pagefind, which Starlight builds into dist/.

import starlight from "@astrojs/starlight";
import { defineConfig } from "astro/config";

import { siteUrl, sourceRepositoryUrl } from "./src/site.ts";

export const blueprintPages = [
  "blueprints/multi-tenant-agent-connect",
  "blueprints/outbound-reminders-and-rescheduling",
  "blueprints/human-approval",
  "blueprints/supervision-loop",
  "blueprints/per-conversation-receipts",
  "blueprints/agent-connect-on-cloudflare-workers",
];

export default defineConfig({
  site: siteUrl,
  // Every page is a directory with an index.html, so links end with a slash.
  trailingSlash: "always",
  build: { format: "directory" },
  // The npm scripts set ASTRO_TELEMETRY_DISABLED=1, so the toolkit sends no
  // usage data while it builds.
  integrations: [
    starlight({
      // The footer carries the full non-affiliation notice and the trademark
      // rights notice on every page. The header sets "for Twilio" smaller
      // than the project's own word, as Twilio's trademark guidelines ask.
      title: "Blueprints for Twilio",
      description:
        "An independent project, unaffiliated with Twilio. Six blueprints for building agents with Twilio Agent Connect, and the working demo that uses them.",
      favicon: "/favicon.svg",
      social: [{ icon: "github", label: "Source on GitHub", href: sourceRepositoryUrl }],
      credits: false,
      lastUpdated: false,
      customCss: ["./src/styles/theme.css"],
      components: {
        Footer: "./src/components/Footer.astro",
        PageTitle: "./src/components/PageTitle.astro",
        PageSidebar: "./src/components/PageSidebar.astro",
        SiteTitle: "./src/components/SiteTitle.astro",
      },
      routeMiddleware: "./src/route-data.ts",
      sidebar: [
        {
          label: "Start here",
          items: [
            { label: "Overview", link: "/" },
            "build-with-ai",
            "getting-started",
            "how-they-fit-together",
          ],
        },
        {
          label: "Blueprints",
          items: [{ label: "All blueprints", link: "/blueprints/" }, ...blueprintPages],
        },
        {
          label: "Reference",
          items: ["what-we-learned", "costs", "versions"],
        },
        {
          label: "Project",
          items: ["contributing", "license"],
        },
      ],
    }),
  ],
});
