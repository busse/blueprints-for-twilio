// Adds what search engines, link previews, and AI tools read to each page's
// head: the Markdown copy, a sharing picture, and schema.org facts.

import { defineRouteMiddleware } from "@astrojs/starlight/route-data";

import { blueprintOf, folderUrl, leadName, leadUrl, markdownPath, siteName, siteUrl, sourceRepositoryUrl, studioName } from "./site.ts";

const studio = { "@type": "Organization", name: studioName, founder: { "@type": "Person", name: leadName, sameAs: leadUrl } };
const picture = `${siteUrl}/link-preview.png`;
/** The films on blueprint pages, by the page's id. */
const blueprintFilms: Record<string, object> = {
  "blueprints/human-approval": {
    "@type": "VideoObject",
    name: "Human approval: your agent asks, a person decides",
    description: "A customer asks for a visit outside the rules. The assistant asks a supervisor, who approves it with a passkey.",
    thumbnailUrl: `${siteUrl}/film/human-approval-poster.jpg`,
    contentUrl: `${siteUrl}/film/human-approval.mp4`,
    uploadDate: "2026-12-31",
    duration: "PT1M30S",
  },
  "blueprints/supervision-loop": {
    "@type": "VideoObject",
    name: "The supervision loop: correct your AI agent once",
    description: "A supervisor corrects an assistant that booked a time the roofer couldn't come, and the next conversation offers only times that fit.",
    thumbnailUrl: `${siteUrl}/film/supervision-loop-poster.jpg`,
    contentUrl: `${siteUrl}/film/supervision-loop.mp4`,
    uploadDate: "2026-12-30",
    duration: "PT1M34S",
  },
};
const overviewFilm = {
  "@type": "VideoObject",
  name: "Blueprints for Twilio: what each one does, how they fit together, and how to use them",
  description: "What the six blueprints do, how Visitline uses all six, and how to run one.",
  thumbnailUrl: `${siteUrl}/film/blueprints-explainer-poster.jpg`,
  contentUrl: `${siteUrl}/film/blueprints-explainer.mp4`,
  uploadDate: "2026-12-29",
  duration: "PT1M58S",
};

export const onRequest = defineRouteMiddleware((context) => {
  const { head, entry, id } = context.locals.starlightRoute;
  if (entry.id === "404" || id === "404") return;
  const isHome = id === "" || id === "index";
  const pageId = isHome ? "" : id;
  const address = `${siteUrl}/${isHome ? "" : `${pageId}/`}`;
  const { title, description = "" } = entry.data;
  const blueprint = blueprintOf(pageId);
  const pageFilm = blueprintFilms[pageId];
  const about = { name: title, headline: title, description, url: address, inLanguage: "en", license: "https://opensource.org/license/mit", author: studio, publisher: studio, image: picture };
  const facts = isHome
    ? [
        { "@type": "WebSite", name: siteName, url: address, description, publisher: studio },
        { "@type": "SoftwareSourceCode", ...about, codeRepository: sourceRepositoryUrl, programmingLanguage: "TypeScript" },
        overviewFilm,
      ]
    : blueprint
      ? [
          { "@type": "TechArticle", ...about },
          { "@type": "SoftwareSourceCode", ...about, codeRepository: folderUrl(blueprint), programmingLanguage: "TypeScript", runtimePlatform: "Cloudflare Workers" },
          ...(pageFilm ? [pageFilm] : []),
        ]
      : pageId === "demo-videos"
        ? [{ "@type": "CollectionPage", ...about }, overviewFilm, ...Object.values(blueprintFilms)]
        : [{ "@type": "TechArticle", ...about }];
  const type = head.find(({ attrs }) => attrs?.["property"] === "og:type");
  if (isHome && type?.attrs) type.attrs["content"] = "website";
  // A shared link shows this title without the site around it.
  const sharedTitle = head.find(({ attrs }) => attrs?.["property"] === "og:title");
  if (!isHome && sharedTitle?.attrs) sharedTitle.attrs["content"] = `${title}, from ${siteName}`;
  head.push(
    { tag: "link", attrs: { rel: "alternate", type: "text/markdown", title: `${title}, as Markdown`, href: `${siteUrl}${markdownPath(pageId)}` }, content: "" },
    { tag: "meta", attrs: { property: "og:image", content: picture }, content: "" },
    { tag: "meta", attrs: { property: "og:image:type", content: "image/png" }, content: "" },
    { tag: "meta", attrs: { property: "og:image:width", content: "1200" }, content: "" },
    { tag: "meta", attrs: { property: "og:image:height", content: "630" }, content: "" },
    { tag: "meta", attrs: { property: "og:image:alt", content: "Your AI agent can answer the phone. What comes next? Blueprints for Twilio, by the Bussetech Software Studio." }, content: "" },
    { tag: "script", attrs: { type: "application/ld+json" }, content: JSON.stringify({ "@context": "https://schema.org", "@graph": facts }).replaceAll("<", "\\u003c") },
  );
});
