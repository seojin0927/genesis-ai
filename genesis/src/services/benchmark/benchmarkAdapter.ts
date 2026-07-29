import { invoke } from "@tauri-apps/api/core";
import { AIAgent, type AgentProgressLog } from "../agent/agent";
import { ApprovalManager } from "../agent/approvalManager";
import {
  hashTelemetryText,
  sanitizeTelemetryError,
  sanitizeToolArguments,
  type AgentRunTelemetryReport,
} from "../agent/observability";
import { SessionManager } from "../agent/sessionManager";
import { WorkspaceStateMachine } from "../agent/workspaceState";
import { LLMProviderService } from "../llmProviderService";
import { ProjectIndexer } from "../project/projectIndexer";
import { ProjectManager } from "../project/projectManager";
import { Workspace } from "../project/workspace";

export interface BenchmarkRequest {
  schema_version: 1;
  run_id: string;
  task_id: string;
  model_request: string;
  model: string | null;
  workspace: string;
  result_path: string;
  telemetry_path: string;
  timeout_seconds: number;
  allowed_change_globs: string[];
}

export interface BenchmarkAdapterResult {
  schema_version: 1;
  run_id: string;
  task_id: string;
  model_id: string;
  provider_type: string;
  provider_endpoint_sha256: string;
  status: "completed" | "failed" | "aborted";
  started_at_ms: number;
  ended_at_ms: number;
  first_valid_edit_ms: number | null;
  ttft_model_ms: number | null;
  ttft_server_ms: number | null;
  ttft_client_ms: number | null;
  tps: number | null;
  fallbacks: number;
  replans: number;
  diagnostics_retries: number;
  input_tokens: number;
  output_tokens: number;
  user_undo_count: number;
  dropped_tool_calls: number;
  dropped_model_calls: number;
  dropped_failures: number;
  tool_calls: Array<{
    name: string;
    fingerprint: string;
    success: boolean;
  }>;
  model_calls_by_stage: Record<
    string,
    { prompt_tokens: number; completion_tokens: number; calls: number }
  >;
  error: string | null;
}

export interface BenchmarkProviderIdentity {
  modelId: string;
  providerType: string;
  endpointSha256: string;
}

const MUTATING_TOOLS = new Set([
  "write_file",
  "create_file",
  "edit_file",
  "patch_file",
  "insert_lines",
  "replace_lines",
  "delete_file",
  "rename_file",
  "move_file",
  "revert_file",
]);

class BenchmarkTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BenchmarkTimeoutError";
  }
}

export class BenchmarkAdapterBootstrap {
  private static startPromise: Promise<boolean> | null = null;

  static startIfRequested(agent: AIAgent): Promise<boolean> {
    if (!this.startPromise) {
      this.startPromise = this.runIfRequested(agent);
    }
    return this.startPromise;
  }

  private static async runIfRequested(agent: AIAgent): Promise<boolean> {
    const requestRaw = await invoke<string | null>(
      "read_benchmark_request"
    );
    if (!requestRaw) return false;

    let exitCode = 1;
    let request: BenchmarkRequest | null = null;
    const bootstrapStartedAt = Date.now();
    try {
      request = this.parseRequest(requestRaw);
      const result = await this.executeRequest(agent, request);
      await invoke("write_benchmark_artifact", {
        kind: "result",
        content: JSON.stringify(result, null, 2),
      });
      exitCode = result.status === "completed" ? 0 : 2;
    } catch (error) {
      console.error("[BenchmarkAdapter] fatal:", error);
      if (request) {
        const parsedRequest = request;
        const message = error instanceof Error ? error.message : String(error);
        const identity = await this.providerIdentity(parsedRequest.model).catch(() => ({
          modelId: parsedRequest.model || "unknown",
          providerType: "unknown",
          endpointSha256: "0".repeat(64),
        }));
        const failedResult: BenchmarkAdapterResult = {
          schema_version: 1,
          run_id: parsedRequest.run_id,
          task_id: parsedRequest.task_id,
          model_id: identity.modelId,
          provider_type: identity.providerType,
          provider_endpoint_sha256: identity.endpointSha256,
          status: error instanceof BenchmarkTimeoutError ? "aborted" : "failed",
          started_at_ms: bootstrapStartedAt,
          ended_at_ms: Date.now(),
          first_valid_edit_ms: null,
          ttft_model_ms: null,
          ttft_server_ms: null,
          ttft_client_ms: null,
          tps: null,
          fallbacks: 0,
          replans: 0,
          diagnostics_retries: 0,
          input_tokens: 0,
          output_tokens: 0,
          user_undo_count: 0,
          dropped_tool_calls: 0,
          dropped_model_calls: 0,
          dropped_failures: 0,
          tool_calls: [],
          model_calls_by_stage: {},
          error: sanitizeTelemetryError(message),
        };
        try {
          await invoke("write_benchmark_artifact", {
            kind: "result",
            content: JSON.stringify(failedResult, null, 2),
          });
          exitCode = 2;
        } catch (artifactError) {
          console.error(
            "[BenchmarkAdapter] failed result write:",
            artifactError
          );
        }
      }
    } finally {
      try {
        await invoke("finish_benchmark", { exitCode });
      } catch {
        // The window can close before the invoke promise resolves.
      }
    }
    return true;
  }

