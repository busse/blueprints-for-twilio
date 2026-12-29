// Copied from test/console/accessibility.ts in Blueprints for Twilio.
// A small, dependency-free accessibility lint for server-rendered HTML. It
// checks what can be read from markup alone: the document language, one
// main landmark, one h1 and no skipped heading levels, a label for every
// form control, alt text on every image, text on every button and link,
// header cells with a scope, and unique ids. It does not check color
// contrast or keyboard behavior, which need a browser.

export type Finding = { rule: string; detail: string };

const attribute = (tag: string, name: string): string | null => {
  const match = new RegExp(`\\s${name}="([^"]*)"`, "i").exec(tag);
  return match ? (match[1] ?? "") : null;
};

const tagsOf = (html: string, name: string): string[] =>
  Array.from(html.matchAll(new RegExp(`<${name}\\b[^>]*>`, "gi")), (match) => match[0]);

const stripTags = (html: string): string => html.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();

export const lintHtml = (html: string): Finding[] => {
  const findings: Finding[] = [];
  const body = html.replace(/<head>[\s\S]*?<\/head>/i, "");

  const htmlTag = tagsOf(html, "html")[0];
  if (!htmlTag || !attribute(htmlTag, "lang")) findings.push({ rule: "document-language", detail: "<html> has no lang" });

  const mains = tagsOf(body, "main").length;
  if (mains !== 1) findings.push({ rule: "one-main", detail: `${mains} <main> elements` });

  const levels = Array.from(body.matchAll(/<h([1-6])\b/gi), (match) => Number(match[1]));
  if (levels.filter((level) => level === 1).length !== 1) {
    findings.push({ rule: "one-h1", detail: `${levels.filter((level) => level === 1).length} h1 elements` });
  }
  if (levels[0] !== undefined && levels[0] !== 1) findings.push({ rule: "heading-order", detail: `first heading is h${levels[0]}` });
  levels.forEach((level, index) => {
    const previous = levels[index - 1];
    if (previous !== undefined && level > previous + 1) {
      findings.push({ rule: "heading-order", detail: `h${previous} is followed by h${level}` });
    }
  });

  const labelled = new Set(tagsOf(body, "label").map((tag) => attribute(tag, "for")).filter((id): id is string => !!id));
  for (const name of ["input", "select", "textarea"]) {
    for (const tag of tagsOf(body, name)) {
      if (name === "input" && attribute(tag, "type") === "hidden") continue;
      const id = attribute(tag, "id");
      const named = attribute(tag, "aria-label") || attribute(tag, "aria-labelledby");
      if (!named && (!id || !labelled.has(id))) findings.push({ rule: "control-label", detail: tag });
    }
  }

  for (const tag of tagsOf(body, "img")) {
    if (attribute(tag, "alt") === null) findings.push({ rule: "image-alt", detail: tag });
  }

  for (const match of body.matchAll(/<button\b[^>]*>([\s\S]*?)<\/button>/gi)) {
    if (!stripTags(match[1] ?? "") && !attribute(match[0], "aria-label")) {
      findings.push({ rule: "button-name", detail: match[0].slice(0, 80) });
    }
  }
  for (const match of body.matchAll(/<a\b[^>]*>([\s\S]*?)<\/a>/gi)) {
    if (!stripTags(match[1] ?? "")) findings.push({ rule: "link-name", detail: match[0].slice(0, 80) });
  }

  for (const match of body.matchAll(/<thead>([\s\S]*?)<\/thead>/gi)) {
    for (const tag of tagsOf(match[1] ?? "", "th")) {
      if (!attribute(tag, "scope")) findings.push({ rule: "header-scope", detail: tag });
    }
  }

  const ids = Array.from(body.matchAll(/\sid="([^"]+)"/g), (match) => match[1]);
  const seen = new Set<string>();
  for (const id of ids) {
    if (id === undefined) continue;
    if (seen.has(id)) findings.push({ rule: "unique-id", detail: id });
    seen.add(id);
  }

  for (const tag of [...tagsOf(body, "section"), ...tagsOf(body, "nav")]) {
    const labelledBy = attribute(tag, "aria-labelledby");
    if (labelledBy && !seen.has(labelledBy)) findings.push({ rule: "label-target", detail: tag });
  }

  return findings;
};
