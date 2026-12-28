// The stable ids the seed gives the rows it writes directly.
import { describe, expect, it } from "vitest";

import { seedId, SEED_ID_NAMESPACE, uuidVersion5 } from "../../src/seed/ids";

describe("seed ids", () => {
  it("compute version 5 UUIDs as RFC 9562 defines them", async () => {
    // The DNS namespace and www.example.com, a widely published test vector.
    expect(await uuidVersion5("6ba7b810-9dad-11d1-80b4-00c04fd430c8", "www.example.com")).toBe(
      "2ed6657d-e927-568b-95e1-2665a8aea6a2",
    );
  });

  it("give the same seed key the same id every time", async () => {
    const first = await seedId("membership", "harbor-ridge", "milo");
    expect(await seedId("membership", "harbor-ridge", "milo")).toBe(first);
    expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it("give different kinds and keys different ids", async () => {
    const ids = await Promise.all([
      seedId("firm", "harbor-ridge"),
      seedId("firm", "blue-heron"),
      seedId("office", "harbor-ridge", "main"),
      seedId("membership", "harbor-ridge", "main"),
    ]);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("keep one namespace for good, since changing it would change every seeded id", () => {
    expect(SEED_ID_NAMESPACE).toBe("3f6f7b0e-5a7c-4c43-9a51-0c3b1d1b6a21");
  });
});
