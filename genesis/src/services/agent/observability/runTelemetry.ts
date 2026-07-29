import {
  hashTelemetryText,
  sanitizeTelemetryError,
  sanitizeToolArguments,
} from "./redaction";
import type {
  AgentFailureTelemetry,
  AgentRunPhase,
  AgentRunStatus,
  AgentRunTelemetryOptions,
  AgentRunTelemetryReport,
  ModelCallTelemetry,
  PhaseTiming,
  TokenMeasurementSource,
  ToolCallTelemetry,
} from "./types";

interface ToolCallInput {
  name: string;
  arguments: Record<string, unknown>;
  startedAt: number;
  endedAt?: number;
  success: boolean;
  error?: unknown;
  errorCode?: string;
}

interface ModelCallInput {
  stage: string;
  startedAt: number;
  endedAt?: number;
  promptTokens: number;
  completionTokens: number;
  tokenSource?: TokenMeasurementSource;
  ttftModelMs?: number;
  ttftServerMs?: number;
  ttftClientMs?: number;
  tps?: number;
  chunkCount?: number;
  finishReason?: string | null;
  success: boolean;
  error?: unknown;
}

const TERMINAL_PHASES = new Set<AgentRunPhase>([
  "completed",
  "failed",
  "aborted",
]);

export class AgentRunTelemetry {
  private readonly runId: string;
  private readonly sessionId?: string;
  private readonly model: string;
  private readonly startedAt: number;
  private readonly now: () => number;
  private readonly maxToolCalls: number;
  private readonly maxModelCalls: number;
  private readonly maxFailures: number;
  private workspaceId?: string;
  private workspaceRoot?: string;
  private phase: AgentRunPhase = "initializing";
  private phaseStartedAt: number;
  private readonly phaseTimings: PhaseTiming[] = [];
  private readonly toolCalls: ToolCallTelemetry[] = [];
  private readonly modelCalls: ModelCallTelemetry[] = [];
  private readonly failures: AgentFailureTelemetry[] = [];
  private readonly fallbackReasons: string[] = [];
  private replans = 0;
  private diagnosticsRetries = 0;
  private userUndoCount = 0;
  private droppedToolCalls = 0;
  private droppedModelCalls = 0;
  private droppedFailures = 0;
  private finishedReport: AgentRunTelemetryReport | null = null;
  private sequence = 0;

  constructor(options: AgentRunTelemetryOptions) {
    this.runId = options.runId;
    this.sessionId = options.sessionId;
    this.model = options.model;
    this.now = options.now ?? Date.now;
    this.startedAt = options.startedAt ?? this.now();
    this.phaseStartedAt = this.startedAt;
    this.maxToolCalls = options.maxToolCalls ?? 500;
    this.maxModelCalls = options.maxModelCalls ?? 500;
    this.maxFailures = options.maxFailures ?? 100;
  }

  setWorkspace(projectRoot: string): void {
    if (!projectRoot) return;
    this.workspaceRoot = projectRoot;
    this.workspaceId = hashTelemetryText(
      projectRoot.replace(/\\/g, "/").toLowerCase()
    );
  }

  transition(nextPhase: AgentRunPhase, timestamp = this.now()): void {
    if (this.finishedReport || this.phase === nextPhase) return;
    this.closeCurrentPhase(timestamp);
    this.phase = nextPhase;
    this.phaseStartedAt = timestamp;
  }

  recordToolCall(input: ToolCallInput): void {
    if (this.finishedReport) return;
    if (this.toolCalls.length >= this.maxToolCalls) {
      this.droppedToolCalls += 1;
      return;
    }
    const endedAt = input.endedAt ?? this.now();
    this.toolCalls.push({
      id: this.nextId("tool"),
      name: input.name,
      startedAt: input.startedAt,
      endedAt,
      durationMs: Math.max(0, endedAt - input.startedAt),
      success: input.success,
      arguments: sanitizeToolArguments(input.arguments, this.workspaceRoot),
      errorCode: input.errorCode,
      errorMessage:
        input.error === undefined
          ? undefined
          : sanitizeTelemetryError(input.error),
    });
  }

