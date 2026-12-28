// The size of what every model call sends, estimated from characters at 4
// characters per token (no tokenizer runs here, so these are estimates).
// The fixed part (tools, then the instructions) comes first and is the
// part a provider can cache. Claude Haiku 5.5 caches a prefix of 512
// tokens or more, so the fixed part must stay above that, and the whole
// prompt must stay small so each call reads quickly.
import { describe, expect, it } from "vitest";

import { AGENT_MANIFEST } from "../../src/agent/manifest";
import { buildMessages, buildSystemPrompt, INSTRUCTIONS } from "../../src/agent/prompt";
import { toolsFor } from "../../src/agent/tools";
import { createWorld, NOW, OWN, OWN_FIRM_ID, ownPolicy } from "./fixtures";

const estimateTokens = (characters: number): number => Math.ceil(characters / 4);

describe("prompt size", () => {
  it("keeps the fixed, cacheable part above the cache minimum and the whole first-turn prompt small", async () => {
    const world = createWorld();
    const lookup = await world.port.loadContext({ firmId: OWN_FIRM_ID, senderPhone: OWN.phone, now: NOW });
    if (lookup.kind !== "found") throw new Error("fixture context missing");
    const tools = JSON.stringify(toolsFor(AGENT_MANIFEST).map((tool) => ({ name: tool.name, description: tool.description, input_schema: tool.inputSchema })));
    const systemPrompt = buildSystemPrompt({ context: lookup.context, policy: ownPolicy(), now: NOW, offeredSlots: [], memory: [] });
    const messages = JSON.stringify(buildMessages({ transcript: [], message: "Can I move it to Friday?", maxCharacters: 1_000 }));
    const fixed = tools.length + INSTRUCTIONS.length;
    const perTurn = systemPrompt.length - INSTRUCTIONS.length + messages.length;
    const figures = {
      toolsCharacters: tools.length,
      instructionsCharacters: INSTRUCTIONS.length,
      fixedTokensEstimate: estimateTokens(fixed),
      perTurnTokensEstimate: estimateTokens(perTurn),
      totalTokensEstimate: estimateTokens(fixed + perTurn),
    };
    console.log(`prompt size (estimated at 4 characters per token): ${JSON.stringify(figures)}`);
    expect(figures.fixedTokensEstimate).toBeGreaterThan(512);
    expect(figures.totalTokensEstimate).toBeLessThan(3_000);
  });
});
