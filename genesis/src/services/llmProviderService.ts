import { invoke } from "@tauri-apps/api/core";
import { summarizeErrorBody } from "../utils/errorText";

// ─── Provider Types ──────────────────────────────────────────────────────────

export type ProviderType =
  | "genesis"
  | "openai"
  | "anthropic"
  | "gemini"
  | "custom"
  | "nvidia";

export interface ProviderMeta {
  id: ProviderType;
  label: string;
  description: string;
  defaultBaseUrl: string;
  defaultModel: string;
  suggestedModels: string[];
  requiresApiKey: boolean;
  requiresBaseUrl: boolean;
  urlPlaceholder: string;
  keyPlaceholder: string;
  docsUrl: string;
}

export const PROVIDER_META: Record<ProviderType, ProviderMeta> = {
  genesis: {
    id: "genesis",
    label: "Genesis Engine",
    description: "로컬 PyTorch + Transformers 커스텀 AI 엔진",
    defaultBaseUrl: "https://fascism-trend-creasing.ngrok-free.dev/v1",
    defaultModel: "Qwen/Qwen2.5-Coder-7B-Instruct",
    suggestedModels: [
      "Qwen/Qwen2.5-Coder-7B-Instruct",
      "Qwen/Qwen2.5-Coder-3B-Instruct",
      "Qwen/Qwen2.5-Coder-1.5B-Instruct",
      "deepseek-ai/deepseek-coder-1.3b-instruct",
      "meta-llama/Llama-3.1-8B-Instruct",
      "deepseek-ai/DeepSeek-R1-Distill-Qwen-7B",
      "google/gemma-2-9b-it",
      "mistralai/Mistral-7B-Instruct-v0.3",
    ],
    requiresApiKey: false,
    requiresBaseUrl: false,
    urlPlaceholder: "https://fascism-trend-creasing.ngrok-free.dev/v1",
    keyPlaceholder: "my-secret-key-123",
    docsUrl: "",
  },
  openai: {
    id: "openai",
    label: "OpenAI",
    description: "OpenAI GPT-4o, o1 등의 모델",
    defaultBaseUrl: "https://api.openai.com/v1",
    defaultModel: "gpt-4o",
    suggestedModels: [
      "gpt-4o",
      "gpt-4o-mini",
      "gpt-4-turbo",
      "gpt-4",
      "gpt-3.5-turbo",
      "o1",
      "o1-mini",
      "o3-mini",
    ],
    requiresApiKey: true,
    requiresBaseUrl: false,
    urlPlaceholder: "https://api.openai.com/v1",
    keyPlaceholder: "sk-...",
    docsUrl: "https://platform.openai.com/docs",
  },
  anthropic: {
    id: "anthropic",
    label: "Anthropic Claude",
    description: "Anthropic의 Claude 모델 시리즈",
    defaultBaseUrl: "https://api.anthropic.com/v1",
    defaultModel: "claude-sonnet-4-5",
    suggestedModels: [
      "claude-opus-4-5",
      "claude-sonnet-4-5",
      "claude-haiku-4-5",
      "claude-3-5-sonnet-20241022",
      "claude-3-5-haiku-20241022",
      "claude-3-opus-20240229",
    ],
    requiresApiKey: true,
    requiresBaseUrl: false,
    urlPlaceholder: "https://api.anthropic.com/v1",
    keyPlaceholder: "sk-ant-...",
    docsUrl: "https://docs.anthropic.com",
  },
  gemini: {
    id: "gemini",
    label: "Google Gemini",
    description: "Google의 Gemini Pro, Flash 모델",
    defaultBaseUrl: "https://generativelanguage.googleapis.com/v1beta",
    defaultModel: "gemini-2.5-flash",
    suggestedModels: [
      "gemini-2.5-pro",
      "gemini-2.5-flash",
      "gemini-2.0-flash",
      "gemini-1.5-pro",
      "gemini-1.5-flash",
    ],
    requiresApiKey: true,
    requiresBaseUrl: false,
    urlPlaceholder: "https://generativelanguage.googleapis.com/v1beta",
    keyPlaceholder: "AIza...",
    docsUrl: "https://ai.google.dev/docs",
  },
  custom: {
    id: "custom",
    label: "Custom (OpenAI 호환)",
    description: "OpenAI Chat Completion 호환 커스텀 엔드포인트",
    defaultBaseUrl: "",
    defaultModel: "",
    suggestedModels: [],
    requiresApiKey: false,
    requiresBaseUrl: true,
    urlPlaceholder: "https://your-endpoint.com/v1",
    keyPlaceholder: "(선택 사항) Bearer 토큰",
    docsUrl: "",
  },
  nvidia: {
    id: "nvidia",
    label: "NVIDIA NIM",
    description: "NVIDIA NIM 대형 모델 (Dracarys-70B, Llama-3.1-405B 등)",
    defaultBaseUrl: "https://integrate.api.nvidia.com/v1",
    defaultModel: "abacusai/dracarys-llama-3.1-70b-instruct",
    suggestedModels: [
      "abacusai/dracarys-llama-3.1-70b-instruct",
      "meta/llama-3.1-70b-instruct",
      "meta/llama-3.1-405b-instruct",
      "mistralai/mixtral-8x7b-instruct-v0.1",
      "mistralai/mistral-large-2-instruct",
      "nvidia/llama-3.1-nemotron-70b-instruct",
    ],
    requiresApiKey: true,
    requiresBaseUrl: false,
    urlPlaceholder: "https://integrate.api.nvidia.com/v1",
    keyPlaceholder: "nvapi-...",
    docsUrl: "https://build.nvidia.com/explore/discover",
  },
};

