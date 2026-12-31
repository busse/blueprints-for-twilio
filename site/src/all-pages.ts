// The site's pages in reading order, for the Markdown copies and the files for AI tools.

import { getCollection } from "astro:content";

import type { Page } from "./markdown.ts";
import { blueprints } from "./site.ts";

const order = [
  "index",
  "build-with-ai",
  "getting-started",
  "how-they-fit-together",
  "production",
  "blueprints",
  "demo-videos",
  ...blueprints.map(({ page }) => `blueprints/${page}`),
  "what-we-learned",
  "costs",
  "versions",
  "contributing",
  "license",
];

export const allPages = async (): Promise<Page[]> => {
  const entries = (await getCollection("docs")).filter(({ id }) => id !== "404");
  const missing = entries.filter(({ id }) => !order.includes(id));
  if (missing.length > 0) throw new Error(`Add these pages to the order in src/all-pages.ts: ${missing.map(({ id }) => id).join(", ")}`);
  return entries
    .toSorted((first, second) => order.indexOf(first.id) - order.indexOf(second.id))
    .map(({ id, body, data }) => ({ id, title: data.title, description: data.description ?? "", body: body ?? "" }));
};
