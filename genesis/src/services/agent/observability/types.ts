export type AgentRunPhase =
  | "initializing"
  | "routing"
  | "context"
  | "planning"
  | "executing"
  | "verifying"
  | "completed"
  | "failed"
  | "aborted";

export type AgentRunStatus = "completed" | "failed" | "aborted";

export type TokenMeasurementSource = "provider" | "estimated";

export interface PhaseTiming {
  phase: AgentRunPhase;
  startedAt: number;
  endedAt: number;
  durationMs: number;
}

export interface SafeToolArguments {
  [key: string]: string | number | boolean | null | SafeToolArguments;
}

export interface ToolCallTelemetry {
  id: string;
  name: string;
  startedAt: number;
  endedAt: number;
  durationMs: number;
  success: boolean;
  arguments: SafeToolArguments;
  errorCode?: string;
  errorMessage?: string;
}

export interface ModelCallTelemetry {
  id: string;
  stage: string;
  startedAt: number;
  endedAt: number;
  durationMs: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  tokenSource: TokenMeasurementSource;
  ttftModelMs?: number;
  ttftServerMs?: number;
  ttftClientMs?: number;
  tps?: number;
  chunkCount?: number;
  finishReason?: string;
  success: boolean;
  errorMessage?: string;
}

export interface AgentFailureTelemetry {
  code: string;
  message: string;
  recoverable: boolean;
  phase: AgentRunPhase;
  timestamp: number;
}

export interface AgentRunTelemetryReport {
  schemaVersion: 1;
  runId: string;
  sessionId?: string;
  model: string;
  workspaceId?: string;
  startedAt: number;
  endedAt: number;
  durationMs: number;
  status: AgentRunStatus;
  finalPhase: AgentRunPhase;
  phaseTimings: PhaseTiming[];
  toolCalls: ToolCallTelemetry[];
  modelCalls: ModelCallTelemetry[];
  failures: AgentFailureTelemetry[];
  fallbackReasons: string[];
  counters: {
    toolCalls: number;
    toolFailures: number;
    modelCalls: number;
    modelFailures: number;
    promptTokens: number;
    completionTokens: number;
    replans: number;
    diagnosticsRetries: number;
    userUndoCount: number;
    droppedToolCalls: number;
    droppedModelCalls: number;
    droppedFailures: number;
  };
}

export interface AgentRunTelemetryOptions {
  runId: string;
  sessionId?: string;
  model: string;
  startedAt?: number;
  now?: () => number;
  maxToolCalls?: number;
  maxModelCalls?: number;
  maxFailures?: number;
}

export interface ModelCallObservation {
  stage: string;
  startedAt: number;
  prompt: string;
  completion: string;
  success: boolean;
  error?: unknown;
  finishReason?: string;
  ttftModelMs?: number;
  ttftServerMs?: number;
  ttftClientMs?: number;
  tps?: number;
}

export type ModelCallObserver = (observation: ModelCallObservation) => void;