// ─── Provider Config ──────────────────────────────────────────────────────────

export interface ActiveProviderConfig {
  providerType: ProviderType;
  baseUrl: string;
  /** API key — stored in memory only, never persisted to localStorage */
  apiKey: string;
  model: string;
}

export interface ConnectionTestResult {
  success: boolean;
  latency_ms: number | null;
  error: string | null;
  models: string[];
  loaded_models: string[];
  warning: string | null;
}

// ─── Chat Message Types ───────────────────────────────────────────────────────

export interface ChatHistoryMessage {
  role: "user" | "assistant" | "system";
  content: string;
}

/** Structured stream result when tools or truncation metadata is present. */
export interface ChatStreamResult {
  text: string;
  toolCalls?: Array<{ name: string; arguments: Record<string, string> }>;
  /** Provider finish_reason — e.g. "length" when max_tokens cut the completion. */
  finishReason?: string | null;
  truncated?: boolean;
  ttftMs?: number;
  durationMs?: number;
  chunkCount?: number;
  tps?: number;
}

export interface ToolCallStreamDelta {
  index: number;
  id?: string;
  name: string;
  /** Accumulated, potentially incomplete JSON argument text. */
  argumentsText: string;
}

export interface ChatStreamOptions {
  enableNativeTools?: boolean;
  onToolCallDelta?: (delta: ToolCallStreamDelta) => void;
  profile?: GenerationProfile;
  maxTokens?: number;
  temperature?: number;
}

export type GenerationProfile =
  | "answer"
  | "triage"
  | "planner"
  | "coder"
  | "repair";

export interface GenerationProfileConfig {
  temperature: number;
  maxTokens: number;
}

export function generationProfileConfig(
  profile: GenerationProfile = "answer"
): GenerationProfileConfig {
  switch (profile) {
    case "triage":
      return { temperature: 0.05, maxTokens: 512 };
    case "planner":
      return { temperature: 0.15, maxTokens: 4096 };
    case "repair":
      return { temperature: 0.1, maxTokens: 16384 };
    case "coder":
      return { temperature: 0.1, maxTokens: 32768 };
    case "answer":
      return { temperature: 0.35, maxTokens: 8192 };
  }
}

export function extractSseDataPayload(eventBlock: string): string | null {
  const dataLines = eventBlock
    .split(/\r?\n/)
    .map((line) => line.trimStart())
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trimStart());
  return dataLines.length > 0 ? dataLines.join("\n").trim() : null;
}

/**
 * Built-in Genesis Engine bootstrap (Colab + ngrok).
 * Applied on every app start so the user does not have to paste URL/key manually.
 * API key is kept in memory only (never written to localStorage).
 */
const GENESIS_BOOTSTRAP = {
  providerType: "genesis" as ProviderType,
  baseUrl: "https://fascism-trend-creasing.ngrok-free.dev/v1",
  apiKey: "my-secret-key-123",
  model: "Qwen/Qwen2.5-Coder-7B-Instruct",
};

export type BootstrapPhase =
  | "idle"
  | "connecting"
  | "connected"
  | "loading"
  | "ready"
  | "error";

export interface BootstrapState {
  phase: BootstrapPhase;
  message: string;
  latencyMs: number | null;
  error: string | null;
}

export interface ModelLimits {
  contextWindowTokens: number;
  maxCompletionTokens: number;
}

// ─── Singleton Service ────────────────────────────────────────────────────────

const STORAGE_KEY_PROVIDER = "genesis-llm-provider-type";
const STORAGE_KEY_BASE_URL  = "genesis-llm-base-url";
const STORAGE_KEY_MODEL     = "genesis-llm-model";
// NOTE: API key is intentionally NOT persisted

type ChangeListener = (config: ActiveProviderConfig) => void;
type BootstrapListener = (state: BootstrapState) => void;

class LLMProviderServiceClass {
  private config: ActiveProviderConfig = {
    providerType: GENESIS_BOOTSTRAP.providerType,
    baseUrl: GENESIS_BOOTSTRAP.baseUrl,
    apiKey: GENESIS_BOOTSTRAP.apiKey,
    model: GENESIS_BOOTSTRAP.model,
  };

  private listeners: Set<ChangeListener> = new Set();
  private bootstrapListeners: Set<BootstrapListener> = new Set();

  public testResult: ConnectionTestResult | null = null;
  public autoLoadMessage: string | null = null;
  public autoLoadFailed: boolean = false;
  public isAutoLoading: boolean = false;

  public bootstrapState: BootstrapState = {
    phase: "idle",
    message: "",
    latencyMs: null,
    error: null,
  };

