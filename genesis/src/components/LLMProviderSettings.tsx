import React, { useState, useCallback, useEffect, useRef } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  LLMProviderService,
  PROVIDER_META,
  ProviderType,
  type ActiveProviderConfig,
  type ConnectionTestResult,
} from "../services/llmProviderService";
import {
  CheckCircle,
  XCircle,
  Loader2,
  Eye,
  EyeOff,
  Wifi,
  WifiOff,
  ExternalLink,
  ChevronDown,
  ChevronUp,
  Zap,
  Server,
} from "lucide-react";

// ─── Provider Icon Components ─────────────────────────────────────────────────

import { Cpu } from "lucide-react";

function GenesisIcon({ size = 14 }: { size?: number }) {
  return <Cpu size={size} className="text-violet-500" />;
}

function OpenAIIcon({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor">
      <path d="M22.2819 9.8211a5.9847 5.9847 0 0 0-.5157-4.9108 6.0462 6.0462 0 0 0-6.5098-2.9A6.0651 6.0651 0 0 0 4.9807 4.1818a5.9847 5.9847 0 0 0-3.9977 2.9 6.0462 6.0462 0 0 0 .7427 7.0966 5.98 5.98 0 0 0 .511 4.9107 6.051 6.051 0 0 0 6.5146 2.9001A5.9847 5.9847 0 0 0 13.2599 24a6.0557 6.0557 0 0 0 5.7718-4.2058 5.9894 5.9894 0 0 0 3.9977-2.9001 6.0557 6.0557 0 0 0-.7475-7.0729zm-9.022 12.6081a4.4755 4.4755 0 0 1-2.8764-1.0408l.1419-.0804 4.7783-2.7582a.7948.7948 0 0 0 .3927-.6813v-6.7369l2.02 1.1686a.071.071 0 0 1 .038.052v5.5826a4.504 4.504 0 0 1-4.4945 4.4944zm-9.6607-4.1254a4.4708 4.4708 0 0 1-.5346-3.0137l.142.0852 4.783 2.7582a.7712.7712 0 0 0 .7806 0l5.8428-3.3685v2.3324a.0804.0804 0 0 1-.0332.0615L9.74 19.9502a4.4992 4.4992 0 0 1-6.1408-1.6464zM2.3408 7.8956a4.485 4.485 0 0 1 2.3655-1.9728V11.6a.7664.7664 0 0 0 .3879.6765l5.8144 3.3543-2.0201 1.1685a.0757.0757 0 0 1-.071 0l-4.8303-2.7865A4.504 4.504 0 0 1 2.3408 7.872zm16.5963 3.8558L13.1038 8.364 15.1192 7.2a.0757.0757 0 0 1 .071 0l4.8303 2.7913a4.4944 4.4944 0 0 1-.6765 8.1042v-5.6772a.79.79 0 0 0-.407-.667zm2.0107-3.0231l-.142-.0852-4.7735-2.7818a.7759.7759 0 0 0-.7854 0L9.409 9.2297V6.8974a.0662.0662 0 0 1 .0284-.0615l4.8303-2.7866a4.4992 4.4992 0 0 1 6.6802 4.66zM8.3065 12.863l-2.02-1.1638a.0804.0804 0 0 1-.038-.0567V6.0742a4.4992 4.4992 0 0 1 7.3757-3.4537l-.142.0805L8.704 5.459a.7948.7948 0 0 0-.3927.6813zm1.0976-2.3654l2.602-1.4998 2.6069 1.4998v2.9994l-2.5974 1.4997-2.6067-1.4997Z" />
    </svg>
  );
}

function AnthropicIcon({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor">
      <path d="M13.827 3.52h3.603L24 20h-3.603l-6.57-16.48zm-7.258 0h3.767L16.906 20h-3.674l-1.343-3.461H5.017L3.674 20H0L6.57 3.52zm4.132 9.959L8.453 7.687 6.205 13.479h4.496z" />
    </svg>
  );
}

