// Unit tests for session helpers that need no database. The query that
// loadProfile builds is recorded by a stub client, so the test can check
// how the membership is chosen.
import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it } from "vitest";

import { loadProfile, safeNextPath } from "../src/auth";

type RecordedCall = { method: string; args: unknown[] };

const stubClient = (rows: unknown[]): { client: SupabaseClient; calls: RecordedCall[] } => {
  const calls: RecordedCall[] = [];
  const builder: Record<string, unknown> = {};
  for (const method of ["from", "select", "eq", "order"]) {
    builder[method] = (...args: unknown[]) => {
      calls.push({ method, args });
      return builder;
    };
  }
  builder["limit"] = (...args: unknown[]) => {
    calls.push({ method: "limit", args });
    return Promise.resolve({ data: rows, error: null });
  };
  return { client: builder as unknown as SupabaseClient, calls };
};

describe("loadProfile", () => {
  it("picks the oldest active membership, then the lowest id, before limiting to one", async () => {
    const { client, calls } = stubClient([
      {
        id: "membership-1",
        role: "viewer",
        display_name: "Wren Callowhill",
        firm_id: "firm-1",
        firms: { slug: "harbor-ridge", name: "Harbor Ridge Adjusting" },
      },
    ]);
    const profile = await loadProfile(client, "user-1", "wren@harbor-ridge.example");

    expect(calls.map((call) => call.method)).toEqual([
      "from",
      "select",
      "eq",
      "eq",
      "order",
      "order",
      "limit",
    ]);
    expect(calls.filter((call) => call.method === "order").map((call) => call.args)).toEqual([
      ["created_at", { ascending: true }],
      ["id", { ascending: true }],
    ]);
    expect(calls.find((call) => call.method === "limit")?.args).toEqual([1]);
    expect(profile?.firm).toEqual({
      id: "firm-1",
      slug: "harbor-ridge",
      name: "Harbor Ridge Adjusting",
    });
  });

  it("returns null when there is no active membership", async () => {
    const { client } = stubClient([]);
    expect(await loadProfile(client, "user-1", null)).toBeNull();
  });
});

describe("safeNextPath", () => {
  it.each(["/", "/console?saved=confirm", "/console/approvals?saved=approve"])("accepts the local path %j", (raw) => {
    expect(safeNextPath(raw)).toBe(raw);
  });

  it.each([
    ["a protocol-relative URL", "//elsewhere.example/"],
    ["a backslash after the slash", "/\\elsewhere.example/"],
    ["a backslash then a slash", "/\\/elsewhere.example/"],
    ["an absolute https URL", "https://elsewhere.example/"],
    ["a javascript URL", "javascript:alert(1)"],
    ["a relative path", "appointments"],
    ["a leading backslash", "\\\\elsewhere.example"],
    ["a tab inside the leading slashes", "/\t/elsewhere.example"],
    ["a newline inside the leading slashes", "/\n/elsewhere.example"],
    ["an empty string", ""],
    ["a missing value", undefined],
  ])("refuses %s", (_description, raw) => {
    expect(safeNextPath(raw)).toBeUndefined();
  });
});
