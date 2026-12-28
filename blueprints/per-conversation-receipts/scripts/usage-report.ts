// Reconciles receipts with what Twilio billed, for a period of whole UTC
// days. This version is dry and fake-backed: it reads Twilio's usage
// records from a file (fixtures/usage-records.json by default, made-up
// figures in the shape of the Usage Records API) and the receipts from the
// local D1 database. It sends no request and needs no account. To run it on
// a real account, save the API's answer for the same days to a file and
// pass it with --records.
//
//   make usage-report FROM=2026-12-11 TO=2026-12-11
//   npx tsx scripts/usage-report.ts --from 2026-12-11 --to 2026-12-11 --records fixtures/usage-records.json
//
// Twilio's usage records nest: sms holds sms-inbound, which holds
// sms-inbound-longcode, and totalprice holds everything. Adding up every
// row counts the same spend two or three times. The report adds up leaf
// categories only, prints Twilio's totalprice beside that sum as a check,
// and lists any category it doesn't know. The parent pairs are assumed from
// the category names. Twilio's documentation lists the names without saying
// how they nest.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { blueprintRoot, openDatabase } from "../local/database";
import { estimateCost, formatMicroUsd } from "../src/costs";
import { priceListVersion, type PriceItem } from "../src/prices";
import { readReceipts, type StoredReceipt } from "../src/receipts";

export const PARENT_CATEGORY: Readonly<Record<string, string>> = {
  "sms-inbound": "sms",
  "sms-outbound": "sms",
  "sms-inbound-longcode": "sms-inbound",
  "sms-outbound-longcode": "sms-outbound",
  "conversation-ingestion": "conversation-orchestrator",
  "twilio-authored-language-operators-input-output": "conversation-intelligence",
  "phonenumbers-local": "phonenumbers",
};

export const PRODUCTS = ["sms", "orchestrator", "memory", "intelligence_operators", "phone_numbers", "other"] as const;
export type Product = (typeof PRODUCTS)[number];

export const PRODUCT_LABEL: Readonly<Record<Product, string>> = {
  sms: "SMS",
  orchestrator: "Twilio Conversation Orchestrator ingestion",
  memory: "Twilio Conversation Memory",
  intelligence_operators: "Twilio Conversation Intelligence operators",
  phone_numbers: "Phone numbers",
  other: "Other categories",
};

/** The receipt lines that price each product. An empty list means receipts can't see it at all. */
export const PRICE_ITEMS_OF_PRODUCT: Readonly<Record<Product, readonly PriceItem[]>> = {
  sms: ["sms_outbound_segment", "sms_inbound_segment"],
  orchestrator: ["orchestrator_ingestion_characters"],
  memory: ["memory_recall"],
  intelligence_operators: [],
  phone_numbers: [],
  other: [],
};

export type UsageRecord = { category: string; priceMicroUsd: number };

const rootOf = (category: string): string => {
  let current = category;
  while (PARENT_CATEGORY[current] !== undefined) current = PARENT_CATEGORY[current]!;
  return current;
};

export const productOf = (category: string): Product => {
  const root = rootOf(category);
  if (root === "sms") return "sms";
  if (root === "conversation-orchestrator") return "orchestrator";
  if (root.startsWith("conversation-memory")) return "memory";
  if (root === "conversation-intelligence") return "intelligence_operators";
  if (root === "phonenumbers") return "phone_numbers";
  return "other";
};

/** "0.0664" as 66,400 micro-dollars, in integers. */
export const dollarsToMicroUsd = (value: string): number => {
  const match = /^(\d+)(?:\.(\d{1,6}))?$/.exec(value.trim());
  if (!match) throw new Error(`"${value}" is not a dollar amount this report reads`);
  return Number(match[1]) * 1_000_000 + Number((match[2] ?? "").padEnd(6, "0"));
};

/** Every record except totalprice and any record whose child is also present. */
export const leafRecords = (records: readonly UsageRecord[]): UsageRecord[] => {
  const parents = new Set(records.map((record) => PARENT_CATEGORY[record.category]).filter((parent): parent is string => parent !== undefined));
  return records.filter((record) => record.category !== "totalprice" && !parents.has(record.category));
};

/** What the receipts priced for each product, re-derived from their usage under the version each one recorded. */
export const receiptSpendByProduct = (receipts: readonly StoredReceipt[]): Record<Product, number> => {
  const lines = receipts.flatMap((receipt) => estimateCost(receipt.usage, priceListVersion(receipt.recorded.version)!).lines);
  return Object.fromEntries(
    PRODUCTS.map((product) => [product, lines.filter((line) => PRICE_ITEMS_OF_PRODUCT[product].includes(line.item)).reduce((total, line) => total + line.costMicroUsd, 0)]),
  ) as Record<Product, number>;
};