  private static async executeRequest(
    agent: AIAgent,
    request: BenchmarkRequest
  ): Promise<BenchmarkAdapterResult> {
    const previousRoot =
      ProjectManager.getActiveRoot() ||
      localStorage.getItem("genesis-active-root");
    const previousAutoApprove = localStorage.getItem("genesis-auto-approve");
    let previousProviderModel: string | null = null;
    let restoreProjectState = true;
    let telemetry: AgentRunTelemetryReport | null = null;
    let timeoutMessage: string | null = null;
    const deadline = Date.now() + request.timeout_seconds * 1000;
    const progress: AgentProgressLog[] = [];
    const removeApprovalPolicy = ApprovalManager.addChangeListener((queue) => {
      for (const pending of [...queue]) {
        if (pending.filePath.startsWith("__terminal__/")) {
          pending.onReject();
        } else if (this.isAllowedChange(pending.filePath, request)) {
          pending.onApprove(pending.proposedContent);
        } else {
          pending.onReject();
        }
      }
    });

    try {
      LLMProviderService.initialize();
      previousProviderModel = LLMProviderService.getConfig().model;
      localStorage.setItem("genesis-auto-approve", "true");
      await this.withDeadline(
        this.ensureProviderReady(
          Math.min(
            120_000,
            Math.max(5_000, request.timeout_seconds * 250)
          ),
          request.model
        ),
        deadline,
        "provider bootstrap",
        () => {
          restoreProjectState = false;
        }
      );
      await this.withDeadline(
        ProjectManager.setActiveRoot(request.workspace),
        deadline,
        "workspace activation",
        () => {
          restoreProjectState = false;
        }
      );
      Workspace.clear();
      WorkspaceStateMachine.clear();
      SessionManager.clearFileChanges();
      await this.withDeadline(
        ProjectIndexer.indexProject(ProjectManager.getFileTree()),
        deadline,
        "project indexing",
        () => {
          restoreProjectState = false;
        }
      );
      const model = request.model || LLMProviderService.getConfig().model;
      if (!model) {
        throw new Error(
          "Benchmark request has no model and provider configuration has no default model."
        );
      }
      const providerIdentity = await this.providerIdentity(model);

      let runSettled = false;
      const runPromise = agent.run(
        model,
        request.model_request,
        (entry) => progress.push(entry),
        () => undefined,
        () => undefined,
        () => undefined,
        undefined,
        {
          chatId: `benchmark:${request.run_id}`,
          onTelemetryComplete: (report) => {
            telemetry = report;
          },
          authorizeMutation: (paths) =>
            paths.length > 0 &&
            paths.every((path) => this.isAllowedChange(path, request)),
          persistRunState: false,
        }
      ).finally(() => {
        runSettled = true;
      });
      let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
      const timeoutPromise = new Promise<void>((_, reject) => {
        const remainingMs = Math.max(1, deadline - Date.now());
        timeoutHandle = setTimeout(() => {
          timeoutMessage = `Agent exceeded benchmark timeout of ${request.timeout_seconds}s.`;
          agent.abort();
          reject(new BenchmarkTimeoutError(timeoutMessage));
        }, remainingMs);
      });

      try {
        await Promise.race([runPromise, timeoutPromise]);
      } catch (error) {
        if (!timeoutMessage) throw error;
        await Promise.race([
          runPromise.catch(() => undefined),
          new Promise<void>((resolve) => setTimeout(resolve, 10_000)),
        ]);
        if (!runSettled) {
          restoreProjectState = false;
          throw new Error(
            `${timeoutMessage} Agent did not terminate within the 10s abort grace period.`
          );
        }
      } finally {
        if (timeoutHandle) clearTimeout(timeoutHandle);
      }

      if (!telemetry) {
        throw new Error(
          timeoutMessage ||
            "Agent run returned without a telemetry completion report."
        );
      }
      await invoke("write_benchmark_artifact", {
        kind: "telemetry",
        content: JSON.stringify(
          {
            telemetry,
            progress: progress.map((entry) => ({
              ...entry,
              message: sanitizeTelemetryError(entry.message),
              changedFiles: entry.changedFiles?.map((path) =>
                String(
                  sanitizeToolArguments(
                    { path },
                    request.workspace
                  ).path
                )
              ),
            })),
          },
          null,
          2
        ),
      });
      return this.toAdapterResult(
        request,
        telemetry,
        timeoutMessage,
        providerIdentity
      );
    } finally {
      removeApprovalPolicy();
      ApprovalManager.abortAll();
      if (restoreProjectState) {
        if (previousRoot) {
          await ProjectManager.setActiveRoot(previousRoot);
        } else {
          await ProjectManager.clearActiveRoot();
        }
        if (previousAutoApprove === null) {
          localStorage.removeItem("genesis-auto-approve");
        } else {
          localStorage.setItem("genesis-auto-approve", previousAutoApprove);
        }
        if (
          previousProviderModel !== null &&
          LLMProviderService.getConfig().model !== previousProviderModel
        ) {
          LLMProviderService.setConfig({ model: previousProviderModel });
        }
      }
    }
  }