function GeminiIcon({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor">
      <path d="M12 0C5.373 0 0 5.373 0 12s5.373 12 12 12 12-5.373 12-12S18.627 0 12 0zm0 21.6C6.702 21.6 2.4 17.298 2.4 12S6.702 2.4 12 2.4 21.6 6.702 21.6 12 17.298 21.6 12 21.6z" />
      <path d="M12 5.5c-.276 0-.5.224-.5.5v4.5H7c-.276 0-.5.224-.5.5s.224.5.5.5h4.5V16c0 .276.224.5.5.5s.5-.224.5-.5v-4.5H17c.276 0 .5-.224.5-.5s-.224-.5-.5-.5h-4.5V6c0-.276-.224-.5-.5-.5z" />
    </svg>
  );
}

function CustomIcon({ size = 14 }: { size?: number }) {
  return <Server size={size} />;
}

function NvidiaIcon({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" className="text-green-500">
      <path d="M14.654 0h3.585l-7.791 24H6.862zM21.282 0h2.718L16.208 24h-2.719zM0 0h2.718L8.681 24H5.964zM6.862 0h3.586l7.79 24h-3.586z" />
    </svg>
  );
}

const PROVIDER_ICONS: Record<ProviderType, React.FC<{ size?: number }>> = {
  genesis: GenesisIcon,
  openai: OpenAIIcon,
  anthropic: AnthropicIcon,
  gemini: GeminiIcon,
  custom: CustomIcon,
  nvidia: NvidiaIcon,
};

// ─── Pulse Indicator ─────────────────────────────────────────────────────────

function StatusPulse({ ok }: { ok: boolean }) {
  return (
    <span className="relative flex h-2 w-2">
      <span
        className={`animate-ping absolute inline-flex h-full w-full rounded-full opacity-75 ${
          ok ? "bg-emerald-400" : "bg-red-400"
        }`}
      />
      <span
        className={`relative inline-flex rounded-full h-2 w-2 ${
          ok ? "bg-emerald-500" : "bg-red-500"
        }`}
      />
    </span>
  );
}

// ─── Main Component ───────────────────────────────────────────────────────────

interface LLMProviderSettingsProps {
  theme: "dark" | "light";
  /** Called after provider config is saved */
  onConfigChange?: () => void;
}

