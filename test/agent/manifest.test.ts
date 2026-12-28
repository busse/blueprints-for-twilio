import { describe, expect, it } from "vitest";

import { AGENT_PERMISSIONS, ROLE_PERMISSIONS } from "../../src/domain/roles";
import { AGENT_MANIFEST, manifestPermissions, TOOL_NAMES } from "../../src/agent/manifest";
import { TOOL_DEFINITIONS, toolsFor } from "../../src/agent/tools";

describe("the agent manifest", () => {
  it("relies on exactly the agent role's permissions in the TypeScript twin", () => {
    expect(manifestPermissions(AGENT_MANIFEST)).toEqual([...AGENT_PERMISSIONS].sort());
    expect(manifestPermissions(AGENT_MANIFEST)).toEqual([...ROLE_PERMISSIONS.agent].sort());
  });

  it("never relies on deciding proposals or changing policy", () => {
    expect(manifestPermissions(AGENT_MANIFEST)).not.toContain("proposals.decide");
    expect(manifestPermissions(AGENT_MANIFEST)).not.toContain("policies.update");
  });

  it("lists each tool once, and the model is offered exactly those tools", () => {
    expect(AGENT_MANIFEST.tools.map((tool) => tool.name)).toEqual([...TOOL_NAMES]);
    expect(toolsFor(AGENT_MANIFEST).map((tool) => tool.name)).toEqual([...TOOL_NAMES]);
  });

  it("marks the policyholder's message and recalled memory as untrusted", () => {
    const trustOf = (name: string) => AGENT_MANIFEST.inputs.find((input) => input.name === name)?.trust;
    expect(trustOf("policyholder message")).toBe("untrusted");
    expect(trustOf("earlier policyholder messages")).toBe("untrusted");
    expect(trustOf("recalled memory")).toBe("untrusted");
  });

  it("declares a model and its budgets", () => {
    expect(AGENT_MANIFEST.model.defaultModel).toBe("claude-haiku-5-5");
    expect(AGENT_MANIFEST.budgets.tokensPerTurn).toBeGreaterThan(0);
    expect(AGENT_MANIFEST.budgets.tokensPerConversation).toBeGreaterThan(AGENT_MANIFEST.budgets.tokensPerTurn);
  });

  it("no tool schema has a property that could carry a database id", () => {
    for (const definition of Object.values(TOOL_DEFINITIONS)) {
      expect(definition.inputSchema.additionalProperties).toBe(false);
      for (const property of Object.keys(definition.inputSchema.properties)) {
        // slot_id names a slot the executor listed (slot-1 to slot-9), never a row.
        if (property === "slot_id") {
          expect(definition.inputSchema.properties[property]).toMatchObject({ pattern: "^slot-[1-9]$" });
          continue;
        }
        expect(property, `${definition.name}.${property}`).not.toMatch(/(^|_)id$|firm|policyholder|appointment|claim|proposal/);
      }
    }
  });
});
