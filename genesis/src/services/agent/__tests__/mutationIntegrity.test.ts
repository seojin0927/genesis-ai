import { describe, expect, it } from "vitest";
import { gateToolCall, isEntryPath } from "../implementPhase";
import { ResponseParser } from "../parser";
import type { ExecutionPlan } from "../planner";

const plan: ExecutionPlan = {
  rationale: "Create and wire a feature",
  files_to_modify: ["src/Feature.tsx", "src/App.tsx"],
  tasks: [
    {
      id: "create-feature",
      title: "Create feature",
      status: "pending",
      filePath: "src/Feature.tsx",
      role: "create",
    },
    {
      id: "wire-feature",
      title: "Wire feature",
      status: "pending",
      filePath: "src/App.tsx",
      role: "wire",
    },
  ],
};

describe("mutation integrity boundaries", () => {
  it("keeps incomplete XML tool calls preview-only", () => {
    const incomplete = [
      '<tool_call name="write_file">',
      '<arg name="path">src/Feature.tsx</arg>',
      '<arg name="content"><![CDATA[export function Feature() {',
      "  return <main>Feature</main>;",
      "}]]></arg>",
    ].join("\n");

    expect(ResponseParser.parseToolCalls(incomplete)).toEqual([]);
  });

  it("parses complete XML tool calls", () => {
    const complete = [
      '<tool_call name="write_file">',
      '<arg name="path">src/Feature.tsx</arg>',
      '<arg name="content"><![CDATA[export function Feature() {',
      "  return <main>Feature</main>;",
      "}]]></arg>",
      "</tool_call>",
    ].join("\n");

    expect(ResponseParser.parseToolCalls(complete)).toEqual([
      {
        name: "write_file",
        arguments: {
          path: "src/Feature.tsx",
          content:
            "export function Feature() {\n  return <main>Feature</main>;\n}",
        },
      },
    ]);
  });

  it("keeps fenced XML protocol out of the live file preview", () => {
    const streaming = [
      "```xml",
      '<tool_call name="write_file">',
      '<arg name="path">src/Feature.tsx</arg>',
      '<arg name="content"><![CDATA[export function Feature() {',
      "  return <main>Feature</main>;",
      "}]]></arg>",
    ].join("\n");

    const parsed = ResponseParser.parseStreamingToolCall(streaming);
    expect(parsed?.arguments.path).toBe("src/Feature.tsx");
    expect(parsed?.arguments.content).toBe(
      "export function Feature() {\n  return <main>Feature</main>;\n}"
    );
    expect(parsed?.arguments.content).not.toContain("<tool_call");
    expect(parsed?.arguments.content).not.toContain("<![CDATA[");
  });

  it("extracts source when a malformed fenced stream starts at arg tags", () => {
    const streaming = [
      "Writing src/engine/loop.ts",
      "```xml",
      '<arg name="overwrite">false</arg>',
      '<arg name="content"><![CDATA[',
      "export class SimulationLoop {",
      "  start(): void { requestAnimationFrame(() => undefined); }",
      "}",
    ].join("\n");

    const parsed = ResponseParser.parseStreamingToolCall(streaming);
    expect(parsed?.arguments.path).toBe("src/engine/loop.ts");
    expect(parsed?.arguments.content).toContain(
      "export class SimulationLoop"
    );
    expect(parsed?.arguments.content).not.toContain("<arg");
    expect(parsed?.arguments.content).not.toContain("<![CDATA[");
  });

  it("does not execute malformed JSON recovered from partial code", () => {
    const malformed =
      '{"name":"write_file","arguments":{"path":"src/Feature.tsx","content":"const label = "Feature";"}}';

    expect(ResponseParser.parseJsonToolCalls(malformed)).toEqual([]);
  });

  it("does not promote incomplete XML through markdown fallback", () => {
    const incompleteProtocol = [
      "Use locked paths.",
      "```xml",
      '<tool_call name="write_file">',
      '<arg name="path">src/features/demo/index.ts</arg>',
      '<arg name="content"><![CDATA[export * from "./types";',
      "```",
    ].join("\n");

    expect(
      ResponseParser.resolveToolCalls(undefined, incompleteProtocol)
    ).toEqual([]);
  });

  it("distinguishes nested feature barrels from application entries", () => {
    expect(isEntryPath("src/App.tsx")).toBe(true);
    expect(isEntryPath("src/main.tsx")).toBe(true);
    expect(isEntryPath("src/features/demo/index.ts")).toBe(false);
  });

  it("rejects empty mutation paths instead of injecting a planned file", () => {
    const result = gateToolCall({
      phase: "create",
      intent: "implement",
      toolName: "write_file",
      path: "",
      plan,
      changedFiles: [],
      toRel: (path) => path,
      allowOverwritePaths: new Set(),
      fileExists: false,
    });

    expect(result.ok).toBe(false);
    expect(result.error).toContain("[PATH_REQUIRED]");
    expect("injectPath" in result).toBe(false);
  });

  it("exposes only the active create task as a mutation target", () => {
    const multiCreatePlan: ExecutionPlan = {
      ...plan,
      files_to_modify: [
        "src/Feature.tsx",
        "src/FeatureStore.ts",
        "src/App.tsx",
      ],
      tasks: [
        plan.tasks[0],
        {
          id: "create-store",
          title: "Create feature store",
          status: "pending",
          filePath: "src/FeatureStore.ts",
          role: "create",
        },
        plan.tasks[1],
      ],
    };
    const result = gateToolCall({
      phase: "create",
      intent: "implement",
      toolName: "write_file",
      path: "src/FeatureStore.ts",
      plan: multiCreatePlan,
      changedFiles: [],
      toRel: (path) => path,
      allowOverwritePaths: new Set(),
      fileExists: false,
    });

    expect(result.ok).toBe(false);
    expect(result.error).toContain("[ACTIVE_TASK_REQUIRED]");
    expect(result.error).toContain("src/Feature.tsx");
  });

  it("allows write_file on a MISSING entry during wire (greenfield App.tsx)", () => {
    const wiredPlan: ExecutionPlan = {
      ...plan,
      tasks: [
        { ...plan.tasks[0], status: "done" },
        { ...plan.tasks[1], status: "pending" },
      ],
    };
    const result = gateToolCall({
      phase: "wire",
      intent: "implement",
      toolName: "write_file",
      path: "src/App.tsx",
      plan: wiredPlan,
      changedFiles: ["src/Feature.tsx"],
      toRel: (path) => path,
      allowOverwritePaths: new Set(),
      fileExists: false,
    });

    expect(result.ok).toBe(true);
  });

  it("still forbids write_file on an EXISTING entry during wire", () => {
    const wiredPlan: ExecutionPlan = {
      ...plan,
      tasks: [
        { ...plan.tasks[0], status: "done" },
        { ...plan.tasks[1], status: "pending" },
      ],
    };
    const result = gateToolCall({
      phase: "wire",
      intent: "implement",
      toolName: "write_file",
      path: "src/App.tsx",
      plan: wiredPlan,
      changedFiles: ["src/Feature.tsx"],
      toRel: (path) => path,
      allowOverwritePaths: new Set(),
      fileExists: true,
    });

    expect(result.ok).toBe(false);
    expect(result.error).toContain("[WIRE_REQUIRED]");
    expect(result.error).toMatch(/existing entry|edit_file|replace_lines/i);
  });
});
