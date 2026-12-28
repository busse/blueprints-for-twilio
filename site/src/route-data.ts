// Adds what search engines, link previews, and AI tools read to each page's
// head: the Markdown copy, a sharing picture, and schema.org facts.

import { defineRouteMiddleware } from "@astrojs/starlight/route-data";

import { blueprintOf, folderUrl, leadName, leadUrl, markdownPath, siteName, siteUrl, sourceRepositoryUrl, studioName } from "./site.ts";

const studio = { "@type": "Organization", name: studioName, founder: { "@type": "Person", name: leadName, sameAs: leadUrl } };
const picture = `${siteUrl}/social-card.png`;
const film = {
  "@type": "VideoObject",
  name: "Blueprints for Twilio: what each one does, how they fit together, and how to use them",
  description: "What the six blueprints do, how they come together in Visitline, and how to run one.",
  thumbnailUrl: `${siteUrl}/film/blueprints-explainer-poster.jpg`,
  contentUrl: `${siteUrl}/film/blueprints-explainer.mp4`,
  uploadDate: "2026-12-28",
  duration: "PT1M44S",
};

export const onRequest = defineRouteMiddleware((context) => {
  const { head, entry, id } = context.locals.starlightRoute;
  if (entry.id === "404" || id === "404") return;
  const isHome = id === "" || id === "index";
  const pageId = isHome ? "" : id;
  const address = `${siteUrl}/${isHome ? "" : `${pageId}/`}`;
  const { title, description = "" } = entry.data;
  const blueprint = blueprintOf(pageId);
  const about = { name: title, headline: title, description, url: address, inLanguage: "en", license: "https://opensource.org/license/mit", author: studio, publisher: studio, image: picture };
  const facts = isHome
    ? [
        { "@type": "WebSite", name: siteName, url: address, description, publisher: studio },
        { "@type": "SoftwareSourceCode", ...about, codeRepository: sourceRepositoryUrl, programmingLanguage: "TypeScript" },
        film,
      ]
    : blueprint
      ? [
          { "@type": "TechArticle", ...about },
          { "@type": "SoftwareSourceCode", ...about, codeRepository: folderUrl(blueprint), programmingLanguage: "TypeScript", runtimePlatform: "Cloudflare Workers" },
        ]
      : [{ "@type": "TechArticle", ...about }];
  const type = head.find(({ attrs }) => attrs?.["property"] === "og:type");
  if (isHome && type?.attrs) type.attrs["content"] = "website";
  head.push(
    { tag: "link", attrs: { rel: "alternate", type: "text/markdown", title: `${title}, as Markdown`, href: `${siteUrl}${markdownPath(pageId)}` }, content: "" },
    { tag: "meta", attrs: { property: "og:image", content: picture }, content: "" },
    { tag: "meta", attrs: { property: "og:image:alt", content: "Blueprints for Twilio, by the Bussetech Software Studio" }, content: "" },
    { tag: "script", attrs: { type: "application/ld+json" }, content: JSON.stringify({ "@context": "https://schema.org", "@graph": facts }).replaceAll("<", "\\u003c") },
  );
});
