// The usage report, against a fake that answers with the usage records a
// real account showed for one day of synthetic test calls on December 10,
// 2026, and fake receipts. Parent categories repeat their children, so a
// report that added every row would count the day's spend several times.

import { describe, expect, it } from "vitest";

import { computeReceiptCost, toCostBreakdownJson } from "../../src/domain/costs";
import { priceListVersion } from "../../src/domain/prices";
import type { RunDependencies } from "../../scripts/twilio/cli";
import {
  dollarsToMicroUsd,
  leafRecords,
  main as usageReportMain,
  productOfCategory,
  readUsageRecords,
  runUsageReport,
  daysOf,
  reconciliationRows,
  summarizeAfterEnd,
  summarizeReceipts,
  summarizeUsage,
  uncoveredProducts,
  type OperatorReader,
  type OperatorResultRow,
  type ReceiptCostRow,
  type ReceiptReader,
  type ReconciliationRow,
  type UsageReportDependencies,
} from "../../scripts/twilio/usage-report";
import {
  BROUGHT_API_KEY_SECRET,
  BROUGHT_API_KEY_SID,
  FAKE_ACCOUNT_SID,
  createFakeTwilio,
  createTemporaryEnvironment,
  describeCall,
  type FakeTwilio,
} from "./fake-twilio";

const BROUGHT_KEY = { TWILIO_API_KEY: BROUGHT_API_KEY_SID, TWILIO_API_SECRET: BROUGHT_API_KEY_SECRET, TWILIO_AUTH_TOKEN: "" };

const record = (category: string, usage: string, usageUnit: string, price: string, count = usage, countUnit = usageUnit) => ({
  category,
  description: `${category} (fake)`,
  count,
  count_unit: countUnit,
  usage,
  usage_unit: usageUnit,
  price,
  price_unit: "usd",
  start_date: "2026-12-10",
  end_date: "2026-12-10",
});

/** The example day: 5 short synthetic calls, about 8 minutes, with the real-time sentiment rule still on. */
export const EXAMPLE_DAY_RECORDS = [
  record("totalprice", "3.111", "usd", "3.111"),
  record("conversation-intelligence", "472000", "characters", "2.36"),
  record("twilio-authored-language-operators-input-output", "472000", "characters", "2.36"),
  record("calls", "8", "minutes", "0.068", "5", "calls"),
  record("calls-inbound", "8", "minutes", "0.068", "5", "calls"),
  record("calls-inbound-local", "8", "minutes", "0.068", "5", "calls"),
  record("conversation-relay", "8", "minutes", "0.56"),
  record("voice-intelligence", "4.52", "minutes", "0.122", "5", "transcriptions"),
  record("voice-intelligence-transcription", "4.52", "minutes", "0.122", "5", "transcriptions"),
  record("conversation-orchestrator", "5000", "characters", "0.001"),
  record("conversation-ingestion", "5000", "characters", "0.001"),
];

/** Five fake voice receipts for the same calls, 480 seconds in all, priced the way the database prices them. */
const exampleReceipts = (): ReceiptCostRow[] =>
  [65, 84, 110, 95, 126].map((seconds) => {
    const cost = computeReceiptCost(
      {
        modelName: "claude-haiku-5-5",
        inputTokens: 3_000,
        cacheReadInputTokens: null,
        cacheWriteInputTokens: null,
        outputTokens: 300,
        outboundSegments: 0,
        inboundSegments: 0,
        voiceSeconds: seconds,
        orchestratorCharacters: 1_000,
        memoryGenerationCharacters: null,
        memoryRecalls: 0,
        transcriptionSeconds: seconds,
        intelligenceOperatorCharacters: null,
      },
      priceListVersion("2026-12-11"),
    );
    return { estimated_cost_micro_usd: cost.totalMicroUsd, cost_partial: cost.partial, price_list_version: cost.version, cost_breakdown: toCostBreakdownJson(cost) };
  });

