// A Markdown copy of every page, at the page's address with .md at the end.

import type { APIRoute, GetStaticPaths } from "astro";

import { allPages } from "../all-pages.ts";
import { pageMarkdown, type Page } from "../markdown.ts";

export const getStaticPaths = (async () =>
  (await allPages()).map((page) => ({ params: { page: page.id }, props: { page } }))) satisfies GetStaticPaths;

export const GET: APIRoute<{ page: Page }> = ({ props }) =>
  new Response(pageMarkdown(props.page), { headers: { "Content-Type": "text/markdown; charset=utf-8" } });