  static toAdapterResult(
    request: BenchmarkRequest,
    telemetry: AgentRunTelemetryReport,
    timeoutMessage: string | null,
    providerIdentity: BenchmarkProviderIdentity
  ): BenchmarkAdapterResult {
    const firstMutation = telemetry.toolCalls
      .filter((call) => call.success && MUTATING_TOOLS.has(call.name))
      .sort((left, right) => left.endedAt - right.endedAt)[0];
    const lastFailure =
      telemetry.failures.length > 0
        ? telemetry.failures[telemetry.failures.length - 1].message
        : null;
    const error =
      timeoutMessage ||
      lastFailure;
    return {
      schema_version: 1,
      run_id: request.run_id,
      task_id: request.task_id,
      model_id: providerIdentity.modelId,
      provider_type: providerIdentity.providerType,
      provider_endpoint_sha256: providerIdentity.endpointSha256,
      status: timeoutMessage ? "aborted" : telemetry.status,
      started_at_ms: telemetry.startedAt,
      ended_at_ms: telemetry.endedAt,
      first_valid_edit_ms: firstMutation
        ? Math.max(0, firstMutation.endedAt - telemetry.startedAt)
        : null,
      ttft_model_ms: telemetry.modelCalls.length > 0 && telemetry.modelCalls[0].ttftModelMs !== undefined ? telemetry.modelCalls[0].ttftModelMs : null,
      ttft_server_ms: telemetry.modelCalls.length > 0 && telemetry.modelCalls[0].ttftServerMs !== undefined ? telemetry.modelCalls[0].ttftServerMs : null,
      ttft_client_ms: telemetry.modelCalls.length > 0 && telemetry.modelCalls[0].ttftClientMs !== undefined ? telemetry.modelCalls[0].ttftClientMs : null,
      tps: telemetry.modelCalls.length > 0 && telemetry.modelCalls[0].tps !== undefined ? telemetry.modelCalls[0].tps : null,
      fallbacks: telemetry.fallbackReasons.length,
      replans: telemetry.counters.replans,
      diagnostics_retries: telemetry.counters.diagnosticsRetries,
      input_tokens: telemetry.counters.promptTokens,
      output_tokens: telemetry.counters.completionTokens,
      user_undo_count: telemetry.counters.userUndoCount,
      dropped_tool_calls: telemetry.counters.droppedToolCalls,
      dropped_model_calls: telemetry.counters.droppedModelCalls,
      dropped_failures: telemetry.counters.droppedFailures,
      tool_calls: telemetry.toolCalls.map((call) => ({
        name: call.name,
        fingerprint: `${call.name}:${hashTelemetryText(
          JSON.stringify(call.arguments)
        )}`,
        success: call.success,
      })),
      model_calls_by_stage: telemetry.modelCalls.reduce(
        (acc, call) => {
          if (!acc[call.stage]) {
            acc[call.stage] = {
              prompt_tokens: 0,
              completion_tokens: 0,
              calls: 0,
            };
          }
          acc[call.stage].prompt_tokens += call.promptTokens;
          acc[call.stage].completion_tokens += call.completionTokens;
          acc[call.stage].calls += 1;
          return acc;
        },
        {} as Record<
          string,
          { prompt_tokens: number; completion_tokens: number; calls: number }
        >
      ),
      error,
    };
  }