const answerWithUsage = (fake: FakeTwilio, pages: Record<string, unknown>[][]) => {
  fake.setOverride((call) => {
    const url = new URL(call.url);
    if (!url.pathname.endsWith("/Usage/Records.json")) return undefined;
    const page = Number(url.searchParams.get("Page") ?? "0");
    const records = pages[page] ?? [];
    const next = page + 1 < pages.length ? `/2010-04-01/Accounts/${FAKE_ACCOUNT_SID}/Usage/Records.json?StartDate=2026-12-10&EndDate=2026-12-10&PageSize=1000&Page=${page + 1}` : null;
    return { status: 200, body: { usage_records: records, next_page_uri: next, page } };
  });
};

const harness = (environmentPath: string, fake: FakeTwilio, readReceipts: ReceiptReader | null, extra: Partial<UsageReportDependencies> = {}) => {
  const lines: string[] = [];
  const dependencies: RunDependencies & UsageReportDependencies = {
    http: fake.http,
    wait: fake.wait,
    write: (line) => lines.push(line),
    environmentPath,
    readReceipts,
    ...extra,
  };
  return { dependencies, output: () => lines.join("\n") };
};

const account = (): FakeTwilio => {
  const fake = createFakeTwilio();
  fake.addBroughtApiKey();
  return fake;
};

/** A stored result whose characters all came from Twilio-authored operators, or none when null. */
const authoredRow = (receivedAt: string, characters: number | null): OperatorResultRow => ({
  received_at: receivedAt,
  operator_characters: characters,
  twilio_authored_characters: characters,
  custom_input_characters: characters === null ? null : 0,
  custom_output_characters: characters === null ? null : 0,
});

describe("adding up usage records", () => {
  const records = readUsageRecords(EXAMPLE_DAY_RECORDS);

  it("reads decimal dollar prices as exact micro-dollars", () => {
    expect(["2.36", "0.068", "0.0012345", "0.0012355", "3", "-0.50", 0.122, "free", ""].map(dollarsToMicroUsd)).toEqual([
      2_360_000, 68_000, 1_235, 1_236, 3_000_000, -500_000, 122_000, null, null,
    ]);
  });

  it("counts leaf categories only, so a parent never repeats its child", () => {
    expect(leafRecords(records).map((entry) => entry.category)).toEqual([
      "twilio-authored-language-operators-input-output",
      "calls-inbound-local",
      "conversation-relay",
      "voice-intelligence-transcription",
      "conversation-ingestion",
    ]);
    const summary = summarizeUsage(records);
    expect(summary.leafTotalMicroUsd).toBe(3_111_000);
    expect(summary.twilioTotalMicroUsd).toBe(3_111_000);
    // Every row added up, totalprice included, says more than three times the real spend.
    expect(summary.naiveTotalMicroUsd).toBe(3_111_000 + 2_360_000 * 2 + 68_000 * 3 + 560_000 + 122_000 * 2 + 1_000 * 2);
    expect(summary.unknownCategories).toEqual([]);
  });

  it("counts a parent when the answer has none of its children", () => {
    const parentsOnly = readUsageRecords([record("conversation-intelligence", "1000", "characters", "0.005"), record("calls", "2", "minutes", "0.017")]);
    expect(summarizeUsage(parentsOnly).leafTotalMicroUsd).toBe(22_000);
  });

  it("counts a category it doesn't know as a leaf and lists it", () => {
    const summary = summarizeUsage(readUsageRecords([...EXAMPLE_DAY_RECORDS, record("shiny-new-product", "1", "uses", "0.25")]));
    expect(summary.unknownCategories).toEqual(["shiny-new-product"]);
    expect(summary.leafTotalMicroUsd).toBe(3_361_000);
  });

  it("groups categories into products", () => {
    expect(summarizeUsage(records).byProduct.map((entry) => [entry.product, entry.microUsd])).toEqual([
      ["intelligence_operators", 2_360_000],
      ["transcription", 122_000],
      ["conversation_relay", 560_000],
      ["voice_calls", 68_000],
      ["orchestrator", 1_000],
    ]);
    expect(productOfCategory("sms-outbound-longcode")).toBe("sms");
    expect(productOfCategory("phonenumbers-local")).toBe("phone_numbers");
  });
});