  private bootstrappedOnce = false;

  /** Initialize from localStorage (non-sensitive fields only) + apply Genesis bootstrap */
  initialize(): void {
    let savedType = localStorage.getItem(STORAGE_KEY_PROVIDER) as ProviderType | null;
    const savedUrl  = localStorage.getItem(STORAGE_KEY_BASE_URL);
    const savedModel = localStorage.getItem(STORAGE_KEY_MODEL);

    if (savedType === "ollama" as any || savedType === "ngrok" as any) {
      savedType = "genesis";
    }

    if (savedType && PROVIDER_META[savedType] && savedType !== "genesis") {
      const meta = PROVIDER_META[savedType];
      this.config = {
        providerType: savedType,
        baseUrl: savedUrl ?? meta.defaultBaseUrl,
        apiKey: "",
        model: savedModel ?? meta.defaultModel,
      };
    } else {
      // Default path: Genesis Engine with built-in Colab/ngrok credentials
      this.config = {
        providerType: "genesis",
        baseUrl: GENESIS_BOOTSTRAP.baseUrl,
        apiKey: GENESIS_BOOTSTRAP.apiKey,
        model: savedModel || GENESIS_BOOTSTRAP.model,
      };
      localStorage.setItem(STORAGE_KEY_PROVIDER, "genesis");
      localStorage.setItem(STORAGE_KEY_BASE_URL, GENESIS_BOOTSTRAP.baseUrl);
      localStorage.setItem(STORAGE_KEY_MODEL, this.config.model);
    }

    this.notifyListeners();
  }

  /**
   * Connect to Genesis Engine and ensure the selected model is mounted.
   * Safe to call once on app start; subsequent calls are no-ops unless forced.
   */
  async bootstrapOnStartup(force = false): Promise<BootstrapState> {
    if (this.bootstrappedOnce && !force) {
      return this.bootstrapState;
    }
    this.bootstrappedOnce = true;

    if (this.config.providerType !== "genesis") {
      this.setBootstrapState({
        phase: "idle",
        message: "다른 공급자 사용 중",
        latencyMs: null,
        error: null,
      });
      return this.bootstrapState;
    }

    // Re-apply bootstrap credentials (api key is never persisted)
    this.config = {
      ...this.config,
      baseUrl: this.config.baseUrl || GENESIS_BOOTSTRAP.baseUrl,
      apiKey: this.config.apiKey || GENESIS_BOOTSTRAP.apiKey,
      model: this.config.model || GENESIS_BOOTSTRAP.model,
    };
    this.notifyListeners();

    this.setBootstrapState({
      phase: "connecting",
      message: "Genesis Engine 연결 중…",
      latencyMs: null,
      error: null,
    });

    try {
      const result = await this.testConnection(
        this.config.providerType,
        this.config.baseUrl,
        this.config.apiKey,
        this.config.model
      );
      this.testResult = result;

      if (!result.success) {
        this.setBootstrapState({
          phase: "error",
          message: "연결 실패",
          latencyMs: result.latency_ms,
          error: result.error || "서버에 연결할 수 없습니다.",
        });
        return this.bootstrapState;
      }

      this.setBootstrapState({
        phase: "connected",
        message: "연결됨 — 모델 확인 중…",
        latencyMs: result.latency_ms,
        error: null,
      });

      const modelId = this.config.model;
      const alreadyLoaded = result.loaded_models?.includes(modelId);

      if (!alreadyLoaded && modelId) {
        this.setBootstrapState({
          phase: "loading",
          message: "모델 다운로드/마운트 중…",
          latencyMs: result.latency_ms,
          error: null,
        });
        this.isAutoLoading = true;
        this.autoLoadFailed = false;
        this.autoLoadMessage = null;

        try {
          await invoke<string>("auto_load_model", {
            baseUrl: this.config.baseUrl,
            modelId,
            apiKey: this.config.apiKey || null,
          });
          this.autoLoadMessage = "모델이 메모리에 로드되었습니다.";
          this.testResult = {
            ...result,
            loaded_models: result.loaded_models.includes(modelId)
              ? result.loaded_models
              : [...result.loaded_models, modelId],
            warning: null,
          };
        } catch (err: any) {
          // Download-in-progress is OK — App.tsx poller will remount when done.
          const msg = err?.message ?? String(err);
          const downloading =
            /download|다운로드|progress|이미|in progress|202|Accepted/i.test(msg);
          if (!downloading) {
            console.warn("[LLMProviderService] auto_load_model:", msg);
            this.autoLoadFailed = true;
            this.autoLoadMessage = null;
            this.setBootstrapState({
              phase: "error",
              message: "모델 로드 실패",
              latencyMs: result.latency_ms,
              error: msg,
            });
            this.isAutoLoading = false;
            return this.bootstrapState;
          }
          this.setBootstrapState({
            phase: "loading",
            message: "모델 다운로드 중…",
            latencyMs: result.latency_ms,
            error: null,
          });
          this.isAutoLoading = false;
          return this.bootstrapState;
        } finally {
          this.isAutoLoading = false;
        }
      }

      this.setBootstrapState({
        phase: "ready",
        message: `준비 완료 — ${modelId}`,
        latencyMs: result.latency_ms,
        error: null,
      });
    } catch (err: any) {
      const msg = err?.message ?? String(err);
      this.setBootstrapState({
        phase: "error",
        message: "연결 실패",
        latencyMs: null,
        error: msg,
      });
    }

    return this.bootstrapState;
  }

