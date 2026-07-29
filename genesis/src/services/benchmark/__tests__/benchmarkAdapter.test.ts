import { describe, expect, it } from "vitest";
import type { AgentRunTelemetryReport } from "../../agent/observability";
import { mutationTargetPaths } from "../../agent/agent";
import {
  BenchmarkAdapterBootstrap,
  workspaceGlobMatches,
} from "../benchmarkAdapter";

const request = {
  schema_version: 1 as const,
  run_id: "run-1",
  task_id: "task-1",
  model_request: "Fix the bug",
  model: "local-model",
  workspace: "C:/tmp/workspace",
  result_path: "C:/tmp/result.json",
  telemetry_path: "C:/tmp/telemetry.json",
  timeout_seconds: 300,
  allowed_change_globs: ["src/**", "tests/**"],
};
const providerIdentity = {
  modelId: "local-model",
  providerType: "genesis",
  endpointSha256: "a".repeat(64),
};

function telemetryReport(): AgentRunTelemetryReport {
  return {
    schemaVersion: 1,
    runId: "telemetry-run",
    model: "local-model",
    startedAt: 1_000,
    endedAt: 2_000,
    durationMs: 1_000,
    status: "completed",
    finalPhase: "completed",
    phaseTimings: [],
    toolCalls: [
      {
        id: "tool-1",
        name: "read_file",
        startedAt: 1_100,
        endedAt: 1_150,
        durationMs: 50,
        success: true,
        arguments: { path: "src/app.ts" },
      },
      {
        id: "tool-2",
        name: "edit_file",
        startedAt: 1_200,
        endedAt: 1_300,
        durationMs: 100,
        success: true,
        arguments: {
          path: "src/app.ts",
          content: "[CONTENT chars=20 hash=abc]",
        },
      },
    ],
    modelCalls: [],
    failures: [],
    fallbackReasons: [],
    counters: {
      toolCalls: 2,
      toolFailures: 0,
      modelCalls: 1,
      modelFailures: 0,
      promptTokens: 800,
      completionTokens: 200,
      replans: 2,
      diagnosticsRetries: 1,
      userUndoCount: 0,
      droppedToolCalls: 0,
      droppedModelCalls: 0,
      droppedFailures: 0,
    },
  };
}

describe("BenchmarkAdapterBootstrap contract", () => {
  it("validates a benchmark request strictly", () => {
    expect(
      BenchmarkAdapterBootstrap.parseRequest(JSON.stringify(request))
    ).toEqual(request);
    expect(() =>
      BenchmarkAdapterBootstrap.parseRequest(
        JSON.stringify({ ...request, timeout_seconds: 0 })
      )
    ).toThrow(/invalid schema or timeout/);
    expect(() =>
      BenchmarkAdapterBootstrap.parseRequest(
        JSON.stringify({ ...request, result_path: "" })
      )
    ).toThrow(/result_path/);
    expect(() =>
      BenchmarkAdapterBootstrap.parseRequest(
        JSON.stringify({
          ...request,
          telemetry_path: request.result_path,
        })
      )
    ).toThrow(/must differ/);
    expect(() =>
      BenchmarkAdapterBootstrap.parseRequest(
        JSON.stringify({ ...request, allowed_change_globs: ["../escape/**"] })
      )
    ).toThrow(/allowed-change globs/);
    expect(() =>
      BenchmarkAdapterBootstrap.parseRequest(
        JSON.stringify({ ...request, allowed_change_globs: ["src/[ab].ts"] })
      )
    ).toThrow(/allowed-change globs/);
  });

  it("uses segment-aware glob semantics matching the harness", () => {
    expect(workspaceGlobMatches("src/app.ts", "src/*.ts")).toBe(true);
    expect(workspaceGlobMatches("src/nested/app.ts", "src/*.ts")).toBe(false);
    expect(workspaceGlobMatches("src/nested/app.ts", "src/**/*.ts")).toBe(true);
    expect(workspaceGlobMatches("test/a.py", "test/?.py")).toBe(true);
  });

  it("authorizes both source and destination for move mutations", () => {
    const paths = mutationTargetPaths(
      "move_file",
      {
        old_path: "src/a.ts",
        new_path: "private/a.ts",
        path: "src/a.ts",
      },
      "C:/workspace"
    ).map((path) => path.replace(/\\/g, "/"));

    expect(paths).toContain("C:/workspace/src/a.ts");
    expect(paths).toContain("C:/workspace/private/a.ts");
    expect(paths).toHaveLength(2);
  });

  it("maps real telemetry counters and first mutation into adapter metrics", () => {
    const result = BenchmarkAdapterBootstrap.toAdapterResult(
      request,
      telemetryReport(),
      null,
      providerIdentity
    );

    expect(result.status).toBe("completed");
    expect(result.provider_type).toBe("genesis");
    expect(result.first_valid_edit_ms).toBe(300);
    expect(result.replans).toBe(2);
    expect(result.diagnostics_retries).toBe(1);
    expect(result.input_tokens).toBe(800);
    expect(result.output_tokens).toBe(200);
    expect(result.tool_calls).toHaveLength(2);
    expect(result.tool_calls[1].fingerprint).toMatch(/^edit_file:/);
  });

  it("forces timed-out telemetry to aborted status", () => {
    const result = BenchmarkAdapterBootstrap.toAdapterResult(
      request,
      telemetryReport(),
      "timeout",
      providerIdentity
    );

    expect(result.status).toBe("aborted");
    expect(result.error).toBe("timeout");
  });
});
