// The shared visual language for every diagram in the repository. Each
// diagram is plain SVG built from these few shapes, so a Twilio product, the
// developer's own code, a database, a person, and a firm boundary look the
// same on every page. Colors come from the documentation site's own palette,
// with a light and a dark set chosen by prefers-color-scheme, and never from
// Twilio's brand.

/** What a box stands for. Each kind has its own shape as well as its own color. */
export type NodeKind = "person" | "twilio" | "code" | "database" | "external";

export type Point = readonly [number, number];

export const FONT = `system-ui, -apple-system, "Segoe UI", Roboto, sans-serif`;
export const TITLE_SIZE = 15;
export const LINE_SIZE = 13.5;
export const LINE_HEIGHT = 18;

/** The light and dark tokens. Each name is a CSS class suffix in the style block. */
const LIGHT = {
  background: "#ffffff",
  ink: "#0f1c1b",
  muted: "#46605c",
  line: "#5b6f6c",
  codeFill: "#e6f4f1",
  codeStroke: "#137469",
  twilioFill: "#eaf0fa",
  twilioStroke: "#35598f",
  databaseFill: "#f1edf9",
  databaseStroke: "#5b4a9e",
  personFill: "#e8f5ec",
  personStroke: "#1d6b3a",
  externalFill: "#f4f5f5",
  externalStroke: "#6f7b7a",
  boundary: "#8a5a00",
  boundaryFill: "#fdf8ec",
  region: "#8fa19e",
  accent: "#0b4a43",
  stepFill: "#137469",
  stepInk: "#ffffff",
  noteFill: "#f4f8f7",
  warnFill: "#fbf1dc",
  off: "#8a5a00",
  series: ["#5b4a9e", "#137469", "#35598f", "#8a5a00", "#1d6b3a", "#6f7b7a"],
};

const DARK: typeof LIGHT = {
  background: "#17181c",
  ink: "#f2f5f4",
  muted: "#b4c6c2",
  line: "#9db3af",
  codeFill: "#152624",
  codeStroke: "#2f9e90",
  twilioFill: "#182a3d",
  twilioStroke: "#86a9dc",
  databaseFill: "#23202f",
  databaseStroke: "#a99be3",
  personFill: "#13281b",
  personStroke: "#8fd6a8",
  externalFill: "#202326",
  externalStroke: "#9aa5a4",
  boundary: "#f0cf86",
  boundaryFill: "#211c12",
  region: "#5f7370",
  accent: "#a9e2d9",
  stepFill: "#2f9e90",
  stepInk: "#0f1c1b",
  noteFill: "#1c2b2a",
  warnFill: "#2b2414",
  off: "#f0cf86",
  series: ["#a99be3", "#2f9e90", "#86a9dc", "#f0cf86", "#8fd6a8", "#9aa5a4"],
};

const rules = (tokens: typeof LIGHT): string =>
  [
    `.bg { fill: ${tokens.background}; }`,
    `.ink { fill: ${tokens.ink}; }`,
    `.muted { fill: ${tokens.muted}; }`,
    `.accent { fill: ${tokens.accent}; }`,
    `.halo { stroke: ${tokens.background}; }`,
    `.line { stroke: ${tokens.line}; fill: none; }`,
    `.head { fill: ${tokens.line}; }`,
    `.off { stroke: ${tokens.off}; fill: none; }`,
    `.head-off { fill: ${tokens.off}; }`,
    `.off-text { fill: ${tokens.off}; }`,
    `.code { fill: ${tokens.codeFill}; stroke: ${tokens.codeStroke}; }`,
    `.twilio { fill: ${tokens.twilioFill}; stroke: ${tokens.twilioStroke}; }`,
    `.database { fill: ${tokens.databaseFill}; stroke: ${tokens.databaseStroke}; }`,
    `.person { fill: ${tokens.personFill}; stroke: ${tokens.personStroke}; }`,
    `.person-glyph { fill: ${tokens.personStroke}; }`,
    `.external { fill: ${tokens.externalFill}; stroke: ${tokens.externalStroke}; }`,
    `.boundary { fill: ${tokens.boundaryFill}; stroke: ${tokens.boundary}; }`,
    `.boundary-text { fill: ${tokens.boundary}; }`,
    `.region { fill: none; stroke: ${tokens.region}; }`,
    `.step { fill: ${tokens.stepFill}; }`,
    `.step-text { fill: ${tokens.stepInk}; }`,
    `.note { fill: ${tokens.noteFill}; stroke: ${tokens.region}; }`,
    `.warn { fill: ${tokens.warnFill}; stroke: ${tokens.boundary}; }`,
    `.lifeline { stroke: ${tokens.region}; }`,
    `.on-series { fill: ${tokens.background}; }`,
    ...tokens.series.map((color, index) => `.series-${index + 1} { fill: ${color}; }`),
  ].join("\n    ");