export const buildReport = (records: readonly UsageRecord[], receipts: readonly StoredReceipt[], period: { from: string; to: string }): string[] => {
  const leaves = leafRecords(records);
  const billed = Object.fromEntries(PRODUCTS.map((product) => [product, leaves.filter((record) => productOf(record.category) === product).reduce((total, record) => total + record.priceMicroUsd, 0)])) as Record<Product, number>;
  const estimated = receiptSpendByProduct(receipts);
  const billedTotal = leaves.reduce((total, record) => total + record.priceMicroUsd, 0);
  const estimatedTwilio = PRODUCTS.reduce((total, product) => total + estimated[product], 0);
  const twilioTotal = records.find((record) => record.category === "totalprice")?.priceMicroUsd;
  const unknown = leaves.filter((record) => productOf(record.category) === "other").map((record) => record.category);
  const lines = [
    `Usage report from ${period.from} to ${period.to}, from fake usage records and ${receipts.length} receipts (${receipts.filter((receipt) => receipt.recorded.partial).length} partial).`,
    "",
    `${"Product".padEnd(46)}${"Billed".padStart(12)}${"Receipts".padStart(12)}${"Gap".padStart(12)}`,
  ];
  for (const product of PRODUCTS) {
    if (billed[product] === 0 && estimated[product] === 0) continue;
    const gap = billed[product] - estimated[product];
    const why = PRICE_ITEMS_OF_PRODUCT[product].length === 0 ? "  receipts can't see this" : gap > 0 ? "  billed more than the receipts measured" : "";
    lines.push(`${PRODUCT_LABEL[product].padEnd(46)}${formatMicroUsd(billed[product]).padStart(12)}${formatMicroUsd(estimated[product]).padStart(12)}${formatMicroUsd(gap).padStart(12)}${why}`);
  }
  lines.push(`${"Twilio total".padEnd(46)}${formatMicroUsd(billedTotal).padStart(12)}${formatMicroUsd(estimatedTwilio).padStart(12)}${formatMicroUsd(billedTotal - estimatedTwilio).padStart(12)}`);
  lines.push("");
  lines.push(twilioTotal === undefined ? "The records have no totalprice row to check against." : twilioTotal === billedTotal ? `Twilio's own totalprice is ${formatMicroUsd(twilioTotal)}, the same as the leaf categories.` : `Twilio's own totalprice is ${formatMicroUsd(twilioTotal)}, which differs from the leaf categories. Check the categories above.`);
  if (unknown.length > 0) lines.push(`Categories the report doesn't know, counted as Other: ${unknown.join(", ")}.`);
  lines.push("Model tokens are billed by the model provider, so they never appear in Twilio's records and are left out of this comparison.");
  return lines;
};

const isDate = (value: string | undefined): value is string => value !== undefined && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`));

export const main = async (argumentList: readonly string[]): Promise<number> => {
  const { values } = parseArgs({ args: [...argumentList], options: { from: { type: "string" }, to: { type: "string" }, records: { type: "string", default: "fixtures/usage-records.json" } } });
  if (!isDate(values.from) || !isDate(values.to) || values.from > values.to) {
    console.error("Error: pass --from and --to as YYYY-MM-DD, with the start on or before the end. Through make, use FROM= and TO=.");
    return 1;
  }
  const file = JSON.parse(readFileSync(join(blueprintRoot, values.records), "utf8")) as { usage_records: { category: string; price: string; start_date: string }[] };
  const records = file.usage_records.filter((record) => record.start_date >= values.from! && record.start_date <= values.to!).map((record) => ({ category: record.category, priceMicroUsd: dollarsToMicroUsd(record.price) }));
  const { database, close } = await openDatabase({ persist: true });
  try {
    const toExclusive = new Date(Date.parse(`${values.to}T00:00:00Z`) + 86_400_000).toISOString();
    const receipts = await readReceipts(database, { fromInclusive: `${values.from}T00:00:00.000Z`, toExclusive });
    for (const line of buildReport(records, receipts, { from: values.from, to: values.to })) console.log(line);
    return 0;
  } finally {
    await close();
  }
};

if (process.argv[1]?.endsWith("usage-report.ts")) process.exitCode = await main(process.argv.slice(2));
