// The costs suite. It checks the SQL twins of the price list, the cost
// function, and the saved-inspection rule against their TypeScript twins,
// checks every receipt's stored cost against the cost function, computes
// each firm's cost report both ways, and checks who can read the report.
// It reads first and writes only in its last section, so the seeded
// figures it asserts need a fresh seed.
import { beforeAll, describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";

import { APPOINTMENT_KINDS, APPOINTMENT_STATUSES } from "../../src/domain/appointments";
import { computeReceiptCost, formatMicroUsd, toCostBreakdownJson, type ReceiptUsage } from "../../src/domain/costs";
import {
  localDay,
  RECEIPT_OUTCOMES,
  savesInspection,
  summarizeCosts,
  type ReportReceipt,
  type SavedInspectionInput,
} from "../../src/domain/outcomes";
import { PRICE_LIST_VERSIONS, priceListVersion, priceListVersionAt, type PriceListVersion } from "../../src/domain/prices";
import { PROPOSAL_CHANGES, PROPOSAL_STATUSES } from "../../src/domain/proposals";
import { canReadCostReport, type MemberRole } from "../../src/domain/roles";
import type { FirmPlan } from "../../src/seed/scenario";
import { OPERATOR_PAYLOAD_CASES } from "../operator-payload-cases";
import {
  OPERATOR_PARTS,
  operatorCharactersOf,
  operatorKindOf,
  operatorPartOf,
  summarizeOperatorCost,
  TWILIO_AUTHORED_OPERATOR_IDS,
  type OperatorCostRow,
} from "../../src/domain/operator-characters";
import { toCostReport, type CostReport } from "../../src/views/costs";
import {
  anon,
  escapeHtml,
  firmIdOf,
  firstUserWith,
  get,
  harborRidge,
  blueHeron,
  plan,
  service,
  signInClient,
  signInThroughApp,
} from "./harness";

/** The columns intelligence_operator_cost reads, for its TypeScript twin. */
const OPERATOR_COST_COLUMNS =
  "received_at, conversation_id, operator_characters, twilio_authored_characters, custom_input_characters, custom_output_characters, operator_kind, operator_kind_basis";

/** The version in effect today, which priced the seed's receipts. */
const CURRENT = priceListVersionAt(new Date()) as PriceListVersion;

const firmIds = new Map<string, string>();
const firmIdBySlug = (slug: string): string => {
  const id = firmIds.get(slug);
  if (!id) throw new Error(`no firm id for ${slug}`);
  return id;
};

const userWithRole = (firm: FirmPlan, role: MemberRole) => firstUserWith(firm, (user) => user.active && user.role === role);

/** The 30 days ending today in the firm's time zone. */
const rangeFor = (firm: FirmPlan) => {
  const to = localDay(new Date().toISOString(), firm.timeZone);
  const from = new Date(Date.parse(`${to}T00:00:00Z`) - 29 * 86_400_000).toISOString().slice(0, 10);
  return { from, to };
};

beforeAll(async () => {
  for (const firm of plan.firms) firmIds.set(firm.slug, await firmIdOf(firm));
}, 60_000);

// ------------------------------------------------------------ price list

describe("the price list in the database matches its TypeScript twin", () => {
  it("holds the same versions and lines", async () => {
    const versions = await service.from("price_list_versions").select("version, effective_from").order("version");
    expect(versions.error).toBeNull();
    expect(versions.data).toEqual(PRICE_LIST_VERSIONS.map((version) => ({ version: version.version, effective_from: version.effectiveFrom })));

    const lines = await service
      .from("price_lines")
      .select("version, effective_from, item, model_id, unit, unit_quantity, price_micro_usd, source_url, read_on");
    expect(lines.error).toBeNull();
    const key = (row: { version: string; item: string; model_id: string | null }) => `${row.version}/${row.item}/${row.model_id}`;
    const actual = [...(lines.data ?? [])].sort((left, right) => key(left).localeCompare(key(right)));
    const expected = PRICE_LIST_VERSIONS.flatMap((version) =>
      version.lines.map((line) => ({
        version: version.version,
        effective_from: line.effectiveFrom,
        item: line.item,
        model_id: line.modelId,
        unit: line.unit,
        unit_quantity: line.unitQuantity,
        price_micro_usd: line.priceMicroUsd,
        source_url: line.sourceUrl,
        read_on: line.readOn,
      })),
    ).sort((left, right) => key(left).localeCompare(key(right)));
    expect(actual).toEqual(expected);
  });

  it("refuses a zero price, a model on a messaging line, and a line whose date isn't its version's", async () => {
    const base = { version: "2026-12-10", effective_from: "2026-12-10", unit: "test", unit_quantity: 1, source_url: "https://example.com/pricing", read_on: "2026-12-10" };
    const zero = await service.from("price_lines").insert({ ...base, item: "model_input_tokens", model_id: "test-model", price_micro_usd: 0 });
    expect(zero.error?.code).toBe("23514");
    const modelOnMessaging = await service.from("price_lines").insert({ ...base, item: "sms_outbound_segment", model_id: "test-model", price_micro_usd: 1 });
    expect(modelOnMessaging.error?.code).toBe("23514");
    const wrongDate = await service.from("price_lines").insert({ ...base, effective_from: "2026-12-11", item: "model_input_tokens", model_id: "test-model", price_micro_usd: 1 });
    expect(wrongDate.error?.code).toBe("23503");
  });
});

// ------------------------------------------------------------ cost function

const usage = (overrides: Partial<ReceiptUsage> = {}): ReceiptUsage => ({
  modelName: "claude-haiku-5-5",
  inputTokens: 2_480,
  cacheReadInputTokens: 0,
  cacheWriteInputTokens: 0,
  outputTokens: 118,
  outboundSegments: 1,
  inboundSegments: 1,
  voiceSeconds: 0,
  orchestratorCharacters: 151,
  memoryGenerationCharacters: 520,
  memoryRecalls: 0,
  transcriptionSeconds: 0,
  intelligenceOperatorCharacters: 0,
  ...overrides,
});

const costArguments = (version: string | null, figures: ReceiptUsage) => ({
  p_version: version,
  p_model_name: figures.modelName,
  p_input_tokens: figures.inputTokens,
  p_output_tokens: figures.outputTokens,
  p_outbound_segments: figures.outboundSegments,
  p_inbound_segments: figures.inboundSegments,
  p_voice_seconds: figures.voiceSeconds,
  p_orchestrator_characters: figures.orchestratorCharacters,
  p_memory_generation_characters: figures.memoryGenerationCharacters,
  p_memory_recalls: figures.memoryRecalls,
  p_cache_read_input_tokens: figures.cacheReadInputTokens,
  p_cache_write_input_tokens: figures.cacheWriteInputTokens,
  p_transcription_seconds: figures.transcriptionSeconds,
  p_intelligence_operator_characters: figures.intelligenceOperatorCharacters,
});

const COST_CASES: [string, string | null, ReceiptUsage][] = [
  ["a text message turn", "2026-12-10", usage()],
  ["memory generation not measured", "2026-12-10", usage({ memoryGenerationCharacters: null })],
  ["every optional figure not measured", "2026-12-10", usage({ inboundSegments: null, orchestratorCharacters: null, memoryGenerationCharacters: null, memoryRecalls: null })],
  ["a model the list doesn't price", "2026-12-10", usage({ modelName: "scripted-model" })],
  ["the rule-based model with no tokens", "2026-12-10", usage({ modelName: "rule-based-model", inputTokens: 0, outputTokens: 0 })],
  ["a 161 second call", "2026-12-10", usage({ outboundSegments: 0, inboundSegments: 0, voiceSeconds: 161, memoryRecalls: 1 })],
  ["a 60 second call", "2026-12-10", usage({ outboundSegments: 0, inboundSegments: 0, voiceSeconds: 60 })],
  ["a 61 second call", "2026-12-10", usage({ outboundSegments: 0, inboundSegments: 0, voiceSeconds: 61 })],
  ["half a micro-dollar rounds up", "2026-12-10", usage({ inputTokens: 5, outputTokens: 1, orchestratorCharacters: 8 })],
  ["under half rounds down", "2026-12-10", usage({ inputTokens: 4, outputTokens: 0, orchestratorCharacters: 7 })],
  ["everything at 0", "2026-12-10", usage({ inputTokens: 0, outputTokens: 0, outboundSegments: 0, inboundSegments: 0, orchestratorCharacters: 0, memoryGenerationCharacters: 0, memoryRecalls: 0 })],
  ["large figures", "2026-12-10", usage({ inputTokens: 2_000_000_000, outputTokens: 2_000_000_000, outboundSegments: 1_000_000, inboundSegments: 1_000_000, voiceSeconds: 2_000_000_000, orchestratorCharacters: 2_000_000_000, memoryGenerationCharacters: 2_000_000_000, memoryRecalls: 2_000_000_000 })],
  ["the same turn under the second version", "2026-12-11", usage()],
  ["the same turn under the third version, whose custom operator lines no receipt prices", "2026-12-12", usage({ intelligenceOperatorCharacters: 2_400 })],
  ["prompt cache reads and writes", "2026-12-11", usage({ cacheReadInputTokens: 1_500, cacheWriteInputTokens: 400 })],
  ["prompt cache reads under the first version, which has no cache price", "2026-12-10", usage({ cacheReadInputTokens: 1_500 })],
  ["prompt cache not measured", "2026-12-11", usage({ cacheReadInputTokens: null, cacheWriteInputTokens: null })],
  ["an 84 second call with transcription", "2026-12-11", usage({ outboundSegments: 0, inboundSegments: 0, voiceSeconds: 84, transcriptionSeconds: 84, memoryRecalls: 1 })],
  ["transcription under the first version", "2026-12-10", usage({ outboundSegments: 0, inboundSegments: 0, voiceSeconds: 84, transcriptionSeconds: 84 })],
  ["operator characters measured", "2026-12-11", usage({ intelligenceOperatorCharacters: 94_400 })],
  ["operator characters not measured", "2026-12-11", usage({ intelligenceOperatorCharacters: null })],
  ["large figures under the second version", "2026-12-11", usage({ inputTokens: 2_000_000_000, cacheReadInputTokens: 1_000_000_000, cacheWriteInputTokens: 1_000_000_000, transcriptionSeconds: 2_000_000_000, intelligenceOperatorCharacters: 2_000_000_000 })],
  ["no version in effect", null, usage()],
  ["a version that doesn't exist", "1999-01-01", usage()],
];

describe("receipt_cost matches computeReceiptCost", () => {
  it.each(COST_CASES)("%s", async (_name, version, figures) => {
    const { data, error } = await service.rpc("receipt_cost", costArguments(version, figures));
    expect(error, error?.message).toBeNull();
    const twin = computeReceiptCost(figures, version === null ? null : priceListVersion(version));
    // A named version with no lines prices nothing, like a null version, but keeps its name.
    const expected = { ...toCostBreakdownJson(twin), version };
    expect(data).toEqual(expected);
  });

  it("refuses a negative figure, and cache figures larger than the input", async () => {
    const { error } = await service.rpc("receipt_cost", costArguments("2026-12-10", usage({ outputTokens: -1 })));
    expect(error?.code).toBe("23514");
    const cached = await service.rpc("receipt_cost", costArguments("2026-12-11", usage({ inputTokens: 100, cacheReadInputTokens: 80, cacheWriteInputTokens: 30 })));
    expect(cached.error?.code).toBe("23514");
    const transcription = await service.rpc("receipt_cost", costArguments("2026-12-11", usage({ transcriptionSeconds: -1 })));
    expect(transcription.error?.code).toBe("23514");
  });

  it("picks the same version as its twin for today, and each version on its first day", async () => {
    const { data, error } = await service.rpc("price_list_version_at", { p_at: new Date().toISOString() });
    expect(error).toBeNull();
    expect(data).toBe(CURRENT.version);
    for (const [at, expected] of [["2026-12-10T23:59:59Z", "2026-12-10"], ["2026-12-11T00:00:00Z", "2026-12-11"], ["2026-12-09T12:00:00Z", null]] as const) {
      const answer = await service.rpc("price_list_version_at", { p_at: at });
      expect(answer.data, at).toBe(expected);
      expect(priceListVersionAt(new Date(at))?.version ?? null, at).toBe(expected);
    }
  });
});

describe("receipt_saves_inspection matches savesInspection on every combination", () => {
  it("agrees for every outcome, appointment, and proposal", async () => {
    const proposals: SavedInspectionInput["proposal"][] = [
      null,
      ...PROPOSAL_CHANGES.flatMap((change) => PROPOSAL_STATUSES.map((status) => ({ change, status }))),
    ];
    const appointments: SavedInspectionInput["appointment"][] = [
      null,
      ...APPOINTMENT_KINDS.flatMap((kind) => APPOINTMENT_STATUSES.map((status) => ({ kind, status }))),
    ];
    let compared = 0;
    let saved = 0;
    for (const outcome of RECEIPT_OUTCOMES) {
      for (const appointment of appointments) {
        for (const proposal of proposals) {
          const input: SavedInspectionInput = { outcome, appointment, proposal };
          const { data, error } = await service.rpc("receipt_saves_inspection", {
            p_outcome: outcome,
            p_appointment_kind: appointment?.kind ?? null,
            p_appointment_status: appointment?.status ?? null,
            p_proposal_change: proposal?.change ?? null,
            p_proposal_status: proposal?.status ?? null,
          });
          expect(error).toBeNull();
          expect(data, JSON.stringify(input)).toBe(savesInspection(input));
          compared += 1;
          if (data) saved += 1;
        }
      }
    }
    expect(compared).toBe(RECEIPT_OUTCOMES.length * 9 * 9);
    expect(saved).toBeGreaterThan(0);
  }, 60_000);
});

// ------------------------------------------------------------ stored receipts

type ReceiptRow = {
  id: string;
  firm_id: string;
  channel: "sms" | "voice";
  created_at: string;
  outcome: (typeof RECEIPT_OUTCOMES)[number];
  appointment_id: string | null;
  model_name: string;
  input_tokens: number;
  output_tokens: number;
  message_segments: number;
  inbound_message_segments: number | null;
  voice_seconds: number;
  orchestrator_characters: number | null;
  memory_generation_characters: number | null;
  memory_recalls: number | null;
  cache_read_input_tokens: number | null;
  cache_write_input_tokens: number | null;
  transcription_seconds: number | null;
  intelligence_operator_characters: number | null;
  model_calls: number | null;
  classifier_ms: number | null;
  model_ms: number | null;
  tool_ms: number | null;
  first_token_ms: number | null;
  estimated_cost_micro_usd: number;
  cost_partial: boolean;
  cost_breakdown: unknown;
  price_list_version: string | null;
  claims: { policyholder_id: string };
  appointments: { kind: (typeof APPOINTMENT_KINDS)[number]; status: (typeof APPOINTMENT_STATUSES)[number] } | null;
};

type ProposalRow = { id: string; appointment_id: string; change: "move" | "cancel"; status: (typeof PROPOSAL_STATUSES)[number]; created_at: string };

const RECEIPT_COLUMNS =
  "id, firm_id, channel, created_at, outcome, appointment_id, model_name, input_tokens, output_tokens, message_segments, " +
  "inbound_message_segments, voice_seconds, orchestrator_characters, memory_generation_characters, memory_recalls, " +
  "cache_read_input_tokens, cache_write_input_tokens, transcription_seconds, intelligence_operator_characters, " +
  "model_calls, classifier_ms, model_ms, tool_ms, first_token_ms, " +
  "estimated_cost_micro_usd, cost_partial, cost_breakdown, price_list_version, claims(policyholder_id), appointments(kind, status)";

const receiptRowsOf = async (firmId: string): Promise<ReceiptRow[]> => {
  const { data, error } = await service.from("receipts").select(RECEIPT_COLUMNS).eq("firm_id", firmId);
  expect(error, error?.message).toBeNull();
  return (data ?? []) as unknown as ReceiptRow[];
};

const usageOf = (row: ReceiptRow): ReceiptUsage => ({
  modelName: row.model_name,
  inputTokens: row.input_tokens,
  outputTokens: row.output_tokens,
  outboundSegments: row.message_segments,
  inboundSegments: row.inbound_message_segments,
  voiceSeconds: row.voice_seconds,
  orchestratorCharacters: row.orchestrator_characters,
  memoryGenerationCharacters: row.memory_generation_characters,
  memoryRecalls: row.memory_recalls,
  cacheReadInputTokens: row.cache_read_input_tokens,
  cacheWriteInputTokens: row.cache_write_input_tokens,
  transcriptionSeconds: row.transcription_seconds,
  intelligenceOperatorCharacters: row.intelligence_operator_characters,
});

/** A timestamp in microseconds, so ordering matches the database's. */
const micros = (text: string): bigint => {
  const match = /^(.*T\d{2}:\d{2}:\d{2})(?:\.(\d+))?(.*)$/.exec(text);
  if (!match) throw new Error(`unreadable time ${text}`);
  const seconds = BigInt(Date.parse(`${match[1]}${match[3]}`)) * 1000n;
  return seconds + BigInt((match[2] ?? "").padEnd(6, "0").slice(0, 6));
};

/** The TypeScript twin's view of a firm's receipts. */
const reportReceiptsOf = async (firmId: string): Promise<ReportReceipt[]> => {
  const rows = await receiptRowsOf(firmId);
  const proposals = await service.from("proposals").select("id, appointment_id, change, status, created_at").eq("firm_id", firmId);
  expect(proposals.error).toBeNull();
  const proposalRows = (proposals.data ?? []) as ProposalRow[];
  return rows.map((row) => {
    const latest = proposalRows
      .filter((proposal) => proposal.appointment_id === row.appointment_id && micros(proposal.created_at) <= micros(row.created_at))
      .sort((left, right) => {
        const difference = micros(right.created_at) - micros(left.created_at);
        return difference !== 0n ? (difference > 0n ? 1 : -1) : right.id.localeCompare(left.id);
      })[0];
    return {
      id: row.id,
      firmId: row.firm_id,
      policyholderId: row.claims.policyholder_id,
      channel: row.channel,
      createdAt: row.created_at,
      appointmentId: row.appointment_id,
      outcome: row.outcome,
      costMicroUsd: row.estimated_cost_micro_usd,
      partial: row.cost_partial,
      priceListVersion: row.price_list_version,
      savesInspection: savesInspection({
        outcome: row.outcome,
        appointment: row.appointments,
        proposal: latest ? { change: latest.change, status: latest.status } : null,
      }),
    };
  });
};

describe("every stored receipt's cost is what the cost function says", () => {
  for (const firm of plan.firms) {
    it(`${firm.slug}`, async () => {
      const rows = await receiptRowsOf(firmIdBySlug(firm.slug));
      expect(rows.length).toBe(firm.expected.receipts);
      for (const row of rows) {
        const version = row.price_list_version === null ? null : priceListVersion(row.price_list_version);
        const twin = computeReceiptCost(usageOf(row), version);
        expect(row.estimated_cost_micro_usd, row.id).toBe(twin.totalMicroUsd);
        expect(row.cost_partial, row.id).toBe(twin.partial);
        expect(row.cost_breakdown, row.id).toEqual(toCostBreakdownJson(twin));
        expect(row.price_list_version).toBe(CURRENT.version);
        // Conversation Intelligence operator characters are never measured, so every receipt is partial.
        expect(row.intelligence_operator_characters).toBeNull();
        expect(row.cost_partial).toBe(true);
      }
      expect(rows.some((row) => row.estimated_cost_micro_usd > 0)).toBe(true);
      // The timing the seed recorded is stored as given.
      const planned = firm.receipts.map((receipt) => [receipt.modelCalls, receipt.classifierMs, receipt.modelMs, receipt.toolMs, receipt.firstTokenMs, receipt.transcriptionSeconds]);
      const stored = rows.map((row) => [row.model_calls, row.classifier_ms, row.model_ms, row.tool_ms, row.first_token_ms, row.transcription_seconds]);
      const sortKey = (entry: (number | null)[]) => JSON.stringify(entry);
      expect([...stored].sort((left, right) => sortKey(left).localeCompare(sortKey(right)))).toEqual(
        [...planned].sort((left, right) => sortKey(left).localeCompare(sortKey(right))),
      );
    });
  }
});

// ------------------------------------------------------------ the report

const clients = new Map<string, SupabaseClient>();
const clientFor = async (firm: FirmPlan, role: MemberRole): Promise<SupabaseClient> => {
  const key = `${firm.slug}/${role}`;
  const existing = clients.get(key);
  if (existing) return existing;
  const { client } = await signInClient(userWithRole(firm, role));
  clients.set(key, client);
  return client;
};

const reportAs = async (client: SupabaseClient, firmId: string, range: { from: string; to: string }) =>
  client.rpc("cost_report", { p_firm_id: firmId, p_from: range.from, p_to: range.to });

/**
 * The seeded synthetic figures, priced by version 2026-12-11: saved
 * inspections, their conversations' cost, the cost per saved inspection,
 * the cost of every conversation, and the fully loaded cost per saved
 * inspection.
 */
const SEEDED: Record<string, [number, number, number, number, number]> = {
  "harbor-ridge": [3, 90_324, 30_108, 438_110, 146_037],
  "blue-heron": [2, 73_302, 36_651, 115_483, 57_742],
  "quillfen-mutual": [2, 43_809, 21_905, 338_008, 169_004],
  corrowind: [3, 267_704, 89_235, 293_004, 97_668],
};

describe("cost_report matches summarizeCosts", () => {
  for (const firm of plan.firms) {
    it(`${firm.slug}: the supervisor's report equals the twin's, and holds the seeded figures`, async () => {
      const firmId = firmIdBySlug(firm.slug);
      const range = rangeFor(firm);
      const supervisor = await clientFor(firm, "supervisor");
      const { data, error } = await reportAs(supervisor, firmId, range);
      expect(error, error?.message).toBeNull();
      const report = toCostReport(data);
      const twin = summarizeCosts(await reportReceiptsOf(firmId), { ...range, timeZone: firm.timeZone });
      const { priceListVersions, ...figures } = twin;
      const { priceListVersions: reportVersions, from, to, ...reportFigures } = report;
      expect(reportFigures).toEqual(figures);
      expect(reportVersions.map((version) => version.version)).toEqual(priceListVersions);
      expect({ from, to }).toEqual(range);
      const readDates = CURRENT.lines.map((line) => line.readOn).sort();
      expect(reportVersions).toEqual([{ version: CURRENT.version, effectiveFrom: CURRENT.effectiveFrom, readOnFirst: readDates[0], readOnLast: readDates.at(-1) }]);
      expect([
        report.savedInspections,
        report.savingCostMicroUsd,
        report.costPerSavedInspectionMicroUsd,
        report.totalCostMicroUsd,
        report.fullyLoadedCostPerSavedInspectionMicroUsd,
      ]).toEqual(SEEDED[firm.slug]);
      expect(report.partialReceipts).toBe(report.receipts);
    });
  }

  it("an admin gets the same report as the supervisor", async () => {
    const range = rangeFor(harborRidge);
    const firmId = firmIdBySlug(harborRidge.slug);
    const asAdmin = await reportAs(await clientFor(harborRidge, "admin"), firmId, range);
    const asSupervisor = await reportAs(await clientFor(harborRidge, "supervisor"), firmId, range);
    expect(asAdmin.error).toBeNull();
    expect(asAdmin.data).toEqual(asSupervisor.data);
  });

  it("a range with no conversations reports zeros and no ratios", async () => {
    const { data, error } = await reportAs(await clientFor(harborRidge, "supervisor"), firmIdBySlug(harborRidge.slug), { from: "2025-01-01", to: "2025-01-31" });
    expect(error).toBeNull();
    expect(toCostReport(data)).toMatchObject({ conversations: 0, receipts: 0, totalCostMicroUsd: 0, costPerConversationMicroUsd: null, costPerSavedInspectionMicroUsd: null, fullyLoadedCostPerSavedInspectionMicroUsd: null, priceListVersions: [] });
  });

  it("refuses a backward or overlong range", async () => {
    const supervisor = await clientFor(harborRidge, "supervisor");
    const firmId = firmIdBySlug(harborRidge.slug);
    expect((await reportAs(supervisor, firmId, { from: "2026-12-10", to: "2026-12-01" })).error?.code).toBe("P0001");
    expect((await reportAs(supervisor, firmId, { from: "2025-01-01", to: "2026-12-01" })).error?.code).toBe("P0001");
  });
});

describe("the report shows only the reader's firm", () => {
  it("each supervisor is refused another firm's report, and their own differs from it", async () => {
    const harborRange = rangeFor(harborRidge);
    const harborSupervisor = await clientFor(harborRidge, "supervisor");
    const blueSupervisor = await clientFor(blueHeron, "supervisor");
    const foreign = await reportAs(harborSupervisor, firmIdBySlug(blueHeron.slug), harborRange);
    expect(foreign.error?.code).toBe("42501");
    const own = toCostReport((await reportAs(harborSupervisor, firmIdBySlug(harborRidge.slug), harborRange)).data);
    const theirs = toCostReport((await reportAs(blueSupervisor, firmIdBySlug(blueHeron.slug), rangeFor(blueHeron))).data);
    expect(own.receipts).toBe(harborRidge.expected.receipts);
    expect(theirs.receipts).toBe(blueHeron.expected.receipts);
    expect(own.totalCostMicroUsd).not.toBe(theirs.totalCostMicroUsd);
  });

  it("the page holds the reader's own figures and none of another firm's", async () => {
    const cookie = await signInThroughApp(userWithRole(harborRidge, "supervisor"));
    const response = await get("/console/ledger", cookie);
    expect(response.status).toBe(200);
    const html = await response.text();
    const own = toCostReport((await reportAs(await clientFor(harborRidge, "supervisor"), firmIdBySlug(harborRidge.slug), rangeFor(harborRidge))).data);
    expect(html).toContain(formatMicroUsd(own.totalCostMicroUsd));
    expect(html).toContain(formatMicroUsd(own.costPerSavedInspectionMicroUsd ?? -1));
    expect(html).toContain(formatMicroUsd(own.fullyLoadedCostPerSavedInspectionMicroUsd ?? -1));
    expect(html).toContain("Cost per saved inspection, fully loaded");
    expect(html).toContain("Receipts leave out these costs");
    expect(html).toContain("Estimate at list prices");
    expect(html).toContain('href="/console/ledger/method"');
    for (const other of plan.firms.filter((candidate) => candidate.slug !== harborRidge.slug)) {
      const theirs = toCostReport((await reportAs(await clientFor(other, "supervisor"), firmIdBySlug(other.slug), rangeFor(other))).data);
      expect(html, other.slug).not.toContain(escapeHtml(other.name));
      expect(html, other.slug).not.toContain(formatMicroUsd(theirs.totalCostMicroUsd));
      expect(html, other.slug).not.toContain(formatMicroUsd(theirs.savingCostMicroUsd));
    }
  });

  it("the method page lists every price with its source and date", async () => {
    const cookie = await signInThroughApp(userWithRole(harborRidge, "admin"));
    const html = await (await get("/console/ledger/method", cookie)).text();
    for (const line of PRICE_LIST_VERSIONS.flatMap((version) => version.lines)) {
      expect(html).toContain(`href="${line.sourceUrl}"`);
    }
    expect(html).toContain("December 10, 2026");
    expect(html).toContain("Receipts compared with a real account");
    expect(html).toContain("472 thousand characters");
  });
});

describe("only admins and supervisors read the report", () => {
  for (const firm of plan.firms) {
    it(`${firm.slug}: viewers and adjusters are refused on the page and in the database, and so is the agent`, async () => {
      const firmId = firmIdBySlug(firm.slug);
      for (const role of ["viewer", "adjuster"] as const) {
        expect(canReadCostReport(role)).toBe(false);
        const cookie = await signInThroughApp(userWithRole(firm, role));
        expect((await get("/console/ledger", cookie)).status, role).toBe(403);
        expect((await get("/console/ledger/method", cookie)).status, role).toBe(403);
        const appointments = await (await get("/console", cookie)).text();
        expect(appointments, role).not.toContain('href="/console/ledger"');
        const { error } = await reportAs(await clientFor(firm, role), firmId, rangeFor(firm));
        expect(error?.code, role).toBe("42501");
      }
      const agent = await reportAs(await clientFor(firm, "agent"), firmId, rangeFor(firm));
      expect(agent.error?.code).toBe("42501");
      const anonymous = await reportAs(anon, firmId, rangeFor(firm));
      expect(anonymous.error).not.toBeNull();
    });
  }

  it("a supervisor sees the link, and a signed-out visitor is sent to sign in", async () => {
    const cookie = await signInThroughApp(userWithRole(harborRidge, "supervisor"));
    expect(await (await get("/console", cookie)).text()).toContain('href="/console/ledger"');
    const signedOut = await get("/console/ledger");
    expect(signedOut.status).toBe(302);
  });

  it("a bad date range is refused with a message and falls back to the last 30 days", async () => {
    const cookie = await signInThroughApp(userWithRole(harborRidge, "supervisor"));
    const response = await get("/console/ledger?from=2026-13-01&to=2026-12-01", cookie);
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("Enter both dates as YYYY-MM-DD.");
  });
});

// ------------------------------------------------------------ operator total

describe("the operator's total across firms is service-role only", () => {
  it("sums every firm's report", async () => {
    const range = { from: "2026-01-01", to: "2026-12-31" };
    const { data, error } = await service.rpc("cost_report_all_firms", { p_from: range.from, p_to: range.to });
    expect(error, error?.message).toBeNull();
    const total = data as { firms: { slug: string; total_cost_micro_usd: number; saved_inspections: number; saving_cost_micro_usd: number; receipts: number }[]; total_cost_micro_usd: number; saved_inspections: number; saving_cost_micro_usd: number; receipts: number; cost_per_saved_inspection_micro_usd: number | null };
    expect(total.firms.map((firm) => firm.slug).sort()).toEqual(plan.firms.map((firm) => firm.slug).sort());
    let sum = 0;
    for (const firm of plan.firms) {
      const single = await service.rpc("cost_report", { p_firm_id: firmIdBySlug(firm.slug), p_from: range.from, p_to: range.to });
      expect(single.error).toBeNull();
      const entry = total.firms.find((candidate) => candidate.slug === firm.slug)!;
      expect(entry.total_cost_micro_usd).toBe((single.data as { total_cost_micro_usd: number }).total_cost_micro_usd);
      sum += entry.total_cost_micro_usd;
    }
    expect(total.total_cost_micro_usd).toBe(sum);
    expect(total.saved_inspections).toBe(total.firms.reduce((count, firm) => count + firm.saved_inspections, 0));
    expect(total.receipts).toBe(total.firms.reduce((count, firm) => count + firm.receipts, 0));
    const fullyLoaded = (total as unknown as { fully_loaded_cost_per_saved_inspection_micro_usd: number | null }).fully_loaded_cost_per_saved_inspection_micro_usd;
    expect(fullyLoaded).toBe(Math.floor((total.total_cost_micro_usd * 2 + total.saved_inspections) / (2 * total.saved_inspections)));
  });

  it("refuses every signed-in role and anonymous", async () => {
    const args = { p_from: "2026-01-01", p_to: "2026-12-31" };
    for (const role of ["admin", "supervisor", "agent"] as const) {
      const { error } = await (await clientFor(harborRidge, role)).rpc("cost_report_all_firms", args);
      expect(error?.code, role).toBe("42501");
    }
    expect((await anon.rpc("cost_report_all_firms", args)).error).not.toBeNull();
  });
});

// ------------------------------------------------------------ after the end

describe("operator characters measured after a conversation ends", () => {
  it("intelligence_payload_operator_characters matches operatorCharactersOf", async () => {
    for (const [name, payload] of OPERATOR_PAYLOAD_CASES) {
      const { data, error } = await service.rpc("intelligence_payload_operator_characters", { p_payload: payload });
      expect(error, name).toBeNull();
      expect(data, name).toBe(operatorCharactersOf(payload));
    }
  });

  it("the part and kind readers match operatorPartOf and operatorKindOf, and both know the same Twilio-authored ids", async () => {
    const ids = await service.rpc("intelligence_twilio_authored_operator_ids");
    expect(ids.error).toBeNull();
    expect(ids.data).toEqual([...TWILIO_AUTHORED_OPERATOR_IDS]);
    for (const [name, payload] of OPERATOR_PAYLOAD_CASES) {
      for (const part of OPERATOR_PARTS) {
        const { data, error } = await service.rpc("intelligence_payload_operator_part", { p_payload: payload, p_part: part });
        expect(error, `${name} ${part}`).toBeNull();
        expect(data, `${name} ${part}`).toBe(operatorPartOf(payload, part));
      }
      const kind = await service.rpc("intelligence_payload_operator_kind", { p_payload: payload });
      expect(kind.error, name).toBeNull();
      expect(kind.data, name).toBe(operatorKindOf(payload));
    }
  });

  it("every stored event's column is what the reader says, and seeded events are unmeasured", async () => {
    const { data, error } = await service
      .from("intelligence_events")
      .select("payload, operator_characters, twilio_authored_characters, custom_input_characters, custom_output_characters, operator_kind, event_key");
    expect(error).toBeNull();
    const rows = data as {
      payload: unknown;
      operator_characters: number | null;
      twilio_authored_characters: number | null;
      custom_input_characters: number | null;
      custom_output_characters: number | null;
      operator_kind: string | null;
      event_key: string;
    }[];
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.operator_characters, row.event_key).toBe(operatorCharactersOf(row.payload));
      expect(
        [row.twilio_authored_characters, row.custom_input_characters, row.custom_output_characters, row.operator_kind],
        row.event_key,
      ).toEqual([...OPERATOR_PARTS.map((part) => operatorPartOf(row.payload, part)), operatorKindOf(row.payload)]);
    }
    for (const row of rows.filter((candidate) => candidate.event_key.startsWith("seed-"))) expect(row.operator_characters).toBeNull();
  });

  it("intelligence_operator_cost counts and prices the firm's events the way the report does", async () => {
    const range = rangeFor(harborRidge);
    const { data, error } = await (await clientFor(harborRidge, "supervisor")).rpc("intelligence_operator_cost", {
      p_firm_id: firmIdBySlug(harborRidge.slug),
      p_from: range.from,
      p_to: range.to,
    });
    expect(error, error?.message).toBeNull();
    const events = await service
      .from("intelligence_events")
      .select(OPERATOR_COST_COLUMNS)
      .eq("firm_id", firmIdBySlug(harborRidge.slug));
    expect(events.error).toBeNull();
    const inRange = (events.data as unknown as OperatorCostRow[]).filter((row) => {
      const day = localDay(row.received_at, harborRidge.timeZone);
      return day >= range.from && day <= range.to;
    });
    expect(data).toEqual({ from: range.from, to: range.to, ...summarizeOperatorCost(inRange) });
  });

  it("refuses another firm's supervisor, the agent, anonymous, and a backward range", async () => {
    const args = { p_firm_id: firmIdBySlug(harborRidge.slug), ...rangeFor(harborRidge) };
    const call = (client: SupabaseClient, extra: Record<string, unknown> = {}) =>
      client.rpc("intelligence_operator_cost", { p_firm_id: args.p_firm_id, p_from: args.from, p_to: args.to, ...extra });
    expect((await call(await clientFor(blueHeron, "supervisor"))).error?.code).toBe("42501");
    expect((await call(await clientFor(harborRidge, "agent"))).error?.code).toBe("42501");
    expect((await call(anon)).error).not.toBeNull();
    expect((await call(await clientFor(harborRidge, "admin"))).error).toBeNull();
    expect((await call(await clientFor(harborRidge, "supervisor"), { p_from: args.to, p_to: args.from })).error).not.toBeNull();
  });

  it("no signed-in role reads the account-wide reconciliation", async () => {
    for (const role of ["admin", "supervisor", "agent"] as const) {
      const { data, error } = await (await clientFor(harborRidge, role)).from("usage_reconciliations").select("usage_day");
      expect(error, role).toBeNull();
      expect(data, role).toEqual([]);
    }
    expect((await service.from("usage_reconciliations").select("usage_day")).error).toBeNull();
  });
});