const STYLE = `<style>
    text { font-family: ${FONT}; }
    .t { font-size: ${TITLE_SIZE}px; font-weight: 600; }
    .s { font-size: ${LINE_SIZE}px; }
    .small { font-size: 12.5px; }
    .halo { stroke-width: 5px; paint-order: stroke; stroke-linejoin: round; }
    .line, .off { stroke-width: 1.6; }
    .code, .twilio, .database, .person, .external { stroke-width: 1.6; }
    .boundary { stroke-width: 2; stroke-dasharray: 8 5; }
    .region { stroke-width: 1.2; stroke-dasharray: 5 4; }
    .off { stroke-dasharray: 6 4; }
    .external { stroke-dasharray: 4 3; }
    .lifeline { stroke-width: 1; stroke-dasharray: 3 4; }
    ${rules(LIGHT)}
    @media (prefers-color-scheme: dark) {
    ${rules(DARK)}
    }
  </style>`;

/** Escapes text for an SVG text node or attribute. */
export const escapeText = (text: string): string =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const round = (value: number): string => String(Math.round(value * 10) / 10);

export type TextOptions = {
  anchor?: "start" | "middle" | "end";
  className?: string;
  halo?: boolean;
};

/** One line of text. The class picks the size and color, such as "s muted". */
export const text = (x: number, y: number, content: string, options: TextOptions = {}): string => {
  const anchor = options.anchor ?? "start";
  const classes = [options.className ?? "s ink", options.halo === true ? "halo" : ""].filter(Boolean).join(" ");
  return `<text x="${round(x)}" y="${round(y)}" text-anchor="${anchor}" class="${classes}">${escapeText(content)}</text>`;
};

/** Several lines of text, the first at y, each LINE_HEIGHT below the last. */
export const textLines = (x: number, y: number, lines: readonly string[], options: TextOptions = {}): string =>
  lines.map((line, index) => text(x, y + index * LINE_HEIGHT, line, options)).join("\n  ");

export type NodeSpec = {
  kind: NodeKind;
  x: number;
  y: number;
  width: number;
  height: number;
  /** One line, or several bold lines for a long name. */
  title: string | readonly string[];
  lines?: readonly string[];
};

const chamfered = (x: number, y: number, width: number, height: number, cut: number): string =>
  `M${round(x + cut)},${round(y)} H${round(x + width - cut)} L${round(x + width)},${round(y + cut)} V${round(y + height - cut)} ` +
  `L${round(x + width - cut)},${round(y + height)} H${round(x + cut)} L${round(x)},${round(y + height - cut)} V${round(y + cut)} Z`;

const personGlyph = (centerX: number, centerY: number, scale = 1): string =>
  `<circle class="person-glyph" cx="${round(centerX)}" cy="${round(centerY - 6 * scale)}" r="${round(4.5 * scale)}"/>` +
  `<path class="person-glyph" d="M${round(centerX - 8 * scale)},${round(centerY + 9 * scale)} ` +
  `a${round(8 * scale)},${round(8 * scale)} 0 0 1 ${round(16 * scale)},0 Z"/>`;

