// Every page's Markdown copy in one file, for a tool that reads one address.

import type { APIRoute } from "astro";

import { allPages } from "../all-pages.ts";
import { pageMarkdown } from "../markdown.ts";

export const GET: APIRoute = async () =>
  new Response((await allPages()).map(pageMarkdown).join("\n---\n\n"), {
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