// ------------------------------------------------------------ the agent's own receipts

describe("the agent can't set its own cost", () => {
  let appointmentId = "";
  let agentClient: SupabaseClient;

  beforeAll(async () => {
    const firmId = firmIdBySlug(harborRidge.slug);
    const { data, error } = await service.from("appointments").select("id").eq("firm_id", firmId).eq("status", "scheduled").limit(1).single();
    expect(error).toBeNull();
    appointmentId = (data as { id: string }).id;
    agentClient = await clientFor(harborRidge, "agent");
  });

  const recordArguments = {
    p_claim_id: null,
    p_channel: "sms",
    p_model_name: "claude-haiku-5-5",
    p_input_tokens: 2_480,
    p_output_tokens: 118,
    p_message_segments: 1,
    p_latency_ms: 900,
    p_tool_calls: 0,
    p_outcome: "no_action",
    p_inbound_message_segments: 1,
    p_orchestrator_characters: 151,
    p_memory_generation_characters: null,
    p_memory_recalls: 0,
  };

  it("receipt_record has no cost parameter, so naming one finds no function", async () => {
    const { error } = await agentClient.rpc("receipt_record", { ...recordArguments, p_appointment_id: appointmentId, p_estimated_cost_micro_usd: 1 });
    expect(error).not.toBeNull();
    expect(error?.code).toBe("PGRST202");
  });

  it("a direct update of a receipt's cost is refused", async () => {
    const { data } = await agentClient.from("receipts").select("id").limit(1).single();
    const update = await agentClient.from("receipts").update({ estimated_cost_micro_usd: 0, cost_partial: false }).eq("id", (data as { id: string }).id);
    expect(update.error?.code).toBe("42501");
  });

  it("the agent's receipt is priced in the database from the usage it passed", async () => {
    const { data, error } = await agentClient.rpc("receipt_record", { ...recordArguments, p_appointment_id: appointmentId });
    expect(error, error?.message).toBeNull();
    const row = (await service.from("receipts").select(RECEIPT_COLUMNS).eq("id", data).single()).data as unknown as ReceiptRow;
    const twin = computeReceiptCost(usageOf(row), CURRENT);
    expect(row.estimated_cost_micro_usd).toBe(twin.totalMicroUsd);
    expect(row.estimated_cost_micro_usd).toBe(18_393 - 1_456);
    expect(row.cost_partial).toBe(true);
    expect(row.cost_breakdown).toEqual(toCostBreakdownJson(twin));
    // Arguments it left out are stored as not measured.
    expect([row.cache_read_input_tokens, row.transcription_seconds, row.model_calls, row.first_token_ms]).toEqual([null, null, null, null]);
    const audit = (await service.from("audit_log").select("action, detail").eq("entity_id", data).single()).data as { action: string; detail: Record<string, unknown> };
    expect(audit.action).toBe("receipt.written");
    expect(audit.detail).toMatchObject({ price_list_version: CURRENT.version, estimated_cost_micro_usd: 18_393 - 1_456, cost_partial: true });
  });

  it("stores the cache figures and the timing it passes, and prices the cache", async () => {
    const { data, error } = await agentClient.rpc("receipt_record", {
      ...recordArguments,
      p_appointment_id: appointmentId,
      p_cache_read_input_tokens: 1_500,
      p_cache_write_input_tokens: 0,
      p_transcription_seconds: 0,
      p_model_calls: 3,
      p_classifier_ms: 310,
      p_model_ms: 820,
      p_tool_ms: 45,
    });
    expect(error, error?.message).toBeNull();
    const row = (await service.from("receipts").select(RECEIPT_COLUMNS).eq("id", data).single()).data as unknown as ReceiptRow;
    expect([row.cache_read_input_tokens, row.cache_write_input_tokens, row.model_calls, row.classifier_ms, row.model_ms, row.tool_ms, row.first_token_ms]).toEqual([1_500, 0, 3, 310, 820, 45, null]);
    const twin = computeReceiptCost(usageOf(row), CURRENT);
    expect(row.estimated_cost_micro_usd).toBe(twin.totalMicroUsd);
    expect(row.cost_breakdown).toEqual(toCostBreakdownJson(twin));
  });

  it("refuses cache figures larger than the input and a negative timing figure", async () => {
    const tooMuch = await agentClient.rpc("receipt_record", { ...recordArguments, p_appointment_id: appointmentId, p_cache_read_input_tokens: 3_000 });
    expect(tooMuch.error?.code).toBe("23514");
    const negative = await agentClient.rpc("receipt_record", { ...recordArguments, p_appointment_id: appointmentId, p_model_ms: -1 });
    expect(negative.error?.code).toBe("23514");
  });
});
