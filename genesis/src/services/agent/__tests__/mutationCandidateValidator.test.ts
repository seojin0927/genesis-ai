import { describe, expect, it } from "vitest";
import {
  assertMutationCandidate,
  isPreservableExistingImplementation,
  validateMutationCandidate,
} from "../mutationCandidateValidator";
import { PromptManager } from "../promptManager";

const base = {
  intent: "implement",
  request: "Build a production task store",
  tier: "product" as const,
  role: "create" as const,
};

describe("MutationCandidateValidator", () => {
  it("rejects common business-logic placeholders before persistence", () => {
    for (const placeholder of [
      "// Add your business logic here",
      "// Add your simulation loop here",
      "// Add your performance utilities here",
      "// Initialize your state and actions here",
    ]) {
      const result = validateMutationCandidate({
        ...base,
        path: "src/features/tasks/store.ts",
        content: `export function createStore() {\n  ${placeholder}\n}`,
      });

      expect(result.accepted, placeholder).toBe(false);
      expect(result.issues.map((issue) => issue.code), placeholder).toContain(
        "PLACEHOLDER_CONTENT"
      );
    }
  });

  it("rejects empty and comment-only required function bodies", () => {
    for (const content of [
      "export function run() {}",
      "export function initialize() {\n  // configuration\n}",
    ]) {
      const result = validateMutationCandidate({
        ...base,
        path: "src/engine/loop.ts",
        content,
      });
      expect(result.accepted).toBe(false);
      expect(result.issues.map((issue) => issue.code)).toContain(
        "INCOMPLETE_BODY"
      );
    }
  });

  it("rejects protocol markup masquerading as source", () => {
    expect(() =>
      assertMutationCandidate({
        ...base,
        path: "src/features/tasks/store.ts",
        content:
          '<tool_call name="write_file"><arg name="content">source</arg></tool_call>',
      })
    ).toThrow("[CANDIDATE_REJECTED]");
  });

  it("accepts a complete state module", () => {
    const content = [
      "export interface TaskState {",
      "  items: string[];",
      "}",
      "const state: TaskState = { items: [] };",
      "export function getState(): TaskState {",
      "  return { items: [...state.items] };",
      "}",
      "export function setState(items: string[]): void {",
      "  state.items = [...items];",
      "}",
    ].join("\n");

    expect(
      validateMutationCandidate({
        ...base,
        path: "src/features/tasks/store.ts",
        content,
      })
    ).toEqual({ accepted: true, issues: [] });
  });

  it("does not prime the model with copyable placeholder payloads", () => {
    const protocolNudge = PromptManager.getJsonToolNudgeExample("implement", [
      "src/engine/loop.ts",
    ]);
    const repairNudge = PromptManager.getStubRewriteNudge([
      "src/engine/loop.ts",
    ]);

    expect(protocolNudge).not.toContain("your FULL working file content here");
    expect(repairNudge).not.toContain("/* full implementation */");
    expect(repairNudge).toContain("executable domain logic");
  });

  it("preserves concise real existing code but not instructional scaffolds", () => {
    const existing = [
      "export function clampDelta(delta: number): number {",
      "  const finite = Number.isFinite(delta) ? delta : 0;",
      "  const nonNegative = Math.max(0, finite);",
      "  return Math.min(nonNegative, 100);",
      "}",
    ].join("\n");
    const scaffold = [
      "export function clampDelta(delta: number): number {",
      "  // Add your performance utilities here",
      "  return delta;",
      "}",
    ].join("\n");

    expect(
      isPreservableExistingImplementation("src/engine/perf.ts", existing)
    ).toBe(true);
    expect(
      isPreservableExistingImplementation("src/engine/perf.ts", scaffold)
    ).toBe(false);
  });
});
