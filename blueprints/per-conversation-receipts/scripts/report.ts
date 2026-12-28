// Prints cost per outcome and cost per saved appointment from the receipts
// in the local D1 database. With --version, every receipt is re-estimated
// under that price list version, and no receipt changes.
//
//   make report
//   make report VERSION=2026-12-10
//   npx tsx scripts/report.ts --from 2026-12-01 --to 2026-12-31 --version 2026-12-11

import { parseArgs } from "node:util";

import { openDatabase } from "../local/database";
import { formatMicroUsd } from "../src/costs";
import { OUTCOMES } from "../src/meter";
import { PRICE_LIST_VERSIONS, priceListVersion } from "../src/prices";
import { readReceipts } from "../src/receipts";
import { costReport } from "../src/report";

const { values } = parseArgs({ options: { from: { type: "string", default: "2026-01-01" }, to: { type: "string", default: "2099-12-31" }, version: { type: "string", default: "" } } });
const version = values.version === "" ? undefined : priceListVersion(values.version);
if (version === null) {
  console.error(`Error: there is no price list version ${values.version}. Use one of: ${PRICE_LIST_VERSIONS.map((candidate) => candidate.version).join(", ")}.`);
  process.exit(1);
}

const money = (microUsd: number | null): string => (microUsd === null ? "no saved appointments" : formatMicroUsd(microUsd));

const { database, close } = await openDatabase({ persist: true });
try {
  const toExclusive = new Date(Date.parse(`${values.to}T00:00:00Z`) + 86_400_000).toISOString();
  const report = costReport(await readReceipts(database, { fromInclusive: `${values.from}T00:00:00.000Z`, toExclusive }), version);
  console.log(`Thistledown Piano Tuning, estimated cost at list prices, ${report.basis === "as recorded" ? "as each receipt recorded it" : `re-estimated under price list ${report.basis}`}`);
  console.log(`  Conversations                                  ${report.conversations}, ${report.partialConversations} partial`);
  console.log(`  Total                                          ${money(report.totalMicroUsd)}`);
  for (const outcome of OUTCOMES) {
    const entry = report.byOutcome[outcome];
    if (entry.conversations > 0) console.log(`    ${outcome.padEnd(44)} ${entry.conversations} for ${money(entry.totalMicroUsd)}`);
  }
  console.log(`  Saved appointments                             ${report.savedAppointments}`);
  console.log(`  Per saved appointment, saving conversations    ${money(report.costPerSavedAppointmentMicroUsd)}`);
  console.log(`  Per saved appointment, fully loaded            ${money(report.fullyLoadedCostPerSavedAppointmentMicroUsd)}`);
  console.log(`  Price list versions                            ${report.versions.join(", ") || "none"}`);
  if (report.partialConversations > 0) console.log("  Partial receipts leave out a figure the meter didn't measure, so a total that includes one is incomplete. It can be too low, or too high when a cache figure is missing.");
} finally {
  await close();
}