  static parseRequest(raw: string): BenchmarkRequest {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== "object") {
      throw new Error("Benchmark request must be a JSON object.");
    }
    const request = value as Partial<BenchmarkRequest>;
    const requiredStrings: Array<keyof BenchmarkRequest> = [
      "run_id",
      "task_id",
      "model_request",
      "workspace",
      "result_path",
      "telemetry_path",
    ];
    for (const key of requiredStrings) {
      if (typeof request[key] !== "string" || !request[key]) {
        throw new Error(`Benchmark request field ${key} must be non-empty.`);
      }
    }
    if (
      request.schema_version !== 1 ||
      typeof request.timeout_seconds !== "number" ||
      request.timeout_seconds <= 0 ||
      request.timeout_seconds > 3600 ||
      (request.model !== null &&
        request.model !== undefined &&
        typeof request.model !== "string")
    ) {
      throw new Error("Benchmark request has an invalid schema or timeout.");
    }
    if (
      !Array.isArray(request.allowed_change_globs) ||
      request.allowed_change_globs.length === 0 ||
      !request.allowed_change_globs.every(
        (pattern) =>
          typeof pattern === "string" &&
          pattern.length > 0 &&
          !pattern.includes("..") &&
          !/[\[\]{}!]/.test(pattern) &&
          !/^[A-Za-z]:|^[\\/]/.test(pattern)
      )
    ) {
      throw new Error("Benchmark request has invalid allowed-change globs.");
    }
    const isAbsolutePath = (path: string) =>
      /^[A-Za-z]:[\\/]/.test(path) || path.startsWith("/") || path.startsWith("\\\\");
    if (
      !isAbsolutePath(request.workspace as string) ||
      !isAbsolutePath(request.result_path as string) ||
      !isAbsolutePath(request.telemetry_path as string)
    ) {
      throw new Error("Benchmark workspace and artifact paths must be absolute.");
    }
    if (
      (request.result_path as string).replace(/\\/g, "/").toLowerCase() ===
      (request.telemetry_path as string).replace(/\\/g, "/").toLowerCase()
    ) {
      throw new Error("Benchmark result and telemetry paths must differ.");
    }
    return request as BenchmarkRequest;
  }

  private static isInsideWorkspace(path: string, workspace: string): boolean {
    const normalizedPath = path.replace(/\\/g, "/").toLowerCase();
    const normalizedRoot = workspace
      .replace(/\\/g, "/")
      .replace(/\/+$/, "")
      .toLowerCase();
    return (
      normalizedPath === normalizedRoot ||
      normalizedPath.startsWith(`${normalizedRoot}/`)
    );
  }

  private static isAllowedChange(
    path: string,
    request: BenchmarkRequest
  ): boolean {
    if (!this.isInsideWorkspace(path, request.workspace)) return false;
    const normalizedPath = path.replace(/\\/g, "/");
    const normalizedRoot = request.workspace
      .replace(/\\/g, "/")
      .replace(/\/+$/, "");
    const relative = normalizedPath
      .slice(normalizedRoot.length)
      .replace(/^\/+/, "");
    return request.allowed_change_globs.some((pattern) =>
      workspaceGlobMatches(relative, pattern.replace(/\\/g, "/"))
    );
  }

  private static async ensureProviderReady(
    timeoutMs: number,
    requestedModel: string | null
  ): Promise<void> {
    if (requestedModel) {
      LLMProviderService.setConfig({ model: requestedModel });
    }
    await LLMProviderService.bootstrapOnStartup(Boolean(requestedModel));
    const deadline = Date.now() + Math.max(5_000, timeoutMs);
    while (
      ["connecting", "connected", "loading"].includes(
        LLMProviderService.bootstrapState.phase
      ) &&
      Date.now() < deadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const state = LLMProviderService.bootstrapState;
    if (state.phase === "error") {
      throw new Error(
        `Provider bootstrap failed: ${state.error || state.message}`
      );
    }
    if (
      ["connecting", "connected", "loading"].includes(state.phase) ||
      !LLMProviderService.isReady()
    ) {
      throw new Error(
        `Provider did not become ready before benchmark start (phase=${state.phase}).`
      );
    }
  }

  private static async providerIdentity(
    requestedModel: string | null
  ): Promise<BenchmarkProviderIdentity> {
    const config = LLMProviderService.getConfig();
    const modelId = requestedModel || config.model;
    if (!modelId) {
      throw new Error("Provider identity has no model id.");
    }
    let endpoint = config.baseUrl.trim();
    try {
      const parsed = new URL(endpoint);
      parsed.username = "";
      parsed.password = "";
      parsed.search = "";
      parsed.hash = "";
      endpoint = `${parsed.protocol}//${parsed.host}${parsed.pathname}`.replace(
        /\/+$/,
        ""
      );
    } catch {
      endpoint = endpoint
        .replace(/(https?:\/\/)[^/@\s]+@/i, "$1")
        .replace(/[?#].*$/, "")
        .replace(/\/+$/, "");
    }
    const encoded = new TextEncoder().encode(endpoint);
    const digest = await globalThis.crypto.subtle.digest("SHA-256", encoded);
    const endpointSha256 = Array.from(new Uint8Array(digest))
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("");
    return {
      modelId,
      providerType: String(config.providerType),
      endpointSha256,
    };
  }

  private static async withDeadline<T>(
    operation: Promise<T>,
    deadline: number,
    phase: string,
    onTimeout?: () => void
  ): Promise<T> {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      onTimeout?.();
      throw new BenchmarkTimeoutError(
        `Benchmark deadline expired before ${phase}.`
      );
    }
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        operation,
        new Promise<T>((_, reject) => {
          timeout = setTimeout(() => {
            onTimeout?.();
            reject(
              new BenchmarkTimeoutError(
                `Benchmark deadline expired during ${phase}.`
              )
            );
          }, remainingMs);
        }),
      ]);
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  }
}

export function workspaceGlobMatches(path: string, pattern: string): boolean {
  let expression = "^";
  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern[index];
    if (character === "*" && pattern[index + 1] === "*") {
      const followedBySlash = pattern[index + 2] === "/";
      expression += followedBySlash ? "(?:.*/)?" : ".*";
      index += followedBySlash ? 2 : 1;
    } else if (character === "*") {
      expression += "[^/]*";
    } else if (character === "?") {
      expression += "[^/]";
    } else {
      expression += character.replace(/[\\^$.[\]{}()+|]/g, "\\$&");
    }
  }
  return new RegExp(`${expression}$`).test(path);
}