describe("comparing with the receipts", () => {
  it("separates the model's cost from Twilio's, and names what the receipts leave out", () => {
    const usage = summarizeUsage(readUsageRecords(EXAMPLE_DAY_RECORDS));
    const receipts = summarizeReceipts(exampleReceipts());
    expect(receipts.receipts).toBe(5);
    expect(receipts.partialReceipts).toBe(5);
    expect(receipts.twilioMicroUsd + receipts.modelMicroUsd).toBe(receipts.totalMicroUsd);
    expect(receipts.byProduct.transcription.coverage).toBe("priced");
    // 480 seconds of transcription at $0.027 a minute.
    expect(receipts.byProduct.transcription.microUsd).toBe(216_000);
    expect(receipts.byProduct.intelligence_operators.coverage).toBe("not_measured");
    expect(uncoveredProducts(usage, receipts)).toEqual([
      {
        product: "intelligence_operators",
        billedMicroUsd: 2_360_000,
        receiptMicroUsd: 0,
        reason: "the price list has a line for it, but no receipt in the period measured it",
      },
    ]);
  });
});

describe("seeded receipts and what's measured after the end", () => {
  it("leaves out receipts the seed wrote, and counts the rest", () => {
    const [channelReceipt, seededReceipt] = exampleReceipts();
    const summary = summarizeReceipts([
      { ...channelReceipt!, recorded_by: "00000000-0000-4000-8000-000000000001" },
      { ...seededReceipt!, recorded_by: null },
    ]);
    expect(summary.receipts).toBe(1);
    expect(summary.seededReceiptsLeftOut).toBe(1);
    expect(summary.totalMicroUsd).toBe(channelReceipt!.estimated_cost_micro_usd);
  });

  it("prices the operator characters measured after the end, and skips results without counts", () => {
    const summary = summarizeAfterEnd([
      authoredRow("2026-12-11T14:24:25Z", 3_026),
      authoredRow("2026-12-11T15:30:27Z", 1_842),
      authoredRow("2026-12-11T10:54:54Z", null),
    ]);
    expect(summary).toEqual({ results: 3, measuredResults: 2, unpricedResults: 0, characters: 4_868, costMicroUsd: 15_130 + 9_210 });
  });

  it("prices custom operators' input and output apart from version 2026-12-12, and counts them unpriced before it", () => {
    // The first real custom operator delivery: 6,159 input and 126 output characters.
    // 6,159 × 2,000 ÷ 1,000 = 12,318 and 126 × 18,000 ÷ 1,000 = 2,268.
    const custom = (receivedAt: string): OperatorResultRow => ({
      received_at: receivedAt,
      operator_characters: 6_285,
      twilio_authored_characters: 0,
      custom_input_characters: 6_159,
      custom_output_characters: 126,
    });
    expect(summarizeAfterEnd([custom("2026-12-12T15:00:00Z")])).toEqual({ results: 1, measuredResults: 1, unpricedResults: 0, characters: 6_285, costMicroUsd: 12_318 + 2_268 });
    expect(summarizeAfterEnd([custom("2026-12-11T19:07:48Z")])).toEqual({ results: 1, measuredResults: 1, unpricedResults: 1, characters: 6_285, costMicroUsd: 0 });
  });

  it("costs nothing on a day whose price list has no operator line", () => {
    expect(summarizeAfterEnd([authoredRow("2026-12-10T20:00:00Z", 10_000)]).costMicroUsd).toBe(0);
  });

  it("treats the operators as covered once a result was measured", () => {
    const usage = summarizeUsage(readUsageRecords(EXAMPLE_DAY_RECORDS));
    const receipts = summarizeReceipts(exampleReceipts());
    const afterEnd = summarizeAfterEnd([authoredRow("2026-12-11T14:24:25Z", 3_026)]);
    expect(uncoveredProducts(usage, receipts, afterEnd)).toEqual([]);
  });

  it("builds one reconciliation row a product, with the difference left to the database", () => {
    const usage = summarizeUsage(readUsageRecords(EXAMPLE_DAY_RECORDS));
    const receipts = summarizeReceipts(exampleReceipts());
    const afterEnd = summarizeAfterEnd([authoredRow("2026-12-11T14:24:25Z", 3_026)]);
    const rows = reconciliationRows("2026-12-10", usage, receipts, afterEnd);
    expect(rows.map((row) => row.product)).toEqual(["intelligence_operators", "transcription", "conversation_relay", "voice_calls", "orchestrator"]);
    expect(rows[0]).toEqual({
      usage_day: "2026-12-10",
      product: "intelligence_operators",
      billed_micro_usd: 2_360_000,
      receipts_micro_usd: 0,
      after_end_micro_usd: 15_130,
      usage_quantity: "twilio-authored-language-operators-input-output: 472000 characters",
    });
    expect(rows.find((row) => row.product === "transcription")?.receipts_micro_usd).toBe(216_000);
  });

  it("lists each day of a period", () => {
    expect(daysOf("2026-12-30", "2027-01-02")).toEqual(["2026-12-30", "2026-12-31", "2027-01-01", "2027-01-02"]);
  });
});

