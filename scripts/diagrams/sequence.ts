// A small sequence-diagram layout: participants across the top, one row per
// step down the page, and an optional time column on the left for the
// timings a step happens at. It draws with the shapes in svg.ts, so a
// sequence uses the same visual language as every other diagram.

import { LINE_HEIGHT, type LegendItem, type NodeKind, arrow, legend, node, text, textLines } from "./svg";

export type Participant = {
  id: string;
  kind: NodeKind;
  title: string | readonly string[];
  lines?: readonly string[];
};

export type SequenceStep =
  | { type: "message"; from: string; to: string; label: string | readonly string[]; style?: "solid" | "off"; time?: string }
  | { type: "self"; at: string; label: string | readonly string[]; time?: string }
  | { type: "note"; from: string; to: string; lines: readonly string[]; tone?: "note" | "warn"; time?: string }
  | { type: "section"; label: string };

export type SequenceSpec = {
  width: number;
  participants: readonly Participant[];
  steps: readonly SequenceStep[];
  /** Width of the time column on the left, or 0 for none. */
  timeColumn?: number;
  legend?: readonly LegendItem[];
  legendLabels?: Partial<Record<LegendItem, string>>;
  headerHeight?: number;
  top?: number;
};

export type SequenceLayout = { body: string[]; height: number };

const lineCount = (label: string | readonly string[]): number => (typeof label === "string" ? 1 : label.length);
const asLines = (label: string | readonly string[]): readonly string[] => (typeof label === "string" ? [label] : label);

/** Lays out a sequence and returns the SVG parts and the height it needs. */
export const layoutSequence = (spec: SequenceSpec): SequenceLayout => {
  const timeColumn = spec.timeColumn ?? 0;
  const margin = 16;
  const top = spec.top ?? 16;
  const headerHeight = spec.headerHeight ?? 58;
  const usable = spec.width - margin * 2 - timeColumn;
  const columnWidth = usable / spec.participants.length;
  const centers = new Map(spec.participants.map((participant, index) => [participant.id, margin + timeColumn + columnWidth * (index + 0.5)]));
  const centerOf = (id: string): number => {
    const center = centers.get(id);
    if (center === undefined) throw new Error(`No participant ${id}`);
    return center;
  };

  const body: string[] = [];
  const boxWidth = Math.min(columnWidth - 10, 170);
  spec.participants.forEach((participant) => {
    body.push(
      node({
        kind: participant.kind,
        x: centerOf(participant.id) - boxWidth / 2,
        y: top,
        width: boxWidth,
        height: headerHeight,
        title: participant.title,
        lines: participant.lines ?? [],
      }),
    );
  });

  let y = top + headerHeight + 26;
  const rows: string[] = [];
  for (const sequenceStep of spec.steps) {
    if (sequenceStep.type === "section") {
      y += 6;
      rows.push(`<path class="region" d="M${margin + timeColumn},${y} H${spec.width - margin}"/>`);
      rows.push(text(margin + timeColumn + 4, y - 7, sequenceStep.label, { className: "small t accent", halo: true }));
      y += 26;
      continue;
    }
    if (sequenceStep.time !== undefined) {
      rows.push(text(margin + timeColumn - 10, y + 4, sequenceStep.time, { anchor: "end", className: "small t accent" }));
    }
    if (sequenceStep.type === "message") {
      const lines = lineCount(sequenceStep.label);
      const fromX = centerOf(sequenceStep.from);
      const toX = centerOf(sequenceStep.to);
      const labelTop = y;
      const arrowY = labelTop + (lines - 1) * LINE_HEIGHT + 9;
      const direction = toX > fromX ? 1 : -1;
      rows.push(
        arrow({
          points: [
            [fromX, arrowY],
            [toX - direction * 3, arrowY],
          ],
          style: sequenceStep.style ?? "solid",
        }),
      );
      rows.push(
        textLines((fromX + toX) / 2, labelTop, asLines(sequenceStep.label), {
          anchor: "middle",
          className: sequenceStep.style === "off" ? "s off-text" : "s ink",
          halo: true,
        }),
      );
      y = arrowY + 24;
    } else if (sequenceStep.type === "self") {
      const x = centerOf(sequenceStep.at);
      const lines = asLines(sequenceStep.label);
      rows.push(
        arrow({
          points: [
            [x, y - 4],
            [x + 22, y - 4],
            [x + 22, y + 10 + (lines.length - 1) * LINE_HEIGHT],
            [x + 3, y + 10 + (lines.length - 1) * LINE_HEIGHT],
          ],
        }),
      );
      rows.push(textLines(x + 30, y + 4, lines, { className: "s ink", halo: true }));
      y += 22 + (lines.length - 1) * LINE_HEIGHT + 14;
    } else {
      const spanLeft = Math.min(centerOf(sequenceStep.from), centerOf(sequenceStep.to)) - boxWidth / 2 + 6;
      const spanRight = Math.max(centerOf(sequenceStep.from), centerOf(sequenceStep.to)) + boxWidth / 2 - 6;
      const textWidth = Math.max(...sequenceStep.lines.map((line) => line.length)) * 7.4 + 24;
      const middle = (spanLeft + spanRight) / 2;
      const half = Math.max(spanRight - spanLeft, textWidth) / 2;
      const left = Math.max(margin + timeColumn, middle - half);
      const right = Math.min(spec.width - margin, left + half * 2);
      const height = sequenceStep.lines.length * LINE_HEIGHT + 12;
      rows.push(
        `<rect class="${sequenceStep.tone ?? "note"}" x="${left}" y="${y - 14}" width="${right - left}" height="${height}" rx="6"/>`,
      );
      rows.push(textLines((left + right) / 2, y + 3, sequenceStep.lines, { anchor: "middle", className: "s ink" }));
      y += height + 14;
    }
  }

  const bottom = y;
  spec.participants.forEach((participant) => {
    const x = centerOf(participant.id);
    body.push(`<path class="lifeline" d="M${x},${top + headerHeight} V${bottom - 8}"/>`);
  });
  body.push(...rows);

  let height = bottom + 4;
  if (spec.legend !== undefined) {
    body.push(legend(margin, height + 14, spec.legend, spec.legendLabels));
    height += 34;
  }
  return { body, height: height + 8 };
};