/** The outline of a node, by kind. */
export const nodeShape = (kind: NodeKind, x: number, y: number, width: number, height: number): string => {
  switch (kind) {
    case "twilio":
      return `<path class="twilio" d="${chamfered(x, y, width, height, 9)}"/>`;
    case "code":
      return `<rect class="code" x="${round(x)}" y="${round(y)}" width="${round(width)}" height="${round(height)}" rx="6"/>`;
    case "external":
      return `<rect class="external" x="${round(x)}" y="${round(y)}" width="${round(width)}" height="${round(height)}" rx="6"/>`;
    case "person":
      return (
        `<rect class="person" x="${round(x)}" y="${round(y)}" width="${round(width)}" height="${round(height)}" rx="${round(Math.min(height / 2, 24))}"/>` +
        (width < 150 && height > 64 ? personGlyph(x + width / 2, y + 20, 0.8) : personGlyph(x + 20, y + height / 2))
      );
    case "database": {
      const lip = 7;
      return (
        `<path class="database" d="M${round(x)},${round(y + lip)} V${round(y + height - lip)} ` +
        `A${round(width / 2)},${lip} 0 0 0 ${round(x + width)},${round(y + height - lip)} V${round(y + lip)} ` +
        `A${round(width / 2)},${lip} 0 0 0 ${round(x)},${round(y + lip)} Z"/>` +
        `<path class="database" d="M${round(x)},${round(y + lip)} A${round(width / 2)},${lip} 0 0 0 ${round(x + width)},${round(y + lip)}"/>`
      );
    }
  }
};

/** A labeled node: its shape, a bold title, and optional lines under it, centered. */
export const node = (spec: NodeSpec): string => {
  const lines = spec.lines ?? [];
  const titleLines = typeof spec.title === "string" ? [spec.title] : spec.title;
  const textHeight = 16 + (titleLines.length - 1 + lines.length) * LINE_HEIGHT;
  const topOffset = spec.kind === "database" ? 5 : 0;
  const glyphAbove = spec.kind === "person" && spec.width < 150 && spec.height > 64;
  const glyphRoom = spec.kind === "person" && !glyphAbove ? 14 : 0;
  const centerX = spec.x + spec.width / 2 + glyphRoom;
  const firstBaseline = spec.y + topOffset + (glyphAbove ? 18 : 0) + (spec.height - topOffset - (glyphAbove ? 18 : 0) - textHeight) / 2 + 13;
  const linesBaseline = firstBaseline + titleLines.length * LINE_HEIGHT + 1;
  return [
    nodeShape(spec.kind, spec.x, spec.y, spec.width, spec.height),
    textLines(centerX, firstBaseline, titleLines, { anchor: "middle", className: "t ink" }),
    lines.length > 0 ? textLines(centerX, linesBaseline, lines, { anchor: "middle", className: "s muted" }) : "",
  ]
    .filter(Boolean)
    .join("\n  ");
};

export type RegionSpec = {
  x: number;
  y: number;
  width: number;
  height: number;
  label: string;
  /** A tenant boundary is drawn heavier, in the boundary color, with a tinted fill. */
  kind?: "platform" | "tenant";
  labelAnchor?: "start" | "end";
};

/** A dashed region: a platform such as Twilio, or a firm boundary. */
export const region = (spec: RegionSpec): string => {
  const isTenant = spec.kind === "tenant";
  const anchor = spec.labelAnchor ?? "start";
  const labelX = anchor === "start" ? spec.x + 12 : spec.x + spec.width - 12;
  return [
    `<rect class="${isTenant ? "boundary" : "region"}" x="${round(spec.x)}" y="${round(spec.y)}" width="${round(spec.width)}" height="${round(spec.height)}" rx="10"/>`,
    text(labelX, spec.y + 19, spec.label, { anchor, className: isTenant ? "s boundary-text t" : "small muted t" }),
  ].join("\n  ");
};

export type ArrowSpec = {
  points: readonly Point[];
  label?: string | readonly string[];
  labelAt?: Point;
  labelAnchor?: "start" | "middle" | "end";
  /** "off" is a path that is built and switched off, or hasn't run. */
  style?: "solid" | "off";
  both?: boolean;
};