describe("running the report", () => {
  it("reads every page with the API key and prints spend, the receipts, the difference, and the gaps", async () => {
    const fake = account();
    answerWithUsage(fake, [EXAMPLE_DAY_RECORDS.slice(0, 6), EXAMPLE_DAY_RECORDS.slice(6)]);
    const path = createTemporaryEnvironment(BROUGHT_KEY);
    const asked: [string, string][] = [];
    const run = harness(path, fake, async (from, to) => {
      asked.push([from, to]);
      return exampleReceipts();
    });
    expect(await runUsageReport({ from: "2026-12-10", to: "2026-12-10", dryRun: false }, run.dependencies)).toBe(0);
    expect(fake.calls.map(describeCall)).toEqual([
      `GET api.twilio.com/2010-04-01/Accounts/${FAKE_ACCOUNT_SID}/Usage/Records.json`,
      `GET api.twilio.com/2010-04-01/Accounts/${FAKE_ACCOUNT_SID}/Usage/Records.json`,
    ]);
    expect(new URL(fake.calls[0]!.url).searchParams.toString()).toBe("StartDate=2026-12-10&EndDate=2026-12-10&PageSize=1000");
    expect(fake.calls.every((call) => call.headers["Authorization"] === `Basic ${Buffer.from(`${BROUGHT_API_KEY_SID}:${BROUGHT_API_KEY_SECRET}`).toString("base64")}`)).toBe(true);
    expect(asked).toEqual([["2026-12-10T00:00:00.000Z", "2026-12-11T00:00:00.000Z"]]);

    const output = run.output();
    expect(output).toContain("Conversation Intelligence language operators    $2.360000");
    expect(output).toContain("twilio-authored-language-operators-input-output: 472000 characters\n");
    expect(output).toContain("voice-intelligence-transcription: 4.52 minutes, 5 transcriptions");
    expect(output).toMatch(/Total\s+\$3\.111000/);
    expect(output).toContain("Twilio's own total (totalprice) is $3.111000, the same.");
    expect(output).toContain("Model tokens (billed by the model provider)");
    expect(output).toMatch(/Difference: the usage records are \$\d+\.\d{6} more than the receipts' Twilio products, so the receipts account for \d+% of what Twilio billed\./);
    expect(output).toContain("Products the receipts don't cover:");
    expect(output).toContain("- Conversation Intelligence language operators, $2.360000 in the usage records: the price list has a line for it, but no receipt in the period measured it");
  });

  it("with --store, reads each day's records and stores one row a product a day", async () => {
    const fake = account();
    answerWithUsage(fake, [EXAMPLE_DAY_RECORDS]);
    const path = createTemporaryEnvironment(BROUGHT_KEY);
    const stored: ReconciliationRow[] = [];
    const operatorReads: string[] = [];
    const readOperatorResults: OperatorReader = async (from) => {
      operatorReads.push(from);
      return [authoredRow(from, 1_000)];
    };
    const run = harness(path, fake, async () => exampleReceipts(), {
      readOperatorResults,
      storeReconciliation: async (rows) => {
        stored.push(...rows);
      },
    });
    expect(await runUsageReport({ from: "2026-12-11", to: "2026-12-12", dryRun: false, store: true }, run.dependencies)).toBe(0);
    // One request for the period, then one for each day.
    expect(fake.calls.map((call) => new URL(call.url).searchParams.get("StartDate"))).toEqual(["2026-12-11", "2026-12-11", "2026-12-12"]);
    expect(operatorReads).toEqual(["2026-12-11T00:00:00.000Z", "2026-12-11T00:00:00.000Z", "2026-12-12T00:00:00.000Z"]);
    expect(new Set(stored.map((row) => row.usage_day))).toEqual(new Set(["2026-12-11", "2026-12-12"]));
    expect(stored.filter((row) => row.product === "intelligence_operators").map((row) => row.after_end_micro_usd)).toEqual([5_000, 5_000]);
    const output = run.output();
    expect(output).toContain("Conversation Intelligence operators measured after conversations ended (1 of 1 results had counts): 1,000 characters, $0.005000");
    expect(output).toMatch(/Difference: the usage records are \$\d+\.\d{6} more than the receipts' Twilio products and the operators measured after the end, so together they account for \d+% of what Twilio billed\./);
    expect(output).toContain("Stored 10 reconciliation rows for 2 UTC days in usage_reconciliations.");
  });

  it("refuses --store without the local database, and makes no call", async () => {
    const fake = account();
    const path = createTemporaryEnvironment(BROUGHT_KEY);
    const run = harness(path, fake, null);
    expect(await runUsageReport({ from: "2026-12-10", to: "2026-12-10", dryRun: false, store: true }, run.dependencies)).toBe(1);
    expect(fake.calls).toEqual([]);
    expect(run.output()).toContain("--store writes to the local database");
  });

  it("prints the request on a dry run, and sends nothing and reads nothing", async () => {
    const fake = account();
    const path = createTemporaryEnvironment(BROUGHT_KEY);
    let read = false;
    const run = harness(path, fake, async () => {
      read = true;
      return [];
    });
    expect(await runUsageReport({ from: "2026-12-01", to: "2026-12-10", dryRun: true }, run.dependencies)).toBe(0);
    expect(fake.calls).toEqual([]);
    expect(read).toBe(false);
    expect(run.output()).toContain(
      `GET https://api.twilio.com/2010-04-01/Accounts/${FAKE_ACCOUNT_SID}/Usage/Records.json?StartDate=2026-12-01&EndDate=2026-12-10&PageSize=1000 with the API key`,
    );
    expect(run.output()).toContain("from 2026-12-01T00:00:00.000Z up to 2026-12-11T00:00:00.000Z");
  });

  it("never prints the API key secret, the key SID, or the auth token", async () => {
    const fake = account();
    answerWithUsage(fake, [EXAMPLE_DAY_RECORDS]);
    const path = createTemporaryEnvironment({ ...BROUGHT_KEY, TWILIO_AUTH_TOKEN: "fake-auth-token-for-tests-only-00" });
    const run = harness(path, fake, null);
    expect(await runUsageReport({ from: "2026-12-10", to: "2026-12-10", dryRun: false }, run.dependencies)).toBe(0);
    for (const secret of [BROUGHT_API_KEY_SECRET, BROUGHT_API_KEY_SID, "fake-auth-token-for-tests-only-00"]) {
      expect(run.output()).not.toContain(secret);
    }
    expect(run.output()).toContain("The local database wasn't read");
  });

  it("refuses to run without an API key, and makes no call", async () => {
    const fake = account();
    const path = createTemporaryEnvironment();
    const run = harness(path, fake, null);
    expect(await runUsageReport({ from: "2026-12-10", to: "2026-12-10", dryRun: false }, run.dependencies)).toBe(1);
    expect(fake.calls).toEqual([]);
    expect(run.output()).toContain("The report reads usage records with the API key only.");
  });

  it("refuses a malformed or backward period", async () => {
    const lines: string[] = [];
    const original = console.log;
    console.log = (line: string) => lines.push(line);
    try {
      expect(await usageReportMain(["--from", "2026-12-10", "--to", "2026-12-01", "--env-file", "/nonexistent/.env"])).toBe(1);
      expect(await usageReportMain(["--from", "2026-13-01", "--to", "2026-12-01", "--env-file", "/nonexistent/.env"])).toBe(1);
      expect(await usageReportMain(["--from", "2026-12-01", "--env-file", "/nonexistent/.env"])).toBe(1);
    } finally {
      console.log = original;
    }
    expect(lines.join("\n")).toContain("The start date is after the end date.");
    expect(lines.join("\n")).toContain("Write both dates as YYYY-MM-DD");
    expect(lines.join("\n")).toContain("Pass --from YYYY-MM-DD and --to YYYY-MM-DD");
  });
});
