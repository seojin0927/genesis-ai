import { describe, expect, it, vi } from "vitest";
import {
  resolveExecutionPolicy,
  shouldUseLlmTriage,
} from "../executionPolicy";
import {
  compactConversationHistory,
  composeBudgetedPrompt,
  RunContextCache,
} from "../promptBudget";
import { IncrementalToolPreview } from "../incrementalToolPreview";
import { generationProfileConfig } from "../../llmProviderService";
import { canonicalPlanPath } from "../implementPhase";

describe("master execution policy", () => {
  it("routes explicit mutation requests without model triage", () => {
    expect(
      shouldUseLlmTriage({
        intent: "implement",
        complexity: "single_file",
        isCoreference: false,
        isElliptical: false,
        hasExplicitPath: true,
        hasPriorGoal: false,
        goalShift: false,
        requestLength: 80,
      })
    ).toBe(false);
  });

  it("reserves LLM planning for architectural work and bounds loops", () => {
    const normal = resolveExecutionPolicy({
      tier: "slm",
      qualityTier: "elite",
      intent: "implement",
      complexity: "multi_file",
      taskCount: 6,
      contextWindowTokens: 128000
    });
    const architecture = resolveExecutionPolicy({
      tier: "slm",
      qualityTier: "elite",
      intent: "implement",
      complexity: "architectural",
      taskCount: 8,
      contextWindowTokens: 128000
    });
    expect(normal.useLlmPlanner).toBe(false);
    expect(architecture.useLlmPlanner).toBe(true);
    expect(normal.hardLoopLimit).toBeLessThanOrEqual(64);
    expect(normal.maxPlanTasks).toBe(7);
  });

  it("matches canonical paths without collapsing same-basename siblings", () => {
    expect(canonicalPlanPath(".\\src\\App.tsx")).toBe("src/app.tsx");
    expect(canonicalPlanPath("src/admin/App.tsx")).not.toBe(
      canonicalPlanPath("src/App.tsx")
    );
  });
});

describe("prompt budgeting and run cache", () => {
  it("keeps high-priority active context within the hard budget", () => {
    const result = composeBudgetedPrompt(
      [
        { id: "history", content: "h".repeat(600), priority: 10 },
        {
          id: "active",
          content: `ACTIVE:${"a".repeat(500)}`,
          priority: 100,
          minimumTokens: 50,
        },
        { id: "related", content: "r".repeat(500), priority: 30 },
      ],
      200
    );
    expect(result.usedTokens).toBeLessThanOrEqual(200);
    expect(result.included).toContain("active");
    expect(result.text).toContain("ACTIVE:");
  });

  it("keeps recent conversation turns and reuses cached reads", async () => {
    const compacted = compactConversationHistory(
      [
        { role: "user", content: "old".repeat(200) },
        { role: "assistant", content: "middle".repeat(100) },
        { role: "user", content: "latest instruction" },
      ],
      120
    );
    expect(compacted[compacted.length - 1]?.content).toBe("latest instruction");

    const cache = new RunContextCache();
    const loader = vi.fn(async () => "content");
    await cache.read("src/App.tsx", loader);
    await cache.read("SRC\\APP.TSX", loader);
    expect(loader).toHaveBeenCalledTimes(1);
    cache.invalidate(["src/App.tsx"]);
    await cache.read("src/App.tsx", loader);
    expect(loader).toHaveBeenCalledTimes(2);
  });
});

describe("incremental streaming and generation profiles", () => {
  it("captures a split tool call without retaining unrelated reasoning", () => {
    const parser = new IncrementalToolPreview();
    parser.push("reasoning before tool <tool_");
    parser.push(
      'call name="write_file"><arg name="path">src/live.ts</arg>' +
        '<arg name="content"><![CDATA[const value = '
    );
    expect(parser.parse()?.arguments.content).toContain("const value =");
    parser.push("42;]]></arg></tool_call>");
    const parsed = parser.parse();
    expect(parsed?.name).toBe("write_file");
    expect(parsed?.arguments.path).toBe("src/live.ts");
    expect(parsed?.arguments.content).toBe("const value = 42;");
  });

  it("uses deterministic low-temperature coder and repair profiles", () => {
    expect(generationProfileConfig("coder")).toEqual({
      temperature: 0.1,
      maxTokens: 32768,
    });
    expect(generationProfileConfig("repair").temperature).toBeLessThanOrEqual(
      generationProfileConfig("coder").temperature
    );
  });
});