  /** Ensure a specific model is loaded (e.g. after user picks another SLM). */
  async ensureModelLoaded(modelId: string): Promise<void> {
    const { baseUrl, apiKey, providerType } = this.config;
    if (providerType !== "genesis" || !modelId) return;

    this.setConfig({ model: modelId });
    this.setBootstrapState({
      phase: "loading",
      message: `${shortModelName(modelId)} 마운트 중…`,
      latencyMs: this.bootstrapState.latencyMs,
      error: null,
    });
    this.isAutoLoading = true;
    this.autoLoadFailed = false;

    try {
      await invoke<string>("auto_load_model", {
        baseUrl,
        modelId,
        apiKey: apiKey || null,
      });
      this.autoLoadMessage = "모델이 메모리에 로드되었습니다.";
      if (this.testResult) {
        this.testResult = {
          ...this.testResult,
          loaded_models: this.testResult.loaded_models.includes(modelId)
            ? this.testResult.loaded_models
            : [...this.testResult.loaded_models, modelId],
          warning: null,
        };
      }
      this.setBootstrapState({
        phase: "ready",
        message: `준비 완료 — ${modelId}`,
        latencyMs: this.bootstrapState.latencyMs,
        error: null,
      });
    } catch (err: any) {
      const msg = err?.message ?? String(err);
      const downloading = /download|다운로드|progress|이미|in progress|202/i.test(msg);
      if (downloading) {
        this.setBootstrapState({
          phase: "loading",
          message: "모델 다운로드 중…",
          latencyMs: this.bootstrapState.latencyMs,
          error: null,
        });
      } else {
        this.autoLoadFailed = true;
        this.setBootstrapState({
          phase: "error",
          message: "모델 로드 실패",
          latencyMs: this.bootstrapState.latencyMs,
          error: msg,
        });
        throw err;
      }
    } finally {
      this.isAutoLoading = false;
    }
  }

  private setBootstrapState(next: BootstrapState): void {
    this.bootstrapState = next;
    this.bootstrapListeners.forEach((fn) => fn(next));
  }

  addBootstrapListener(fn: BootstrapListener): () => void {
    this.bootstrapListeners.add(fn);
    fn(this.bootstrapState);
    return () => this.bootstrapListeners.delete(fn);
  }

  /** Called by App download poller after a model finishes downloading & mounting. */
  markModelReady(modelId?: string): void {
    const id = modelId || this.config.model;
    this.autoLoadFailed = false;
    this.autoLoadMessage = "모델이 메모리에 로드되었습니다.";
    this.isAutoLoading = false;
    if (this.testResult && id) {
      this.testResult = {
        ...this.testResult,
        loaded_models: this.testResult.loaded_models.includes(id)
          ? this.testResult.loaded_models
          : [...this.testResult.loaded_models, id],
        warning: null,
      };
    }
    this.setBootstrapState({
      phase: "ready",
      message: `준비 완료 — ${id}`,
      latencyMs: this.bootstrapState.latencyMs,
      error: null,
    });
  }

  getConfig(): ActiveProviderConfig {
    return { ...this.config };
  }

  getMeta(): ProviderMeta {
    return PROVIDER_META[this.config.providerType];
  }

  setConfig(patch: Partial<ActiveProviderConfig>): void {
    this.config = { ...this.config, ...patch };

    // Persist non-sensitive fields
    localStorage.setItem(STORAGE_KEY_PROVIDER, this.config.providerType);
    localStorage.setItem(STORAGE_KEY_BASE_URL, this.config.baseUrl);
    localStorage.setItem(STORAGE_KEY_MODEL, this.config.model);
    // apiKey is intentionally NOT saved

    this.notifyListeners();
  }

  /** Switch to a new provider type, resetting to its defaults */
  switchProvider(type: ProviderType): void {
    if (type === "genesis") {
      this.setConfig({
        providerType: "genesis",
        baseUrl: GENESIS_BOOTSTRAP.baseUrl,
        apiKey: GENESIS_BOOTSTRAP.apiKey,
        model: GENESIS_BOOTSTRAP.model,
      });
      // The user is returning to Genesis Engine at runtime — a stale
      // "error"/"idle" phase from a previous session must not linger, so
      // re-run the real bootstrap probe against the (re-applied) credentials.
      void this.bootstrapOnStartup(true);
      return;
    }
    const meta = PROVIDER_META[type];
    this.setConfig({
      providerType: type,
      baseUrl: meta.defaultBaseUrl,
      apiKey: "",
      model: meta.defaultModel,
    });
    this.testResult = null;
    // Non-Genesis providers never go through the Genesis auto-bootstrap
    // probe, so any leftover "connecting"/"error" phase from a prior
    // Genesis session must be cleared — otherwise UI surfaces (e.g. the
    // composer model chip) would keep reporting "Offline" forever even
    // though this provider is fully configured and reachable.
    this.setBootstrapState({
      phase: "idle",
      message: "다른 공급자 사용 중",
      latencyMs: null,
      error: null,
    });
  }

