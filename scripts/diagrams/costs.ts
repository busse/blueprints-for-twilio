// Where a call's dollar went, drawn from the figures published in
// docs/receipts-and-costs.md under "Two days against the bill". The figures
// are copied here as written there, and test/diagrams.test.ts checks that each
// one still appears in that section, so the chart can't drift from the page.

import { svgDocument, text } from "./svg";

export type CostLine = {
  name: string;
  /** What Twilio charged for December 10 and 11, 2026, as the page writes it. */
  bill: string;
  /** The two stored real calls, receipts plus operators measured after the end. */
  twoCalls: string;
};

export const COST_LINES: readonly CostLine[] = [
  { name: "Twilio Conversation Intelligence operators", bill: "$2.440000", twoCalls: "$0.024340" },
  { name: "Twilio Conversation Relay", bill: "$0.770000", twoCalls: "$0.210000" },
  { name: "Real-time transcription", bill: "$0.173740", twoCalls: "$0.053550" },
  { name: "Voice calls", bill: "$0.093500", twoCalls: "$0.025500" },
  { name: "Model tokens, which Twilio doesn't bill", bill: "$0", twoCalls: "$0.001953" },
  { name: "Twilio Conversation Orchestrator ingestion", bill: "$0.002000", twoCalls: "$0.000402" },
];

const amount = (figure: string): number => Number(figure.replace("$", ""));
const cents = (part: number, total: number): string => {
  const share = (part / total) * 100;
  if (share === 0) return "none";
  return share < 1 ? "under 1¢" : `${Math.round(share)}¢`;
};

const bar = (y: number, values: readonly number[], label: string, detail: string): string[] => {
  const total = values.reduce((sum, value) => sum + value, 0);
  const x0 = 16;
  const width = 688;
  const parts = [text(x0, y, label, { className: "t ink" }), text(x0, y + 19, detail, { className: "s muted" })];
  let cursor = x0;
  values.forEach((value, index) => {
    const segment = (value / total) * width;
    if (segment <= 0) return;
    parts.push(`<rect class="series-${index + 1}" x="${cursor.toFixed(1)}" y="${y + 30}" width="${Math.max(segment, 1.5).toFixed(1)}" height="34"/>`);
    if (segment > 44) {
      parts.push(text(cursor + segment / 2, y + 52, cents(value, total), { anchor: "middle", className: "s t on-series" }));
    }
    cursor += segment;
  });
  return parts;
};

/** Two bars, each one dollar wide: Twilio's two-day bill, and the two calls whose receipts are stored. */
export const costOfACallDiagram = (): string => {
  const billValues = COST_LINES.map((line) => amount(line.bill));
  const callValues = COST_LINES.map((line) => amount(line.twoCalls));
  const billTotal = billValues.reduce((sum, value) => sum + value, 0);
  const callTotal = callValues.reduce((sum, value) => sum + value, 0);
  const tableTop = 220;
  const rows = COST_LINES.flatMap((line, index) => {
    const y = tableTop + 30 + index * 26;
    return [
      `<rect class="series-${index + 1}" x="16" y="${y - 12}" width="14" height="14" rx="3"/>`,
      text(40, y, line.name, { className: "s ink" }),
      text(560, y, cents(billValues[index] ?? 0, billTotal), { anchor: "end", className: "s ink" }),
      text(700, y, cents(callValues[index] ?? 0, callTotal), { anchor: "end", className: "s ink" }),
    ];
  });
  return svgDocument({
    id: "cost-of-a-call",
    width: 720,
    height: tableTop + 30 + COST_LINES.length * 26 + 14,
    title: "Where each dollar of a call went",
    description:
      "Two bars, each standing for one dollar. The first is Twilio's bill for December 10 and 11, 2026, $3.479240 for eight synthetic test calls with a sentiment rule on for part of the period: " +
      "of each dollar, about 70 cents went to Conversation Intelligence language operators, 22 cents to Conversation Relay, 5 cents to real-time transcription, 3 cents to voice calls, and under a cent to Conversation Orchestrator. Model tokens aren't on Twilio's bill. " +
      "The second is the two calls whose receipts are stored, with only the summary at the end: of each dollar, about 67 cents went to Conversation Relay, 17 cents to transcription, 8 cents to voice calls, 8 cents to Conversation Intelligence, and under a cent each to model tokens and Conversation Orchestrator. " +
      "These are eight demonstration calls on one account, and they aren't a benchmark.",
    body: [
      ...bar(28, billValues, "Twilio's bill, December 10 and 11, 2026", "$3.48 for 7 billed calls, with a sentiment rule on every message for part of it"),
      ...bar(124, callValues, "The two calls with stored receipts", "$0.32 for 2 calls, with only the summary at the end"),
      text(16, tableTop, "Of each dollar", { className: "t ink" }),
      text(560, tableTop, "The bill", { anchor: "end", className: "s t muted" }),
      text(700, tableTop, "Two calls", { anchor: "end", className: "s t muted" }),
      `<path class="region" d="M16,${tableTop + 9} H704"/>`,
      ...rows,
    ],
  });
};