export const LLMProviderSettings: React.FC<LLMProviderSettingsProps> = ({
  onConfigChange,
}) => {
  const [config, setConfig] = useState<ActiveProviderConfig>(
    LLMProviderService.getConfig()
  );
  const [showKey, setShowKey] = useState(false);
  const [testResult, setTestResultState] = useState<ConnectionTestResult | null>(LLMProviderService.testResult);
  const [isTesting, setIsTesting] = useState(false);
  const [showModelDropdown, setShowModelDropdown] = useState(false);
  const [modelFilter, setModelFilter] = useState("");
  const [showAdvanced, setShowAdvanced] = useState(false);
  const modelDropdownRef = useRef<HTMLDivElement>(null);

  // Model download progress & autoload states
  const [autoLoadMessage, setAutoLoadMessageState] = useState<string | null>(LLMProviderService.autoLoadMessage);
  const [autoLoadFailed, setAutoLoadFailedState] = useState<boolean>(LLMProviderService.autoLoadFailed);
  const [isAutoLoading, setIsAutoLoadingState] = useState<boolean>(LLMProviderService.isAutoLoading);

  const setTestResult = (val: ConnectionTestResult | null | ((prev: ConnectionTestResult | null) => ConnectionTestResult | null)) => {
    setTestResultState((prev) => {
      const next = typeof val === 'function' ? val(prev) : val;
      LLMProviderService.testResult = next;
      return next;
    });
  };

  const setAutoLoadMessage = (val: string | null) => {
    LLMProviderService.autoLoadMessage = val;
    setAutoLoadMessageState(val);
  };

  const setAutoLoadFailed = (val: boolean) => {
    LLMProviderService.autoLoadFailed = val;
    setAutoLoadFailedState(val);
  };

  const setIsAutoLoading = (val: boolean) => {
    LLMProviderService.isAutoLoading = val;
    setIsAutoLoadingState(val);
  };

  const meta = PROVIDER_META[config.providerType];
  const allProviders = Object.values(PROVIDER_META);

  const handleAutoLoadModel = useCallback(async () => {
    if (!config.model) return;
    setIsAutoLoading(true);
    setAutoLoadFailed(false);
    try {
      await invoke("load_engine_model", {
        baseUrl: config.baseUrl,
        modelId: config.model,
        precision: "fp16",
        offload: "auto",
        apiKey: config.apiKey || null,
      });
      
      setTestResult((prev) => {
        const base = prev || {
          success: true,
          latency_ms: null,
          error: null,
          models: [config.model!],
          loaded_models: [],
          warning: null,
        };
        return {
          ...base,
          warning: null,
          loaded_models: base.loaded_models.includes(config.model!)
            ? base.loaded_models
            : [...base.loaded_models, config.model!],
        };
      });
      setAutoLoadMessage("모델이 메모리에 성공적으로 로드되었습니다.");
    } catch (err: any) {
      console.error("Auto load model failed:", err);
      setAutoLoadFailed(true);
    } finally {
      setIsAutoLoading(false);
    }
  }, [config.baseUrl, config.model, config.apiKey]);

  // Sync from service on mount
  useEffect(() => {
    const unsub = LLMProviderService.addChangeListener(setConfig);
    return unsub;
  }, []);

  // Close model dropdown on outside click
  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (modelDropdownRef.current && !modelDropdownRef.current.contains(e.target as Node)) {
        setShowModelDropdown(false);
      }
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, []);

  // Auto-load model if connection test succeeds but model is not loaded (and not currently downloading)
  useEffect(() => {
    if (
      config.providerType === "genesis" &&
      testResult &&
      testResult.success &&
      config.model &&
      !testResult.loaded_models.includes(config.model) &&
      !autoLoadMessage &&
      !autoLoadFailed &&
      !isAutoLoading
    ) {
      handleAutoLoadModel();
    }
  }, [
    config.providerType,
    config.model,
    testResult,
    autoLoadMessage,
    autoLoadFailed,
    isAutoLoading,
    handleAutoLoadModel,
  ]);

  // Polling logic moved to App.tsx globally.

  const handleSelectProvider = useCallback((type: ProviderType) => {
    LLMProviderService.switchProvider(type);
    setTestResult(null);
    setAutoLoadMessage(null);
    setAutoLoadFailed(false);
    setShowKey(false);
    setModelFilter("");
  }, []);

  const handlePatch = useCallback(
    (patch: Partial<ActiveProviderConfig>) => {
      if (patch.model !== undefined || patch.providerType !== undefined) {
        setAutoLoadMessage(null);
      }
      const next = { ...config, ...patch };
      setConfig(next);
      LLMProviderService.setConfig(patch);
      onConfigChange?.();
    },
    [config, onConfigChange]
  );

  const handleTestConnection = useCallback(async () => {
    setIsTesting(true);
    setTestResult(null);
    setAutoLoadMessage(null);
    try {
      const result = await LLMProviderService.testConnection(
        config.providerType,
        config.baseUrl,
        config.apiKey,
        config.model
      );
      setTestResult(result);
      // Auto-populate available models if empty
      if (result.success && result.models.length > 0 && !config.model) {
        handlePatch({ model: result.models[0] });
      }
    } finally {
      setIsTesting(false);
    }
  }, [config, handlePatch]);

  const filteredSuggestedModels = [
    ...meta.suggestedModels,
    ...(testResult?.models ?? []),
  ]
    .filter((m, i, arr) => arr.indexOf(m) === i) // dedupe
    .filter((m) => m.toLowerCase().includes(modelFilter.toLowerCase()));

  return (
    <div className="flex flex-col gap-0 text-xs font-sans">
      {/* ── Section Header ─────────────────────────────────────────── */}
      <div className="px-3.5 py-2.5 border-b border-zinc-200 dark:border-zinc-800 bg-zinc-50/50 dark:bg-zinc-900/10">
        <div className="font-semibold text-zinc-700 dark:text-zinc-300 flex items-center gap-1.5">
          <Zap size={11} className="text-amber-500" />
          LLM 공급자 설정
        </div>
        <div className="text-[10px] text-zinc-400 dark:text-zinc-600 mt-0.5">
          현재:{" "}
          <span className="font-semibold text-zinc-600 dark:text-zinc-400">
            {meta.label}
          </span>{" "}
          — {config.model || "모델 미선택"}
        </div>
      </div>

      {/* ── Provider Selector Grid ──────────────────────────────────── */}
      <div className="p-2 border-b border-zinc-200 dark:border-zinc-800 bg-zinc-50/20 dark:bg-zinc-900/5">
        <div className="text-[10px] font-semibold text-zinc-400 uppercase tracking-wider mb-1.5 px-0.5">
          공급자 선택
        </div>
        <div className="grid grid-cols-3 gap-1">
          {allProviders.map((p) => {
            const Icon = PROVIDER_ICONS[p.id];
            const isActive = config.providerType === p.id;
            return (
              <button
                key={p.id}
                onClick={() => handleSelectProvider(p.id)}
                title={p.description}
                className={`flex flex-col items-center gap-1 px-1.5 py-2 rounded-md text-center transition-all duration-150 border ${
                  isActive
                    ? "bg-zinc-900 dark:bg-zinc-100 border-zinc-900 dark:border-zinc-100 text-white dark:text-zinc-900 shadow-sm"
                    : "bg-white dark:bg-zinc-900/60 border-zinc-200 dark:border-zinc-800 hover:border-zinc-400 dark:hover:border-zinc-600 text-zinc-500 dark:text-zinc-400 hover:text-zinc-800 dark:hover:text-zinc-200"
                }`}
              >
                <Icon size={13} />
                <span className="text-[9.5px] font-semibold leading-none">{p.label}</span>
              </button>
            );
          })}
        </div>
      </div>

      {/* ── Provider Description ────────────────────────────────────── */}
      <div className="px-3.5 py-2 border-b border-zinc-200 dark:border-zinc-800 bg-zinc-50/10 dark:bg-zinc-900/5">
        <p className="text-[10.5px] text-zinc-500 dark:text-zinc-400 leading-relaxed">
          {meta.description}
        </p>
        {meta.docsUrl && (
          <a
            href={meta.docsUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-0.5 text-[10px] text-blue-500 hover:underline mt-1"
          >
            문서 보기 <ExternalLink size={9} />
          </a>
        )}
      </div>

      {/* ── Base URL ────────────────────────────────────────────────── */}
      <div className="px-3 py-2 border-b border-zinc-200 dark:border-zinc-800 flex flex-col gap-1">
        <label className="text-[10px] font-semibold text-zinc-500 dark:text-zinc-400 uppercase tracking-wider flex items-center gap-1">
          Base URL
          {!meta.requiresBaseUrl && (
            <span className="text-[9px] font-normal text-zinc-400 normal-case">(기본값 사용 가능)</span>
          )}
        </label>
        <input
          type="text"
          value={config.baseUrl}
          onChange={(e) => handlePatch({ baseUrl: e.target.value })}
          placeholder={meta.urlPlaceholder}
          spellCheck={false}
          className="w-full bg-zinc-50 dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 rounded px-2 py-1.5 text-[11px] font-mono text-zinc-800 dark:text-zinc-200 placeholder-zinc-300 dark:placeholder-zinc-700 outline-none focus:border-zinc-500 dark:focus:border-zinc-500 transition-colors"
        />
      </div>

      {/* ── API Key ─────────────────────────────────────────────────── */}
      <div className="px-3 py-2 border-b border-zinc-200 dark:border-zinc-800 flex flex-col gap-1">
        <label className="text-[10px] font-semibold text-zinc-500 dark:text-zinc-400 uppercase tracking-wider flex items-center gap-1">
          API Key
          {!meta.requiresApiKey && (
            <span className="text-[9px] font-normal text-zinc-400 normal-case">(선택 사항)</span>
          )}
          {meta.requiresApiKey && (
            <span className="text-[9px] font-normal text-red-400 normal-case">*필수</span>
          )}
          <span className="ml-auto text-[9px] font-normal text-zinc-300 dark:text-zinc-600 normal-case">
            메모리에만 저장 (재시작 시 재입력)
          </span>
        </label>
        <div className="relative flex items-center">
          <input
            type={showKey ? "text" : "password"}
            value={config.apiKey}
            onChange={(e) => handlePatch({ apiKey: e.target.value })}
            placeholder={meta.keyPlaceholder}
            spellCheck={false}
            autoComplete="off"
            className="w-full bg-zinc-50 dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 rounded px-2 py-1.5 pr-7 text-[11px] font-mono text-zinc-800 dark:text-zinc-200 placeholder-zinc-300 dark:placeholder-zinc-700 outline-none focus:border-zinc-500 dark:focus:border-zinc-500 transition-colors"
          />
          <button
            onClick={() => setShowKey((v) => !v)}
            className="absolute right-2 text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200 transition-colors"
            title={showKey ? "숨기기" : "표시"}
          >
            {showKey ? <EyeOff size={11} /> : <Eye size={11} />}
          </button>
        </div>
      </div>

      {/* ── Model Selection ──────────────────────────────────────────── */}
      <div className="px-3 py-2 border-b border-zinc-200 dark:border-zinc-800 flex flex-col gap-1">
        <label className="text-[10px] font-semibold text-zinc-500 dark:text-zinc-400 uppercase tracking-wider">
          모델
        </label>

        {/* Model input + dropdown trigger */}
        <div className="relative" ref={modelDropdownRef}>
          <div className="flex gap-1">
            <input
              type="text"
              value={config.model}
              onChange={(e) => handlePatch({ model: e.target.value })}
              placeholder={meta.defaultModel || "모델 이름 입력..."}
              spellCheck={false}
              className="flex-1 bg-zinc-50 dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 rounded px-2 py-1.5 text-[11px] font-mono text-zinc-800 dark:text-zinc-200 placeholder-zinc-300 dark:placeholder-zinc-700 outline-none focus:border-zinc-500 dark:focus:border-zinc-500 transition-colors"
            />
            <button
              onClick={() => setShowModelDropdown((v) => !v)}
              className={`flex items-center gap-0.5 px-2 py-1 rounded border text-[10px] transition-all ${
                showModelDropdown
                  ? "bg-zinc-200 dark:bg-zinc-700 border-zinc-300 dark:border-zinc-600 text-zinc-800 dark:text-zinc-200"
                  : "bg-white dark:bg-zinc-900 border-zinc-200 dark:border-zinc-700 text-zinc-500 hover:border-zinc-400 dark:hover:border-zinc-500"
              }`}
              title="추천 모델 목록"
            >
              {showModelDropdown ? <ChevronUp size={10} /> : <ChevronDown size={10} />}
            </button>
          </div>

          {/* Dropdown */}
          {showModelDropdown && (
            <div className="absolute top-full left-0 right-0 mt-0.5 z-50 bg-white dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-700 rounded-lg shadow-2xl overflow-hidden max-h-48 flex flex-col">
              <div className="p-1.5 border-b border-zinc-100 dark:border-zinc-800">
                <input
                  type="text"
                  value={modelFilter}
                  onChange={(e) => setModelFilter(e.target.value)}
                  placeholder="모델 필터..."
                  autoFocus
                  className="w-full bg-zinc-50 dark:bg-zinc-900 px-2 py-1 text-[11px] font-mono outline-none rounded"
                />
              </div>
              <div className="overflow-y-auto flex-1 py-0.5">
                {filteredSuggestedModels.length === 0 ? (
                  <div className="px-3 py-2 text-[10px] text-zinc-400">
                    결과 없음
                  </div>
                ) : (
                  filteredSuggestedModels.map((m) => (
                    <button
                      key={m}
                      onClick={() => {
                        handlePatch({ model: m });
                        setShowModelDropdown(false);
                        setModelFilter("");
                      }}
                      className={`w-full text-left px-3 py-1.5 text-[11px] font-mono transition-colors ${
                        m === config.model
                          ? "bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900"
                          : "hover:bg-zinc-50 dark:hover:bg-zinc-800 text-zinc-700 dark:text-zinc-300"
                      }`}
                    >
                      {m}
                    </button>
                  ))
                )}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* ── Connection Test ──────────────────────────────────────────── */}
      <div className="px-3 py-2 border-b border-zinc-200 dark:border-zinc-800 flex flex-col gap-2">
        <button
          onClick={handleTestConnection}
          disabled={isTesting}
          className={`w-full flex items-center justify-center gap-1.5 py-1.5 rounded text-[11px] font-semibold transition-all border ${
            isTesting
              ? "bg-zinc-100 dark:bg-zinc-900 border-zinc-200 dark:border-zinc-800 text-zinc-400 cursor-not-allowed"
              : "bg-zinc-900 dark:bg-zinc-100 border-zinc-900 dark:border-zinc-100 text-white dark:text-zinc-900 hover:bg-zinc-700 dark:hover:bg-zinc-300 active:scale-[0.98]"
          }`}
        >
          {isTesting ? (
            <Loader2 size={11} className="animate-spin" />
          ) : testResult?.success ? (
            <Wifi size={11} />
          ) : testResult ? (
            <WifiOff size={11} />
          ) : (
            <Wifi size={11} />
          )}
          {isTesting ? "연결 테스트 중..." : "연결 테스트"}
        </button>


        {/* Test Result */}
        {testResult && (
          <div
            className={`flex flex-col gap-1 px-2.5 py-2 rounded-md text-[10.5px] border ${
              testResult.success
                ? "bg-emerald-50 dark:bg-emerald-950/30 border-emerald-200 dark:border-emerald-800/50 text-emerald-700 dark:text-emerald-400"
                : "bg-red-50 dark:bg-red-950/30 border-red-200 dark:border-red-800/50 text-red-700 dark:text-red-400"
            }`}
          >
            <div className="flex items-center gap-1.5 font-semibold">
              {testResult.success ? (
                <>
                  <StatusPulse ok={true} />
                  <CheckCircle size={11} />
                  연결 성공
                  {testResult.latency_ms !== null && (
                    <span className="ml-auto font-mono font-normal opacity-70">
                      {testResult.latency_ms}ms
                    </span>
                  )}
                </>
              ) : (
                <>
                  <StatusPulse ok={false} />
                  <XCircle size={11} />
                  연결 실패
                </>
              )}
            </div>
            {testResult.error && (
              <p className="text-[10px] font-mono leading-relaxed opacity-80 break-all">
                {testResult.error}
              </p>
            )}
            {testResult.success && testResult.models.length > 0 && (
              <p className="text-[10px] opacity-70">
                설치된 모델: {testResult.models.length}개
              </p>
            )}
            {testResult.success && testResult.loaded_models.length > 0 && (
              <p className="text-[10px] opacity-70">
                메모리 로드됨: {testResult.loaded_models.join(", ")}
              </p>
            )}
            {isAutoLoading ? (
              <p className="text-[10px] font-medium leading-relaxed text-blue-700 dark:text-blue-400 bg-blue-50 dark:bg-blue-950/30 border border-blue-200 dark:border-blue-800/50 rounded px-2 py-1.5 mt-0.5 flex items-center gap-1.5">
                <Loader2 size={10} className="animate-spin" /> 모델을 메모리에 로드하는 중입니다...
              </p>
            ) : autoLoadMessage ? (
              <p className="text-[10px] font-medium leading-relaxed text-emerald-700 dark:text-emerald-400 bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-800/50 rounded px-2 py-1.5 mt-0.5">
                {autoLoadMessage}
              </p>
            ) : autoLoadFailed ? (
              <p className="text-[10px] font-medium leading-relaxed text-red-700 dark:text-red-400 bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-800/50 rounded px-2 py-1.5 mt-0.5">
                모델 자동 로드에 실패했습니다. (백엔드 로그 확인)
              </p>
            ) : testResult.warning ? (
              <p className="text-[10px] font-medium leading-relaxed text-amber-700 dark:text-amber-400 bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800/50 rounded px-2 py-1.5 mt-0.5">
                {testResult.warning}
              </p>
            ) : null}
          </div>
        )}
      </div>

      {/* ── Ready Status ─────────────────────────────────────────────── */}
      <div className="px-3 py-2 flex items-center gap-2">
        {LLMProviderService.isReady() ? (
          <>
            <StatusPulse ok={true} />
            <span className="text-[10.5px] text-emerald-600 dark:text-emerald-400 font-semibold">
              준비 완료 — {meta.label} / {config.model}
            </span>
          </>
        ) : (
          <>
            <StatusPulse ok={false} />
            <span className="text-[10.5px] text-zinc-400 dark:text-zinc-600">
              {!config.model
                ? "모델을 선택하세요"
                : !config.baseUrl
                ? "Base URL을 입력하세요"
                : meta.requiresApiKey && !config.apiKey
                ? "API Key를 입력하세요"
                : "설정을 확인하세요"}
            </span>
          </>
        )}
      </div>

      {/* ── Advanced Toggle ───────────────────────────────────────────── */}
      <button
        onClick={() => setShowAdvanced((v) => !v)}
        className="flex items-center justify-between px-3.5 py-2 border-t border-zinc-200 dark:border-zinc-800 text-[10px] text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-300 transition-colors"
      >
        <span className="font-semibold uppercase tracking-wider">고급 정보</span>
        {showAdvanced ? <ChevronUp size={10} /> : <ChevronDown size={10} />}
      </button>

      {showAdvanced && (
        <div className="px-3.5 py-2 bg-zinc-50/50 dark:bg-zinc-900/20 border-t border-zinc-100 dark:border-zinc-800/50 flex flex-col gap-1 text-[10px] text-zinc-500 dark:text-zinc-500">
          <div className="flex justify-between">
            <span>공급자 타입</span>
            <span className="font-mono text-zinc-700 dark:text-zinc-300">{config.providerType}</span>
          </div>
          <div className="flex justify-between">
            <span>Base URL</span>
            <span className="font-mono text-zinc-700 dark:text-zinc-300 truncate max-w-[140px]" title={config.baseUrl}>
              {config.baseUrl || "(없음)"}
            </span>
          </div>
          <div className="flex justify-between">
            <span>API Key</span>
            <span className="font-mono text-zinc-700 dark:text-zinc-300">
              {config.apiKey ? `${"•".repeat(Math.min(config.apiKey.length, 8))}` : "(없음)"}
            </span>
          </div>
          <div className="flex justify-between">
            <span>모델</span>
            <span className="font-mono text-zinc-700 dark:text-zinc-300">{config.model || "(없음)"}</span>
          </div>
          <div className="mt-1 pt-1 border-t border-zinc-200 dark:border-zinc-800 text-[9.5px] text-zinc-400 dark:text-zinc-600 leading-relaxed">
            ⚠ API 키는 앱 재시작 시 초기화됩니다. localStorage에 저장되지 않습니다.
          </div>
        </div>
      )}
    </div>
  );
};