  recordModelCall(input: ModelCallInput): void {
    if (this.finishedReport) return;
    if (this.modelCalls.length >= this.maxModelCalls) {
      this.droppedModelCalls += 1;
      return;
    }
    const endedAt = input.endedAt ?? this.now();
    const promptTokens = Math.max(0, Math.floor(input.promptTokens));
    const completionTokens = Math.max(0, Math.floor(input.completionTokens));
    this.modelCalls.push({
      id: this.nextId("model"),
      stage: input.stage,
      startedAt: input.startedAt,
      endedAt,
      durationMs: Math.max(0, endedAt - input.startedAt),
      promptTokens,
      completionTokens,
      totalTokens: promptTokens + completionTokens,
      tokenSource: input.tokenSource ?? "estimated",
      ttftModelMs: input.ttftModelMs,
      ttftServerMs: input.ttftServerMs,
      ttftClientMs: input.ttftClientMs,
      tps: input.tps,
      chunkCount: input.chunkCount,
      finishReason: input.finishReason ?? undefined,
      success: input.success,
      errorMessage:
        input.error === undefined
          ? undefined
          : sanitizeTelemetryError(input.error),
    });
  }

  recordFailure(
    code: string,
    error: unknown,
    recoverable: boolean,
    timestamp = this.now()
  ): void {
    if (this.finishedReport) return;
    if (this.failures.length >= this.maxFailures) {
      this.droppedFailures += 1;
      return;
    }
    this.failures.push({
      code,
      message: sanitizeTelemetryError(error),
      recoverable,
      phase: this.phase,
      timestamp,
    });
  }

  recordFallback(reason: string): void {
    if (this.finishedReport || this.fallbackReasons.length >= this.maxFailures) {
      return;
    }
    this.fallbackReasons.push(sanitizeTelemetryError(reason));
  }

  getCompletionTokens(): number {
    return this.modelCalls.reduce((sum, item) => sum + item.completionTokens, 0);
  }

  incrementReplans(): void {
    if (!this.finishedReport) this.replans += 1;
  }

  incrementDiagnosticsRetries(): void {
    if (!this.finishedReport) this.diagnosticsRetries += 1;
  }

  incrementUserUndoCount(): void {
    if (!this.finishedReport) this.userUndoCount += 1;
  }

  finish(status: AgentRunStatus, timestamp = this.now()): AgentRunTelemetryReport {
    if (this.finishedReport) return structuredClone(this.finishedReport);

    const terminalPhase: AgentRunPhase =
      status === "completed"
        ? "completed"
        : status === "aborted"
          ? "aborted"
          : "failed";
    this.transition(terminalPhase, timestamp);
    this.closeCurrentPhase(timestamp);

    const toolFailures = this.toolCalls.filter((item) => !item.success).length;
    const modelFailures = this.modelCalls.filter((item) => !item.success).length;
    const promptTokens = this.modelCalls.reduce(
      (sum, item) => sum + item.promptTokens,
      0
    );
    const completionTokens = this.modelCalls.reduce(
      (sum, item) => sum + item.completionTokens,
      0
    );

    this.finishedReport = {
      schemaVersion: 1,
      runId: this.runId,
      sessionId: this.sessionId,
      model: this.model,
      workspaceId: this.workspaceId,
      startedAt: this.startedAt,
      endedAt: timestamp,
      durationMs: Math.max(0, timestamp - this.startedAt),
      status,
      finalPhase: terminalPhase,
      phaseTimings: [...this.phaseTimings],
      toolCalls: [...this.toolCalls],
      modelCalls: [...this.modelCalls],
      failures: [...this.failures],
      fallbackReasons: [...this.fallbackReasons],
      counters: {
        toolCalls: this.toolCalls.length,
        toolFailures,
        modelCalls: this.modelCalls.length,
        modelFailures,
        promptTokens,
        completionTokens,
        replans: this.replans,
        diagnosticsRetries: this.diagnosticsRetries,
        userUndoCount: this.userUndoCount,
        droppedToolCalls: this.droppedToolCalls,
        droppedModelCalls: this.droppedModelCalls,
        droppedFailures: this.droppedFailures,
      },
    };
    return structuredClone(this.finishedReport);
  }

  getPhase(): AgentRunPhase {
    return this.phase;
  }

  private closeCurrentPhase(endedAt: number): void {
    if (TERMINAL_PHASES.has(this.phase) && this.phaseTimings.some(
      (timing) => timing.phase === this.phase && timing.startedAt === this.phaseStartedAt
    )) {
      return;
    }
    this.phaseTimings.push({
      phase: this.phase,
      startedAt: this.phaseStartedAt,
      endedAt,
      durationMs: Math.max(0, endedAt - this.phaseStartedAt),
    });
  }

  private nextId(prefix: string): string {
    this.sequence += 1;
    return `${this.runId}:${prefix}:${this.sequence}`;
  }
}
