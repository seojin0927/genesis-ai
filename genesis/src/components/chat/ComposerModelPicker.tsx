import React, { useEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronDown, Loader2, Search } from "lucide-react";
import {
  LLMProviderService,
  PROVIDER_META,
  shortModelName,
  type ActiveProviderConfig,
  type BootstrapState,
} from "../../services/llmProviderService";

interface ComposerModelPickerProps {
  selectedModelId: string;
  onSelectModel: (id: string) => void;
  disabled?: boolean;
}

export const ComposerModelPicker: React.FC<ComposerModelPickerProps> = ({
  selectedModelId,
  onSelectModel,
  disabled,
}) => {
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState("");
  const [bootstrap, setBootstrap] = useState<BootstrapState>(
    LLMProviderService.bootstrapState
  );
  const [config, setConfig] = useState<ActiveProviderConfig>(() =>
    LLMProviderService.getConfig()
  );
  const [ready, setReady] = useState<boolean>(() => LLMProviderService.isReady());
  const rootRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  useEffect(() => LLMProviderService.addBootstrapListener(setBootstrap), []);
  useEffect(
    () =>
      LLMProviderService.addChangeListener((cfg) => {
        setConfig(cfg);
        setReady(LLMProviderService.isReady());
      }),
    []
  );

  // Genesis Engine has a real auto-bootstrap probe (connect → load model),
  // so its phase machine (connecting/loading/ready/error) is meaningful.
  // Every other provider is "ready" purely from having complete config
  // (base URL + model + api key if required) — actual reachability is only
  // proven at request time, same as the composer's Send button gating.
  const isGenesis = config.providerType === "genesis";

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", onDoc);
    return () => document.removeEventListener("mousedown", onDoc);
  }, [open]);

  useEffect(() => {
    if (!open) {
      setFilter("");
      return;
    }
    const id = window.setTimeout(() => searchRef.current?.focus(), 0);
    return () => window.clearTimeout(id);
  }, [open]);

  const models = useMemo(() => {
    const meta = PROVIDER_META[config.providerType];
    const fromTest = LLMProviderService.testResult?.models ?? [];
    return [...meta.suggestedModels, ...fromTest].filter(
      (m, i, arr) => arr.indexOf(m) === i
    );
  }, [open, selectedModelId, bootstrap.phase, config.providerType]);

  const filteredModels = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return models;
    return models.filter((m) => {
      const short = shortModelName(m).toLowerCase();
      const provider = m.includes("/") ? m.split("/")[0].toLowerCase() : "";
      return (
        m.toLowerCase().includes(q) ||
        short.includes(q) ||
        provider.includes(q)
      );
    });
  }, [models, filter]);

  const isOffline = isGenesis ? bootstrap.phase === "error" : !ready;
  const isLoading =
    isGenesis && (bootstrap.phase === "connecting" || bootstrap.phase === "loading");

  const label = isGenesis
    ? bootstrap.phase === "connecting"
      ? "Connecting"
      : bootstrap.phase === "loading"
      ? "Loading"
      : isOffline
      ? "Offline"
      : shortModelName(selectedModelId || "Auto")
    : isOffline
    ? "설정 필요"
    : shortModelName(selectedModelId || "Auto");

  const handlePick = (id: string) => {
    setOpen(false);
    setFilter("");
    onSelectModel(id);
  };

  return (
    <div ref={rootRef} className="relative flex items-center gap-2 min-w-0">
      <button
        type="button"
        disabled={disabled}
        onClick={() => setOpen((v) => !v)}
        title={
          isOffline
            ? isGenesis
              ? bootstrap.error || "연결 끊김"
              : "설정 → API 연결에서 Base URL / API 키 / 모델을 입력하세요"
            : selectedModelId || "모델 선택"
        }
        className={`h-6 max-w-[160px] inline-flex items-center gap-1 px-2 rounded-md text-[11px] font-medium transition-colors disabled:opacity-40 ${
          isOffline
            ? "text-red-500 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30"
            : open
            ? "bg-zinc-200/90 dark:bg-zinc-800 text-zinc-800 dark:text-zinc-100"
            : "text-zinc-500 dark:text-zinc-400 hover:bg-zinc-100 dark:hover:bg-zinc-800/80 hover:text-zinc-700 dark:hover:text-zinc-200"
        }`}
      >
        {isLoading ? (
          <Loader2 size={11} className="animate-spin shrink-0 opacity-70" />
        ) : null}
        <span className="truncate">{label}</span>
        <ChevronDown
          size={10}
          className={`shrink-0 opacity-60 transition-transform ${open ? "rotate-180" : ""}`}
        />
      </button>

      {open && (
        <div className="absolute bottom-full left-0 mb-1.5 z-50 w-[280px] max-h-[320px] overflow-hidden rounded-xl border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 shadow-xl animate-in fade-in slide-in-from-bottom-1 duration-150">
          <div className="px-3 py-2 border-b border-zinc-100 dark:border-zinc-800">
            <div className="flex items-center justify-between gap-2">
              <div className="text-[10px] font-medium uppercase tracking-wide text-zinc-400">
                Model · {PROVIDER_META[config.providerType].label}
              </div>
            </div>
            {isGenesis && bootstrap.phase !== "idle" && bootstrap.message && (
              <div
                className={`mt-0.5 text-[10.5px] truncate ${
                  bootstrap.phase === "error"
                    ? "text-red-500"
                    : bootstrap.phase === "ready"
                    ? "text-emerald-600 dark:text-emerald-400"
                    : "text-zinc-500"
                }`}
                title={bootstrap.error || bootstrap.message}
              >
                {bootstrap.error
                  ? bootstrap.error.slice(0, 80)
                  : bootstrap.message}
              </div>
            )}
            {!isGenesis && isOffline && (
              <div
                className="mt-0.5 text-[10.5px] truncate text-amber-600 dark:text-amber-400"
                title="설정 → API 연결에서 Base URL / API 키 / 모델을 입력하세요"
              >
                연결 설정이 필요합니다
              </div>
            )}
            <div className="mt-2 relative">
              <Search
                size={12}
                className="absolute left-2 top-1/2 -translate-y-1/2 text-zinc-400 pointer-events-none"
              />
              <input
                ref={searchRef}
                type="text"
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
                onKeyDown={(e) => e.stopPropagation()}
                placeholder="모델 검색…"
                className="w-full h-7 pl-7 pr-2 rounded-md bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-700 text-[11px] text-zinc-800 dark:text-zinc-100 placeholder:text-zinc-400 outline-none focus:border-zinc-400 dark:focus:border-zinc-500"
              />
            </div>
          </div>

          <div className="max-h-[220px] overflow-y-auto custom-scrollbar py-1">
            {filteredModels.length === 0 ? (
              <div className="px-3 py-3 text-[11px] text-zinc-400">
                일치하는 모델 없음
              </div>
            ) : (
              filteredModels.map((m) => {
                const active = m === selectedModelId;
                return (
                  <button
                    key={m}
                    type="button"
                    onClick={() => handlePick(m)}
                    className={`w-full flex flex-col gap-1.5 px-3 py-2 text-left transition-colors ${
                      active
                        ? "bg-zinc-100 dark:bg-zinc-800/80 text-zinc-900 dark:text-zinc-100"
                        : "text-zinc-600 dark:text-zinc-300 hover:bg-zinc-50 dark:hover:bg-zinc-800/50"
                    }`}
                  >
                    <div className="flex items-center gap-2 text-[12px] w-full min-w-0">
                      <span className="truncate flex-1 font-medium">
                        {shortModelName(m)}
                      </span>
                      <span className="text-[9.5px] text-zinc-400 truncate max-w-[100px] font-mono">
                        {m.includes("/") ? m.split("/")[0] : ""}
                      </span>
                      {active && (
                        <Check size={12} className="text-emerald-500 shrink-0" />
                      )}
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </div>
      )}
    </div>
  );
};