  /** True when the provider has enough configuration to attempt a chat */
  isReady(): boolean {
    const { providerType, baseUrl, apiKey, model } = this.config;
    if (!model.trim()) return false;
    if (!baseUrl.trim()) return false;
    const meta = PROVIDER_META[providerType];
    if (meta.requiresApiKey && !apiKey.trim()) return false;
    return true;
  }

  /**
   * Universal chat function — routes to the appropriate Rust Tauri command
   * based on the current provider configuration.
   */
  async chat(
    userPrompt: string,
    systemPrompt?: string,
    overrideModel?: string,
    options?: ChatStreamOptions
  ): Promise<string> {
    const { providerType, baseUrl, apiKey, model } = this.config;
    const effectiveModel = overrideModel ?? model;
    
    const baseGeneration = generationProfileConfig(options?.profile);
    const maxTokens = options?.maxTokens ?? baseGeneration.maxTokens;
    const temperature = options?.temperature ?? baseGeneration.temperature;

    return invoke<string>("chat_with_provider", {
      providerType,
      baseUrl,
      apiKey: apiKey || null,
      model: effectiveModel,
      systemPrompt: systemPrompt ?? null,
      userPrompt,
      maxTokens,
      temperature,
    });
  }

  /**
   * Multi-turn conversation chat — sends full message history for proper context.
   * Falls back to single-turn if the backend doesn't support history.
   * This is the preferred method for the agentic reasoning loop.
   */
  async chatWithHistory(
    messages: ChatHistoryMessage[],
    systemPrompt?: string,
    overrideModel?: string,
    options?: ChatStreamOptions
  ): Promise<string> {
    const { providerType, baseUrl, apiKey, model } = this.config;
    const effectiveModel = overrideModel ?? model;
    
    const baseGeneration = generationProfileConfig(options?.profile);
    const maxTokens = options?.maxTokens ?? baseGeneration.maxTokens;
    const temperature = options?.temperature ?? baseGeneration.temperature;

    try {
      let lastErr: any = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          return await invoke<string>("chat_with_history", {
            providerType,
            baseUrl,
            apiKey: apiKey || null,
            model: effectiveModel,
            systemPrompt: systemPrompt ?? null,
            messages: messages.map(m => ({ role: m.role, content: m.content })),
            maxTokens,
            temperature,
          });
        } catch (err: any) {
          lastErr = err;
          const msg: string = err?.message ?? String(err);
          const retriable = /연결 실패|error sending request|timed out|timeout|ECONNRESET/i.test(msg);
          if (!retriable || attempt === 2) break;
          await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
        }
      }
      throw lastErr;
    } catch (err: any) {
      const msg: string = err?.message ?? String(err);
      // LLM 실제 오류(모델 미로드, API 오류 등)는 그대로 전파
      if (
        msg.includes("LLM 호출 실패") ||
        msg.includes("API 오류") ||
        msg.includes("서버 오류") ||
        msg.includes("not loaded") ||
        msg.includes("연결 실패") ||
        msg.includes("error sending request")
      ) {
        throw new Error(msg);
      }
      // chat_with_history 커맨드 자체가 없는 구형 빌드 → 단일턴 폴백
      console.warn("[LLMProviderService] chat_with_history 없음, 단일턴 폴백:", msg);
      const concatenated = messages
        .map(m => `[${m.role.toUpperCase()}]\n${m.content}`)
        .join("\n\n---\n\n");
      return this.chat(concatenated, systemPrompt, overrideModel);
    }
  }

  /**
   * SSE Streaming for real-time typing effect.
   * Supports OpenAI/Anthropic/Gemini. When enableNativeTools is true, attaches
   * provider tool schemas and returns { text, toolCalls } if the model emits tools.
   */
  async chatWithHistoryStream(
    messages: ChatHistoryMessage[],
    onChunk: (chunk: string) => void,
    systemPrompt?: string,
    overrideModel?: string,
    abortSignal?: AbortSignal,
    options?: ChatStreamOptions
  ): Promise<string | ChatStreamResult> {
    const streamStartedAt = performance.now();
    let firstDeltaAt: number | null = null;
    let streamChunkCount = 0;
    const { providerType, baseUrl, apiKey, model } = this.config;
    const effectiveModel = overrideModel ?? model;
    const enableNativeTools = options?.enableNativeTools === true;
    const baseGeneration = generationProfileConfig(options?.profile);
    const generation = {
      temperature: options?.temperature ?? baseGeneration.temperature,
      maxTokens: options?.maxTokens ?? baseGeneration.maxTokens,
    };

    // Lazy import to avoid circular deps at module load
    const { ToolRegistry } = await import("./agent/toolRegistry");
    ToolRegistry.initializeDefaults();

    let endpoint = "";
    let headers: Record<string, string> = {
      "Content-Type": "application/json",
      "Accept": "text/event-stream",
      "ngrok-skip-browser-warning": "true",
    };
    let body: any = {};

    if (providerType === "anthropic") {
      endpoint = `${baseUrl.replace(/\/+$/, "")}/messages`;
      headers["x-api-key"] = apiKey;
      headers["anthropic-version"] = "2023-06-01";
      body = {
        model: effectiveModel,
        messages: messages.map(m => ({
          role: m.role === "system" ? "user" : m.role,
          content: m.content
        })),
        stream: true,
        max_tokens: generation.maxTokens,
        temperature: generation.temperature,
      };
      if (systemPrompt) body.system = systemPrompt;
      if (enableNativeTools) {
        body.tools = ToolRegistry.toAnthropicToolsSchema();
      }
    } else if (providerType === "gemini") {
      endpoint = `${baseUrl.replace(/\/+$/, "")}/models/${effectiveModel}:streamGenerateContent?alt=sse&key=${apiKey}`;
      body = {
        contents: messages.filter(m => m.role !== "system").map(m => ({
          role: m.role === "assistant" ? "model" : "user",
          parts: [{ text: m.content }]
        })),
        generationConfig: {
          temperature: generation.temperature,
          maxOutputTokens: generation.maxTokens,
        },
      };
      if (systemPrompt) {
        body.systemInstruction = { parts: [{ text: systemPrompt }] };
      }
      // Gemini native tools omitted in stream path — XML fallback via prompt
    } else {
      endpoint = `${baseUrl.replace(/\/+$/, "")}/chat/completions`;
      if (apiKey) headers["Authorization"] = `Bearer ${apiKey}`;
      const reqMessages = [];
      if (systemPrompt) reqMessages.push({ role: "system", content: systemPrompt });
      reqMessages.push(...messages.map(m => ({ role: m.role, content: m.content })));
      
      const lowerModel = effectiveModel.toLowerCase();
      const isLargeModel = lowerModel.includes("70b") || lowerModel.includes("72b") 
        || lowerModel.includes("405b") || lowerModel.includes("dracarys") 
        || lowerModel.includes("llama-3") || lowerModel.includes("mixtral")
        || lowerModel.includes("mistral-large");

      body = {
        model: effectiveModel,
        messages: reqMessages,
        stream: true,
        temperature: generation.temperature,
      };

      if (providerType === "nvidia") {
        body.top_p = 0.7;
        body.frequency_penalty = 0.0;
        body.presence_penalty = 0.0;
      }

      if (!effectiveModel.startsWith("o1") && !effectiveModel.startsWith("o3")) {
        const isLocalEngine =
          providerType === "genesis" || (!apiKey && /localhost|127\.0\.0\.1/.test(baseUrl));
        
        body.max_tokens = isLocalEngine || isLargeModel || providerType === "nvidia" || providerType === "custom"
          ? generation.maxTokens
          : Math.min(generation.maxTokens, 8192);
      }
      if (enableNativeTools) {
        body.tools = ToolRegistry.toOpenAIToolsSchema();
        body.tool_choice = "auto";
      }
    }

    let response: Response | null = null;
    const maxAttempts = 3;
    let lastFetchErr: any = null;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (abortSignal?.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }
      try {
        response = await fetch(endpoint, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
          signal: abortSignal,
        });
        lastFetchErr = null;
        break;
      } catch (fetchErr: any) {
        lastFetchErr = fetchErr;
        if (abortSignal?.aborted) throw fetchErr;
        const msg = String(fetchErr?.message || fetchErr);
        const retriable =
          /failed to fetch|network|error sending request|연결 실패|ECONNRESET|ETIMEDOUT|fetch failed/i.test(
            msg
          ) || fetchErr?.name === "TypeError";
        if (!retriable || attempt === maxAttempts - 1) break;
        await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
      }
    }

    if (!response) {
      // Browser fetch() never produced a response at all — this is the classic
      // signature of a CORS rejection (many cloud API providers, e.g. NVIDIA
      // build.nvidia.com, OpenAI-compatible gateways, etc. do not send
      // Access-Control-Allow-Origin for the Tauri webview origin) or a raw
      // network failure. In both cases the Rust backend (native reqwest, no
      // browser CORS enforcement) can still reach the exact same endpoint, so
      // we ALWAYS fall back to the native invoke path here regardless of
      // provider — not just for Genesis/local engines — so that every
      // API-key-connected model keeps working instead of erroring out.
      if (abortSignal?.aborted) throw lastFetchErr;
      console.warn(
        "[LLMProviderService] Browser fetch failed (likely CORS or network) — falling back to native request:",
        lastFetchErr
      );
      try {
        return await this.fallbackNonStreamChat(
          messages,
          onChunk,
          systemPrompt,
          overrideModel,
          abortSignal
        );
      } catch (nativeErr: any) {
        if (abortSignal?.aborted || nativeErr?.name === "AbortError") throw nativeErr;
        const nativeMsg = nativeErr?.message ?? String(nativeErr);
        const hint =
          providerType === "genesis"
            ? " Colab/ngrok 터널이 살아 있는지 확인하세요."
            : " API 키, Base URL, 모델명이 올바른지 확인하세요.";
        throw new Error(`연결 실패: ${nativeMsg}.${hint}`);
      }
    }

    if (!response.ok) {
      // If tools not supported by the engine, retry once without tools
      if (enableNativeTools && (response.status === 400 || response.status === 422)) {
        return this.chatWithHistoryStream(
          messages,
          onChunk,
          systemPrompt,
          overrideModel,
          abortSignal,
          { ...options, enableNativeTools: false }
        );
      }
      // The browser DID reach the server (CORS succeeded) but got back a real
      // API-level error (bad key, bad model, rate limit, etc). Re-issue via
      // the native path for every provider so the user sees Rust's cleanly
      // parsed error message instead of a raw error payload, then fall
      // through to the raw text if that also fails for some reason.
      try {
        return await this.fallbackNonStreamChat(
          messages,
          onChunk,
          systemPrompt,
          overrideModel,
          abortSignal
        );
      } catch (nativeErr: any) {
        if (abortSignal?.aborted || nativeErr?.name === "AbortError") throw nativeErr;
        const errText = await response.text().catch(() => "");
        const summarized = summarizeErrorBody(errText);
        const nativeMsg = nativeErr?.message ?? String(nativeErr);
        throw new Error(
          `LLM 호출 실패 (HTTP ${response.status}): ${summarized || nativeMsg}`
        );
      }
    }

    if (!response.body) {
      // Empty body — try the non-stream native fallback for any provider.
      return this.fallbackNonStreamChat(
        messages,
        onChunk,
        systemPrompt,
        overrideModel,
        abortSignal
      );
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let accumulatedText = "";
    let buffer = "";
    const toolCallAcc: Map<number, { id?: string; name: string; arguments: string }> = new Map();
    let finishReason: string | null = null;
    /** If the model/tunnel goes silent this long, treat as drop so the agent can retry. */
    const STREAM_IDLE_MS = 180_000;

    const readChunk = async (): Promise<ReadableStreamReadResult<Uint8Array>> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          reader.read(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              reject(new Error("stream stalled: no data for 180s (tunnel or model idle)"));
            }, STREAM_IDLE_MS);
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    };

    try {
      while (true) {
        if (abortSignal?.aborted) {
          throw new DOMException("Aborted", "AbortError");
        }
        const { done, value } = await readChunk();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        let newLines = buffer.split("\n\n");
        buffer = newLines.pop() ?? "";

        for (const line of newLines) {
          const trimmed = line.trim();
          const dataStr = extractSseDataPayload(trimmed);
          if (!dataStr) continue;
          if (dataStr === "[DONE]") break;

          try {
            const data = JSON.parse(dataStr);
            streamChunkCount++;
            if (firstDeltaAt === null) firstDeltaAt = performance.now();
            let contentChunk = "";

            if (providerType === "anthropic") {
              if (data.type === "content_block_delta" && data.delta?.text) {
                contentChunk = data.delta.text;
              } else if (data.type === "content_block_start" && data.content_block?.type === "tool_use") {
                const index = data.index ?? toolCallAcc.size;
                const next = {
                  name: data.content_block.name,
                  arguments: "",
                  id: data.content_block.id,
                };
                toolCallAcc.set(index, next);
                options?.onToolCallDelta?.({
                  index,
                  id: next.id,
                  name: next.name,
                  argumentsText: next.arguments,
                });
              } else if (data.type === "content_block_delta" && data.delta?.partial_json) {
                const idx = data.index ?? 0;
                const acc = toolCallAcc.get(idx);
                if (acc) {
                  acc.arguments += data.delta.partial_json;
                  options?.onToolCallDelta?.({
                    index: idx,
                    id: acc.id,
                    name: acc.name,
                    argumentsText: acc.arguments,
                  });
                }
              } else if (data.type === "content_block_delta" && data.delta?.type === "input_json_delta") {
                const idx = data.index ?? 0;
                const acc = toolCallAcc.get(idx);
                if (acc) {
                  acc.arguments += data.delta.partial_json || "";
                  options?.onToolCallDelta?.({
                    index: idx,
                    id: acc.id,
                    name: acc.name,
                    argumentsText: acc.arguments,
                  });
                }
              } else if (data.type === "message_delta" && data.delta?.stop_reason) {
                finishReason = String(data.delta.stop_reason);
              } else if (data.type === "message_stop" && data.message?.stop_reason) {
                finishReason = String(data.message.stop_reason);
              }
            } else if (providerType === "gemini") {
              contentChunk = data.candidates?.[0]?.content?.parts?.[0]?.text ?? "";
              const fr = data.candidates?.[0]?.finishReason;
              if (fr) finishReason = String(fr).toLowerCase();
            } else {
              contentChunk = data.choices?.[0]?.delta?.content ?? "";
              const fr = data.choices?.[0]?.finish_reason;
              if (fr) finishReason = String(fr);
              const toolDeltas = data.choices?.[0]?.delta?.tool_calls;
              if (Array.isArray(toolDeltas)) {
                for (const td of toolDeltas) {
                  const idx = td.index ?? 0;
                  const existing = toolCallAcc.get(idx) || { name: "", arguments: "" };
                  if (td.id) existing.id = td.id;
                  if (td.function?.name) existing.name = td.function.name;
                  if (td.function?.arguments) existing.arguments += td.function.arguments;
                  toolCallAcc.set(idx, existing);
                  options?.onToolCallDelta?.({
                    index: idx,
                    id: existing.id,
                    name: existing.name,
                    argumentsText: existing.arguments,
                  });
                }
              }
            }

            if (contentChunk) {
              accumulatedText += contentChunk;
              onChunk(contentChunk);
            }
          } catch {
            // partial JSON — ignore
          }
        }
      }
    } catch (streamErr: any) {
      if (abortSignal?.aborted) throw streamErr;
      const msg = String(streamErr?.message || streamErr);
      const stalled = /stream stalled|network|fetch|ECONNRESET|연결/i.test(msg);
      // Partial stream + drop → bubble up so agent loop can retry the turn
      if (stalled) {
        try {
          await reader.cancel();
        } catch {
          /* ignore */
        }
        throw new Error(`연결 실패: ${msg}`);
      }
      // Mid-stream failure on local/genesis with no text yet → non-stream fallback
      if (providerType === "genesis" || !accumulatedText) {
        console.warn("[LLMProviderService] SSE mid-stream failure, non-stream fallback:", streamErr);
        return this.fallbackNonStreamChat(
          messages,
          onChunk,
          systemPrompt,
          overrideModel,
          abortSignal
        );
      }
      throw streamErr;
    } finally {
      reader.releaseLock();
    }

    const toolCalls: Array<{ name: string; arguments: Record<string, string> }> = [];
    for (const [, acc] of toolCallAcc) {
      if (!acc.name) continue;
      let argsObj: Record<string, string> = {};
      try {
        const parsed = JSON.parse(acc.arguments || "{}");
        for (const [k, v] of Object.entries(parsed)) {
          argsObj[k] = typeof v === "string" ? v : JSON.stringify(v);
        }
      } catch {
        argsObj = { raw: acc.arguments };
      }
      toolCalls.push({ name: acc.name, arguments: argsObj });
    }

    const truncated =
      finishReason === "length" ||
      finishReason === "max_tokens" ||
      finishReason === "max_output_tokens";

    const streamMetrics = {
      ttftMs:
        firstDeltaAt === null
          ? performance.now() - streamStartedAt
          : firstDeltaAt - streamStartedAt,
      durationMs: performance.now() - streamStartedAt,
      chunkCount: streamChunkCount,
    };
    const tps = streamMetrics.durationMs > 0 ? (streamChunkCount / (streamMetrics.durationMs / 1000)) : 0;
    Object.assign(streamMetrics, { tps });
    if (
      options?.profile !== undefined ||
      (enableNativeTools && toolCalls.length > 0) ||
      truncated
    ) {
      return {
        text: accumulatedText,
        ...(toolCalls.length ? { toolCalls } : {}),
        finishReason,
        truncated,
        ...streamMetrics,
      };
    }
    return accumulatedText;
  }

  /** Non-stream chatWithHistory + simulated chunks for SSE failures (C7) */
  private async fallbackNonStreamChat(
    messages: ChatHistoryMessage[],
    onChunk: (chunk: string) => void,
    systemPrompt?: string,
    overrideModel?: string,
    abortSignal?: AbortSignal
  ): Promise<string> {
    if (abortSignal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }
    console.warn("[LLMProviderService] Falling back to non-stream chatWithHistory");
    const full = await this.chatWithHistory(messages, systemPrompt, overrideModel);
    if (abortSignal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }
    // Simulate streaming in modest chunks for UI typing effect
    const chunkSize = 24;
    for (let i = 0; i < full.length; i += chunkSize) {
      if (abortSignal?.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }
      onChunk(full.slice(i, i + chunkSize));
    }
    return full;
  }

  /** Test connectivity to the currently configured provider */
  async testConnection(
    providerType: ProviderType,
    baseUrl: string,
    apiKey: string,
    model?: string
  ): Promise<ConnectionTestResult> {
    return invoke<ConnectionTestResult>("test_provider_connection", {
      providerType,
      baseUrl,
      apiKey: apiKey || null,
      model: model || null,
    });
  }

  /** Get token limits for the specified provider and model */
  async getModelLimits(
    providerType: ProviderType,
    model: string
  ): Promise<ModelLimits> {
    return invoke<ModelLimits>("get_model_limits", {
      providerType,
      model,
    });
  }

  addChangeListener(fn: ChangeListener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private notifyListeners(): void {
    const cfg = this.getConfig();
    this.listeners.forEach((fn) => fn(cfg));
  }
}

export const LLMProviderService = new LLMProviderServiceClass();

/** Short label for composer model chip (e.g. Qwen2.5-Coder-7B). */
export function shortModelName(modelId: string): string {
  if (!modelId) return "Model";
  const base = modelId.split("/").pop() || modelId;
  return base.replace(/-Instruct$/i, "").replace(/-it$/i, "");
}


