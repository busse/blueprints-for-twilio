// Turns a page's source into Markdown that reads well on its own: absolute
// links that lead to other Markdown copies, pictures as their descriptions,
// and the few HTML elements the pages use as plain text.

import { independenceNotice, markdownPath, siteUrl } from "./site.ts";

export type Page = { id: string; title: string; description: string; body: string };

const layoutTags = /<\/?(?:article|aside|details|div|ol|p|span)\b[^>]*>/g;

const absolute = (target: string): string => {
  const [path = "", fragment] = target.split("#");
  const withFragment = (url: string): string => (fragment === undefined ? url : `${url}#${fragment}`);
  if (!path.startsWith("/")) return target;
  const id = path.replace(/^\/|\/$/g, "");
  return withFragment(path.endsWith("/") ? `${siteUrl}${markdownPath(id)}` : `${siteUrl}${path}`);
};

const convertProse = (text: string): string =>
  text
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "Picture: $1")
    .replace(/<video\b[^>]*aria-label="([^"]*)"[^>]*>[\s\S]*?<source src="([^"]*)"[\s\S]*?<\/video>/g, "Film: [$1]($2)")
    .replace(/<h([234])\b[^>]*>([\s\S]*?)<\/h\1>/g, (_match, level: string, words: string) => `\n${"#".repeat(Number(level))} ${words}\n`)
    .replace(/<summary>([\s\S]*?)<\/summary>/g, "\n## $1\n")
    .replace(/<a\b[^>]*?href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/g, "[$2]($1)")
    .replace(/<strong>([\s\S]*?)<\/strong>/g, "**$1**")
    .replace(/<li>([\s\S]*?)<\/li>/g, "1. $1")
    .replace(/<code>([\s\S]*?)<\/code>/g, "`$1`")
    .replace(/<\/p>/g, "\n\n")
    .replace(/<\/span>\s*/g, ". ")
    .replace(layoutTags, "")
    .replace(/\]\(([^)\s]+)\)/g, (_match, target: string) => `](${absolute(target)})`);

/** Leaves fenced code and inline code exactly as written. */
export const convertBody = (body: string): string =>
  body
    .split(/(^```[\s\S]*?^```$)/m)
    .map((part) =>
      part.startsWith("```")
        ? part.replace(/^```(\w+) wrap$/m, "```$1")
        : part
            .split(/(`[^`\n]+`)/)
            .map((piece, index) => (index % 2 === 1 ? `\u0000${index}\u0000` : piece))
            .join("")
            .replace(/[\s\S]*/, (prose) => {
              const codes = part.split(/(`[^`\n]+`)/);
              return convertProse(prose).replace(/\u0000(\d+)\u0000/g, (_match, index: string) => codes[Number(index)] ?? "");
            }),
    )
    .join("")
    .replace(/[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

export const pageMarkdown = (page: Page): string => {
  const id = page.id === "index" ? "" : page.id;
  return [
    `# ${page.title}`,
    `> ${page.description}`,
    `Page: ${siteUrl}/${id === "" ? "" : `${id}/`}\nAll pages for AI tools: ${siteUrl}/llms.txt\n${independenceNotice}`,
    convertBody(page.body),
  ].join("\n\n") + "\n";
};