/** A polyline with an arrowhead at its end, and at its start when both is set. */
export const arrow = (spec: ArrowSpec): string => {
  const isOff = spec.style === "off";
  const marker = isOff ? "head-off" : "head";
  const path = spec.points.map(([x, y], index) => `${index === 0 ? "M" : "L"}${round(x)},${round(y)}`).join(" ");
  const parts = [
    `<path class="${isOff ? "off" : "line"}" d="${path}" marker-end="url(#${marker})"${spec.both === true ? ` marker-start="url(#${marker})"` : ""}/>`,
  ];
  if (spec.label !== undefined && spec.labelAt !== undefined) {
    const lines = typeof spec.label === "string" ? [spec.label] : spec.label;
    parts.push(
      textLines(spec.labelAt[0], spec.labelAt[1], lines, {
        anchor: spec.labelAnchor ?? "middle",
        className: isOff ? "s off-text" : "s ink",
        halo: true,
      }),
    );
  }
  return parts.join("\n  ");
};

/** A numbered circle that marks the order of a step. */
export const step = (number: number, x: number, y: number): string =>
  `<circle class="step" cx="${round(x)}" cy="${round(y)}" r="11"/>` +
  text(x, y + 4.5, String(number), { anchor: "middle", className: "small t step-text" });

/** A note box with lines of text, left-aligned. */
export const note = (x: number, y: number, width: number, lines: readonly string[], tone: "note" | "warn" = "note"): string =>
  [
    `<rect class="${tone}" x="${round(x)}" y="${round(y)}" width="${round(width)}" height="${round(lines.length * LINE_HEIGHT + 12)}" rx="6"/>`,
    textLines(x + 10, y + 19, lines, { className: "s ink" }),
  ].join("\n  ");

export type LegendItem = NodeKind | "tenant" | "off";

const LEGEND_LABELS: Record<LegendItem, string> = {
  person: "Person",
  twilio: "Twilio product",
  code: "Our code",
  database: "Database",
  external: "Other service",
  tenant: "Firm boundary",
  off: "Built, not live",
};

/** A legend: a small sample of each shape and its name, wrapped to a new row past maxWidth. */
export const legend = (
  x: number,
  startY: number,
  items: readonly LegendItem[],
  labels: Partial<Record<LegendItem, string>> = {},
  maxWidth = 10_000,
): string => {
  let cursor = x;
  let y = startY;
  const parts: string[] = [];
  for (const item of items) {
    const label = labels[item] ?? LEGEND_LABELS[item];
    if (cursor > x && cursor + 33 + label.length * 7 > x + maxWidth) {
      cursor = x;
      y += 26;
    }
    if (item === "tenant") {
      parts.push(`<rect class="boundary" x="${round(cursor)}" y="${round(y - 11)}" width="26" height="16" rx="4"/>`);
    } else if (item === "off") {
      parts.push(`<path class="off" d="M${round(cursor)},${round(y - 3)} H${round(cursor + 26)}"/>`);
    } else if (item === "person") {
      parts.push(`<rect class="person" x="${round(cursor)}" y="${round(y - 11)}" width="26" height="16" rx="8"/>`);
    } else {
      parts.push(nodeShape(item, cursor, y - 12, 26, 18));
    }
    parts.push(text(cursor + 33, y + 2, label, { className: "small ink" }));
    cursor += 33 + label.length * 7 + 22;
  }
  return parts.join("\n  ");
};

export type DocumentSpec = {
  id: string;
  width: number;
  height: number;
  title: string;
  description: string;
  body: readonly string[];
};

/** The whole SVG file: role, title, description, styles, markers, and a background. */
export const svgDocument = (spec: DocumentSpec): string =>
  [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${spec.width} ${spec.height}" width="${spec.width}" height="${spec.height}" role="img" aria-labelledby="${spec.id}-title ${spec.id}-desc">`,
    `  <title id="${spec.id}-title">${escapeText(spec.title)}</title>`,
    `  <desc id="${spec.id}-desc">${escapeText(spec.description)}</desc>`,
    `  ${STYLE}`,
    `  <defs>`,
    `    <marker id="head" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path class="head" d="M0,0 L10,5 L0,10 z"/></marker>`,
    `    <marker id="head-off" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path class="head-off" d="M0,0 L10,5 L0,10 z"/></marker>`,
    `  </defs>`,
    `  <rect class="bg" x="0" y="0" width="${spec.width}" height="${spec.height}" rx="12"/>`,
    ...spec.body.map((part) => `  ${part}`),
    `</svg>`,
    ``,
  ].join("\n");
