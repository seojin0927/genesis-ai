import { describe, expect, it } from "vitest";
import {
  AgentRunTelemetry,
  estimateTelemetryTokens,
  sanitizeTelemetryError,
  sanitizeToolArguments,
} from "../index";

describe("AgentRunTelemetry", () => {
  it("tracks phase, tool, model, and terminal timings deterministically", () => {
    let now = 1_000;
    const telemetry = new AgentRunTelemetry({
      runId: "run-1",
      sessionId: "chat-1",
      model: "local-model",
      now: () => now,
    });

    now = 1_025;
    telemetry.transition("routing");
    now = 1_075;
    telemetry.transition("planning");

    telemetry.recordToolCall({
      name: "read_file",
      arguments: { path: "src/App.tsx" },
      startedAt: 1_080,
      endedAt: 1_100,
      success: true,
    });
    telemetry.recordModelCall({
      stage: "agent_loop",
      startedAt: 1_110,
      endedAt: 1_190,
      promptTokens: 120,
      completionTokens: 30,
      success: true,
      finishReason: "stop",
    });
    telemetry.incrementReplans();
    telemetry.incrementDiagnosticsRetries();

    now = 1_250;
    const report = telemetry.finish("completed");

    expect(report.status).toBe("completed");
    expect(report.durationMs).toBe(250);
    expect(report.phaseTimings).toEqual([
      {
        phase: "initializing",
        startedAt: 1_000,
        endedAt: 1_025,
        durationMs: 25,
      },
      {
        phase: "routing",
        startedAt: 1_025,
        endedAt: 1_075,
        durationMs: 50,
      },
      {
        phase: "planning",
        startedAt: 1_075,
        endedAt: 1_250,
        durationMs: 175,
      },
      {
        phase: "completed",
        startedAt: 1_250,
        endedAt: 1_250,
        durationMs: 0,
      },
    ]);
    expect(report.toolCalls[0].durationMs).toBe(20);
    expect(report.modelCalls[0].durationMs).toBe(80);
    expect(report.counters).toMatchObject({
      toolCalls: 1,
      toolFailures: 0,
      modelCalls: 1,
      modelFailures: 0,
      promptTokens: 120,
      completionTokens: 30,
      replans: 1,
      diagnosticsRetries: 1,
      userUndoCount: 0,
      droppedToolCalls: 0,
      droppedModelCalls: 0,
      droppedFailures: 0,
    });
  });

  it("isolates concurrent run state without a process-wide current run", () => {
    const first = new AgentRunTelemetry({
      runId: "first",
      model: "model-a",
      startedAt: 10,
      now: () => 20,
    });
    const second = new AgentRunTelemetry({
      runId: "second",
      model: "model-b",
      startedAt: 10,
      now: () => 30,
    });

    first.recordFailure("FIRST_ONLY", "first failed", false);
    second.recordFallback("second fallback");

    const firstReport = first.finish("failed", 40);
    const secondReport = second.finish("completed", 50);

    expect(firstReport.failures).toHaveLength(1);
    expect(firstReport.fallbackReasons).toHaveLength(0);
    expect(secondReport.failures).toHaveLength(0);
    expect(secondReport.fallbackReasons).toHaveLength(1);
    expect(secondReport.fallbackReasons[0]).toMatch(/^\[ERROR category=unknown/);
  });

  it("returns an immutable copy when finish is called repeatedly", () => {
    const telemetry = new AgentRunTelemetry({
      runId: "idempotent",
      model: "model",
      startedAt: 100,
      now: () => 200,
    });
    const first = telemetry.finish("completed", 200);
    first.phaseTimings.length = 0;

    const second = telemetry.finish("failed", 300);
    expect(second.status).toBe("completed");
    expect(second.endedAt).toBe(200);
    expect(second.phaseTimings.length).toBeGreaterThan(0);
  });

  it("reports telemetry records dropped by configured bounds", () => {
    const telemetry = new AgentRunTelemetry({
      runId: "bounded",
      model: "model",
      startedAt: 0,
      now: () => 10,
      maxToolCalls: 1,
      maxModelCalls: 1,
      maxFailures: 1,
    });
    const tool = {
      name: "read_file",
      arguments: { path: "src/a.ts" },
      startedAt: 1,
      endedAt: 2,
      success: true,
    };
    telemetry.recordToolCall(tool);
    telemetry.recordToolCall(tool);
    telemetry.recordModelCall({
      stage: "loop",
      startedAt: 1,
      endedAt: 2,
      promptTokens: 1,
      completionTokens: 1,
      success: true,
    });
    telemetry.recordModelCall({
      stage: "loop",
      startedAt: 2,
      endedAt: 3,
      promptTokens: 1,
      completionTokens: 1,
      success: true,
    });
    telemetry.recordFailure("ONE", "one", true);
    telemetry.recordFailure("TWO", "two", true);

    const report = telemetry.finish("failed");
    expect(report.counters.droppedToolCalls).toBe(1);
    expect(report.counters.droppedModelCalls).toBe(1);
    expect(report.counters.droppedFailures).toBe(1);
  });
});

describe("telemetry redaction", () => {
  it("redacts secrets and fingerprints source content", () => {
    const safe = sanitizeToolArguments({
      path: "src\\App.tsx",
      content: "export const secret = 1;",
      apiKey: "sk-abcdefghijklmnopqrstuvwxyz",
      query: "password reset implementation",
      nested: { password: "do-not-store" },
    });

    expect(safe.path).toMatch(/^\[PATH hash=/);
    expect(safe.content).toMatch(/^\[CONTENT chars=24 hash=/);
    expect(safe.apiKey).toBe("[REDACTED]");
    expect(safe.query).toMatch(/^\[CONTENT chars=29 hash=/);
    expect(safe.nested).toEqual({ password: "[REDACTED]" });
  });

  it("redacts provider tokens from error strings", () => {
    const safe = sanitizeTelemetryError(
      'Authorization: Bearer abcdefghijklmnop api_key="visible-secret" sk-abcdefghijklmnopqrstuvwxyz AKIAIOSFODNN7EXAMPLE eyJheader123.payload123.signature123 C:\\Users\\person\\secret.txt'
    );
    expect(safe).not.toContain("abcdefghijklmnop");
    expect(safe).not.toContain("visible-secret");
    expect(safe).not.toContain("sk-abcdefghijklmnopqrstuvwxyz");
    expect(safe).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(safe).not.toContain("person");
  });

  it("replaces absolute workspace prefixes in tool paths", () => {
    const safe = sanitizeToolArguments(
      { path: "C:\\Users\\person\\project\\src\\App.tsx" },
      "C:\\Users\\person\\project"
    );
    expect(safe.path).toMatch(/^\[WORKSPACE_PATH hash=/);
  });

  it("uses opaque stable-in-session fingerprints instead of reversible hashes", () => {
    const first = sanitizeToolArguments({ query: "private implementation detail" });
    const repeated = sanitizeToolArguments({ query: "private implementation detail" });
    const different = sanitizeToolArguments({ query: "another private detail" });

    expect(first.query).toBe(repeated.query);
    expect(first.query).not.toBe(different.query);
    expect(String(first.query)).not.toContain("private implementation detail");
    expect(String(first.query)).toMatch(/hash=[a-f0-9]{32}/);
  });

  it("estimates non-ASCII text more conservatively than ASCII", () => {
    expect(estimateTelemetryTokens("가나다라마바사아")).toBeGreaterThan(
      estimateTelemetryTokens("abcdefgh")
    );
  });
});
