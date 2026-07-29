import React, { useState, useEffect } from "react";
import { invoke } from "@tauri-apps/api/core";
import { LLMProviderService, PROVIDER_META } from "../services/llmProviderService";
import { Loader2, Play, Trash2, CheckCircle2, RefreshCw, ChevronDown, HardDrive, Layers, GraduationCap, Info } from "lucide-react";
import { DialogService } from "../services/dialogService";
import { summarizeErrorBody } from "../utils/errorText";

interface ModelSurgeryPanelProps {
  theme: "dark" | "light";
}

// Reusable form field components
const FieldLabel: React.FC<{ label: string; hint?: string }> = ({ label, hint }) => (
  <div className="flex items-center gap-1.5 mb-1">
    <label className="text-[11px] font-medium text-zinc-600 dark:text-zinc-400">{label}</label>
    {hint && (
      <span title={hint} className="cursor-help text-zinc-300 dark:text-zinc-600 hover:text-zinc-500 dark:hover:text-zinc-400 transition-colors">
        <Info size={11} />
      </span>
    )}
  </div>
);

const inputCls =
  "w-full bg-white dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-700 rounded-lg px-3 py-2 text-[12px] text-zinc-800 dark:text-zinc-200 outline-none focus:border-zinc-400 dark:focus:border-zinc-500 transition-colors placeholder:text-zinc-300 dark:placeholder:text-zinc-600";

const selectCls =
  "w-full bg-white dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-700 rounded-lg px-3 py-2 text-[12px] text-zinc-800 dark:text-zinc-200 outline-none focus:border-zinc-400 dark:focus:border-zinc-500 transition-colors appearance-none cursor-pointer";

const SectionHeader: React.FC<{ icon: React.ReactNode; title: string; subtitle: string }> = ({ icon, title, subtitle }) => (
  <div className="flex items-start gap-3 pb-4 mb-1 border-b border-zinc-100 dark:border-zinc-800">
    <div className="w-8 h-8 rounded-lg bg-zinc-100 dark:bg-zinc-800 flex items-center justify-center shrink-0 mt-0.5">
      {icon}
    </div>
    <div>
      <div className="text-[13px] font-semibold text-zinc-800 dark:text-zinc-100">{title}</div>
      <div className="text-[11px] text-zinc-400 dark:text-zinc-500 mt-0.5 leading-relaxed">{subtitle}</div>
    </div>
  </div>
);

const StatusBadge: React.FC<{ active: boolean }> = ({ active }) => (
  <span className={`inline-flex items-center gap-1 text-[10px] px-2 py-0.5 rounded-full font-medium ${
    active
      ? "bg-zinc-100 dark:bg-zinc-800 text-zinc-500 dark:text-zinc-400"
      : "bg-zinc-50 dark:bg-zinc-900 text-zinc-400 dark:text-zinc-500"
  }`}>
    <span className={`w-1.5 h-1.5 rounded-full ${active ? "bg-emerald-400" : "bg-zinc-300 dark:bg-zinc-600"}`} />
    {active ? "활성" : "비활성"}
  </span>
);

export const ModelSurgeryPanel: React.FC<ModelSurgeryPanelProps> = ({ theme }) => {
  const defaultModel =
    LLMProviderService.getConfig().model || PROVIDER_META.genesis.defaultModel;

  // Model loading states
  const [modelId, setModelId] = useState(defaultModel);
  const [precision, setPrecision] = useState("fp16");
  const [offload, setOffload] = useState("auto");
  const [isLoadingModel, setIsLoadingModel] = useState(false);
  const [activeModels, setActiveModels] = useState<string[]>([]);

  // Adapter states
  const [adapterModelId, setAdapterModelId] = useState(defaultModel);
  const [adapterName, setAdapterName] = useState("code_adapter_v1");
  const [rank, setRank] = useState(16);
  const [alpha, setAlpha] = useState(32);
  const [isAttachingAdapter, setIsAttachingAdapter] = useState(false);
  const [loadedAdapters, setLoadedAdapters] = useState<Record<string, any>>({});

  // Training states
  const [trainingStrategy, setTrainingStrategy] = useState("qlora");
  const [trainModelId, setTrainModelId] = useState(defaultModel);
  const [datasetPath, setDatasetPath] = useState("");
  const [epochs, setEpochs] = useState(3);
  const [batchSize, setBatchSize] = useState(2);
  const [isStartingTraining, setIsStartingTraining] = useState(false);
  const [trainingStatus, setTrainingStatus] = useState<any>(null);

  const getBaseUrl = () => {
    const fullUrl = LLMProviderService.getConfig().baseUrl || "http://localhost:8000/v1";
    return fullUrl.replace(/\/v1\/?$/, "");
  };

  const getApiKey = () => LLMProviderService.getConfig().apiKey || "";

  const getAuthHeaders = (): Record<string, string> => {
    const key = getApiKey();
    return key ? { "Authorization": `Bearer ${key}` } : {};
  };

  const refreshStatus = async () => {
    try {
      const rootUrl = getBaseUrl();
      const authHeaders = getAuthHeaders();
      const res = await fetch(`${rootUrl}/health`, { headers: authHeaders });
      let nextModels: string[] = [];
      if (res.ok) {
        const data = await res.json();
        nextModels = Array.isArray(data.loaded_models) ? data.loaded_models : [];
        setActiveModels((prev) =>
          prev.length === nextModels.length && prev.every((m, i) => m === nextModels[i])
            ? prev
            : nextModels
        );
      }
      const activeModel = nextModels[0] || modelId;
      if (activeModel) {
        const adapterRes = await fetch(`${rootUrl}/v1/adapters?model_id=${encodeURIComponent(activeModel)}`, { headers: authHeaders });
        if (adapterRes.ok) {
          const adapterData = await adapterRes.json();
          const nextAdapters = adapterData.adapters || {};
          setLoadedAdapters((prev) =>
            JSON.stringify(prev) === JSON.stringify(nextAdapters) ? prev : nextAdapters
          );
        }
      }
    } catch (e) {
      console.warn("Failed to fetch engine status:", e);
    }
  };

  useEffect(() => {
    const syncFromProvider = () => {
      const providerModel = LLMProviderService.getConfig().model;
      if (providerModel) {
        setModelId(providerModel);
        setAdapterModelId(providerModel);
        setTrainModelId(providerModel);
      }
    };
    syncFromProvider();
    return LLMProviderService.addChangeListener(syncFromProvider);
  }, []);

  useEffect(() => {
    refreshStatus();
    const interval = setInterval(refreshStatus, 8000);
    return () => clearInterval(interval);
    // Do not depend on activeModels — refreshStatus calls setActiveModels and
    // would retrigger this effect forever (max update depth / React #185).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    let trainInterval: any;
    if (trainingStatus?.status === "running") {
      trainInterval = setInterval(async () => {
        try {
          const rootUrl = getBaseUrl();
          const res = await invoke<any>("get_training_status", { baseUrl: `${rootUrl}/v1`, apiKey: getApiKey() || null });
          setTrainingStatus(res);
        } catch (err) {
          console.error("Failed to query training status:", err);
        }
      }, 3000);
    }
    return () => { if (trainInterval) clearInterval(trainInterval); };
  }, [trainingStatus]);

  const handleLoadModel = async () => {
    setIsLoadingModel(true);
    const rootUrl = getBaseUrl();
    const apiKey = getApiKey();

    try {
      await invoke("load_engine_model", { baseUrl: `${rootUrl}/v1`, modelId, precision, offload, apiKey: apiKey || null });
      DialogService.alert(`모델 '${modelId}'이(가) 메모리에 로드되었습니다.`, "성공");
      refreshStatus();
    } catch (e: any) {
      DialogService.alert(e?.message || String(e), "모델 로드 실패");
    } finally {
      setIsLoadingModel(false);
    }
  };

  const handleUnloadModel = async (idToUnload: string) => {
    try {
      const rootUrl = getBaseUrl();
      await invoke("unload_engine_model", { baseUrl: `${rootUrl}/v1`, modelId: idToUnload, apiKey: getApiKey() || null });
      DialogService.alert(`모델이 메모리에서 해제되었습니다.`, "완료");
      refreshStatus();
    } catch (e: any) {
      DialogService.alert(`모델 해제 실패: ${e}`, "오류");
    }
  };

  const handleAttachAdapter = async () => {
    setIsAttachingAdapter(true);
    try {
      const rootUrl = getBaseUrl();
      const res = await fetch(`${rootUrl}/v1/adapters/attach`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...getAuthHeaders() },
        body: JSON.stringify({ model_id: adapterModelId, adapter_name: adapterName, r: rank, lora_alpha: alpha }),
      });
      if (res.ok) {
        DialogService.alert(`어댑터 '${adapterName}'이(가) 연결되었습니다.`, "성공");
        refreshStatus();
      } else {
        throw new Error(summarizeErrorBody(await res.text()));
      }
    } catch (e: any) {
      DialogService.alert(`어댑터 연결 실패: ${e.message || e}`, "오류");
    } finally {
      setIsAttachingAdapter(false);
    }
  };

  const handleActivateAdapter = async (name: string) => {
    try {
      const rootUrl = getBaseUrl();
      const res = await fetch(`${rootUrl}/v1/adapters/activate`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...getAuthHeaders() },
        body: JSON.stringify({ model_id: activeModels[0] || adapterModelId, adapter_name: name }),
      });
      if (res.ok) {
        DialogService.alert(`어댑터 '${name}'이(가) 활성화되었습니다.`, "성공");
        refreshStatus();
      } else {
        throw new Error(summarizeErrorBody(await res.text()));
      }
    } catch (e: any) {
      DialogService.alert(`어댑터 활성화 실패: ${e.message || e}`, "오류");
    }
  };

  const handleStartTraining = async () => {
    if (!datasetPath) {
      DialogService.alert("학습에 사용할 데이터셋 경로를 입력해 주세요.", "입력 필요");
      return;
    }
    setIsStartingTraining(true);
    try {
      const rootUrl = getBaseUrl();
      await invoke("trigger_fine_tuning", {
        baseUrl: `${rootUrl}/v1`,
        strategy: trainingStrategy,
        modelId: trainModelId,
        datasetPath,
        outputDir: "./genesis_training_output",
        epochs,
        batchSize,
        apiKey: getApiKey() || null,
      });
      setTrainingStatus({ status: "running", metrics: [], error: null });
      DialogService.alert("학습이 백그라운드에서 시작되었습니다.", "성공");
    } catch (e: any) {
      DialogService.alert(`학습 시작 실패: ${e}`, "오류");
    } finally {
      setIsStartingTraining(false);
    }
  };

  const PrimaryButton: React.FC<{
    onClick: () => void;
    disabled: boolean;
    loading: boolean;
    loadingText: string;
    children: React.ReactNode;
  }> = ({ onClick, disabled, loading, loadingText, children }) => (
    <button
      onClick={onClick}
      disabled={disabled}
      className="w-full mt-1 py-2 px-4 bg-zinc-800 hover:bg-zinc-700 dark:bg-zinc-200 dark:hover:bg-zinc-300 text-white dark:text-zinc-900 rounded-lg text-[12px] font-medium flex items-center justify-center gap-2 transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
    >
      {loading ? (
        <>
          <Loader2 size={13} className="animate-spin" />
          <span>{loadingText}</span>
        </>
      ) : children}
    </button>
  );

  return (
    <div data-theme={theme} className="w-full bg-white dark:bg-zinc-950 overflow-y-auto font-sans select-none">
      {/* Top info bar */}
      <div className="px-6 py-4 border-b border-zinc-100 dark:border-zinc-800">
        <h2 className="text-[14px] font-semibold text-zinc-800 dark:text-zinc-100">모델 관리</h2>
        <p className="text-[11.5px] text-zinc-400 dark:text-zinc-500 mt-0.5">
          AI 모델을 메모리에 불러오거나, 어댑터를 연결하거나, 직접 학습시킬 수 있습니다.
        </p>
      </div>

      <div className="p-6 grid grid-cols-1 md:grid-cols-3 gap-5">

        {/* ── Panel 1: Model Loader ──────────────────────────── */}
        <div className="bg-zinc-50 dark:bg-zinc-900/60 border border-zinc-200 dark:border-zinc-800 rounded-xl p-5 flex flex-col gap-4">
          <SectionHeader
            icon={<HardDrive size={15} className="text-zinc-500 dark:text-zinc-400" />}
            title="모델 불러오기"
            subtitle="HuggingFace 모델 ID 또는 로컬 폴더 경로를 입력하면 메모리에 불러옵니다."
          />

          <div className="flex flex-col gap-3.5">
            {/* Model ID */}
            <div>
              <FieldLabel
                label="모델 ID 또는 경로"
                hint="HuggingFace의 모델 이름(예: Qwen/Qwen2.5-7B) 또는 로컬 폴더 경로를 입력하세요."
              />
              <input
                type="text"
                value={modelId}
                onChange={(e) => setModelId(e.target.value)}
                placeholder="예: Qwen/Qwen2.5-Coder-7B-Instruct"
                className={inputCls + " font-mono"}
              />
            </div>

            {/* Precision + Offload */}
            <div className="grid grid-cols-2 gap-3">
              <div>
                <FieldLabel
                  label="정밀도 (메모리 용량)"
                  hint="낮을수록 VRAM을 적게 사용하지만 정확도가 약간 낮아질 수 있습니다. FP16이 일반적으로 좋습니다."
                />
                <div className="relative">
                  <select
                    value={precision}
                    onChange={(e) => setPrecision(e.target.value)}
                    className={selectCls}
                  >
                    <option value="bf16">BF16 · 고속 (추천)</option>
                    <option value="fp16">FP16 · 균형</option>
                    <option value="fp32">FP32 · 고정밀</option>
                    <option value="int8">INT8 · VRAM 절약</option>
                    <option value="nf4">NF4 · 최소 VRAM</option>
                  </select>
                  <ChevronDown size={12} className="absolute right-2.5 top-1/2 -translate-y-1/2 text-zinc-400 pointer-events-none" />
                </div>
              </div>

              <div>
                <FieldLabel
                  label="오프로딩"
                  hint="VRAM이 부족할 때 일부 연산을 CPU나 RAM으로 넘기는 기능입니다."
                />
                <div className="relative">
                  <select
                    value={offload}
                    onChange={(e) => setOffload(e.target.value)}
                    className={selectCls}
                  >
                    <option value="auto">자동 (권장)</option>
                    <option value="cpu">CPU로 오프로딩</option>
                    <option value="none">사용 안 함</option>
                  </select>
                  <ChevronDown size={12} className="absolute right-2.5 top-1/2 -translate-y-1/2 text-zinc-400 pointer-events-none" />
                </div>
              </div>
            </div>

            <PrimaryButton
              onClick={handleLoadModel}
              disabled={isLoadingModel || !modelId.trim()}
              loading={isLoadingModel}
              loadingText="불러오는 중..."
            >
              <HardDrive size={13} />
              <span>메모리에 불러오기</span>
            </PrimaryButton>
          </div>

          {/* Loaded models list */}
          <div className="pt-2 border-t border-zinc-100 dark:border-zinc-800">
            <div className="flex items-center justify-between mb-2">
              <span className="text-[11px] font-medium text-zinc-500 dark:text-zinc-400">현재 메모리에 있는 모델</span>
              <button
                onClick={refreshStatus}
                className="p-1 rounded hover:bg-zinc-100 dark:hover:bg-zinc-800 text-zinc-400 hover:text-zinc-600 dark:hover:text-zinc-300 transition-colors"
                title="새로고침"
              >
                <RefreshCw size={11} />
              </button>
            </div>
            {activeModels.length === 0 ? (
              <p className="text-[11.5px] text-zinc-300 dark:text-zinc-600">불러온 모델 없음</p>
            ) : (
              <div className="flex flex-col gap-1.5">
                {activeModels.map((m) => (
                  <div key={m} className="flex items-center justify-between px-2.5 py-2 rounded-lg bg-white dark:bg-zinc-900 border border-zinc-100 dark:border-zinc-800">
                    <span className="font-mono text-[11px] text-zinc-700 dark:text-zinc-300 truncate max-w-[75%]">{m}</span>
                    <button
                      onClick={() => handleUnloadModel(m)}
                      className="text-zinc-300 dark:text-zinc-600 hover:text-red-400 dark:hover:text-red-400 p-1 rounded transition-colors"
                      title="메모리에서 해제"
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>

        {/* ── Panel 2: LoRA Adapter ──────────────────────────── */}
        <div className="bg-zinc-50 dark:bg-zinc-900/60 border border-zinc-200 dark:border-zinc-800 rounded-xl p-5 flex flex-col gap-4">
          <SectionHeader
            icon={<Layers size={15} className="text-zinc-500 dark:text-zinc-400" />}
            title="LoRA 어댑터 연결"
            subtitle="모델을 재학습하지 않고 특수 목적 어댑터를 붙여 기능을 확장할 수 있습니다."
          />

          <div className="flex flex-col gap-3.5">
            {/* Target model */}
            <div>
              <FieldLabel
                label="연결할 모델 ID"
                hint="어댑터를 붙일 기준 모델의 ID를 입력합니다."
              />
              <input
                type="text"
                value={adapterModelId}
                onChange={(e) => setAdapterModelId(e.target.value)}
                placeholder="예: Qwen/Qwen2.5-Coder-7B-Instruct"
                className={inputCls + " font-mono"}
              />
            </div>

            {/* Adapter name */}
            <div>
              <FieldLabel
                label="어댑터 이름"
                hint="이 어댑터를 구분하는 이름을 지정합니다. 나중에 목록에서 이 이름으로 표시됩니다."
              />
              <input
                type="text"
                value={adapterName}
                onChange={(e) => setAdapterName(e.target.value)}
                placeholder="예: code_adapter_v1"
                className={inputCls}
              />
            </div>

            {/* Rank & Alpha */}
            <div className="grid grid-cols-2 gap-3">
              <div>
                <FieldLabel
                  label="Rank (R)"
                  hint="어댑터의 복잡도입니다. 높을수록 표현력이 좋아지지만 메모리를 더 씁니다. 보통 8~32 사용."
                />
                <input
                  type="number"
                  value={rank}
                  min={1}
                  max={256}
                  onChange={(e) => setRank(parseInt(e.target.value))}
                  className={inputCls}
                />
              </div>
              <div>
                <FieldLabel
                  label="Alpha (스케일)"
                  hint="어댑터 가중치의 스케일을 조절합니다. 보통 Rank의 2배 값을 사용합니다."
                />
                <input
                  type="number"
                  value={alpha}
                  min={1}
                  max={512}
                  onChange={(e) => setAlpha(parseInt(e.target.value))}
                  className={inputCls}
                />
              </div>
            </div>

            <PrimaryButton
              onClick={handleAttachAdapter}
              disabled={isAttachingAdapter || !adapterModelId.trim()}
              loading={isAttachingAdapter}
              loadingText="연결 중..."
            >
              <Layers size={13} />
              <span>어댑터 연결하기</span>
            </PrimaryButton>
          </div>

          {/* Loaded adapters */}
          <div className="pt-2 border-t border-zinc-100 dark:border-zinc-800">
            <span className="text-[11px] font-medium text-zinc-500 dark:text-zinc-400 block mb-2">연결된 어댑터 목록</span>
            {Object.keys(loadedAdapters).length === 0 ? (
              <p className="text-[11.5px] text-zinc-300 dark:text-zinc-600">연결된 어댑터 없음</p>
            ) : (
              <div className="flex flex-col gap-1.5">
                {Object.entries(loadedAdapters).map(([name, rec]: [string, any]) => (
                  <div key={name} className="flex items-center justify-between px-2.5 py-2 rounded-lg bg-white dark:bg-zinc-900 border border-zinc-100 dark:border-zinc-800">
                    <div className="flex flex-col min-w-0">
                      <span className="font-mono text-[11px] text-zinc-700 dark:text-zinc-300 font-medium truncate">{name}</span>
                      {rec.type && <span className="text-[10px] text-zinc-400 dark:text-zinc-500">{rec.type}</span>}
                    </div>
                    {rec.is_active ? (
                      <StatusBadge active={true} />
                    ) : (
                      <button
                        onClick={() => handleActivateAdapter(name)}
                        className="text-[10px] px-2.5 py-1 rounded-md bg-zinc-100 dark:bg-zinc-800 hover:bg-zinc-200 dark:hover:bg-zinc-700 text-zinc-600 dark:text-zinc-300 font-medium transition-colors"
                      >
                        활성화
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>

        {/* ── Panel 3: Fine-Tuning ────────────────────────────── */}
        <div className="bg-zinc-50 dark:bg-zinc-900/60 border border-zinc-200 dark:border-zinc-800 rounded-xl p-5 flex flex-col gap-4">
          <SectionHeader
            icon={<GraduationCap size={15} className="text-zinc-500 dark:text-zinc-400" />}
            title="모델 학습 (Fine-Tuning)"
            subtitle="내 데이터로 모델을 직접 학습시켜 특정 작업에 특화된 모델을 만들 수 있습니다."
          />

          <div className="flex flex-col gap-3.5">
            {/* Strategy + Base model */}
            <div className="grid grid-cols-2 gap-3">
              <div>
                <FieldLabel
                  label="학습 방식"
                  hint="QLoRA는 메모리를 가장 적게 쓰는 방식으로 보통 권장됩니다."
                />
                <div className="relative">
                  <select
                    value={trainingStrategy}
                    onChange={(e) => setTrainingStrategy(e.target.value)}
                    className={selectCls}
                  >
                    <option value="qlora">QLoRA · 메모리 절약 (추천)</option>
                    <option value="lora">LoRA · 균형</option>
                    <option value="full">Full · 고정밀 (VRAM 多)</option>
                    <option value="distill">지식 증류 (Teacher→Student)</option>
                  </select>
                  <ChevronDown size={12} className="absolute right-2.5 top-1/2 -translate-y-1/2 text-zinc-400 pointer-events-none" />
                </div>
              </div>

              <div>
                <FieldLabel
                  label="베이스 모델"
                  hint="학습을 시작할 기반 모델 ID를 입력합니다."
                />
                <input
                  type="text"
                  value={trainModelId}
                  onChange={(e) => setTrainModelId(e.target.value)}
                  placeholder="모델 ID"
                  className={inputCls + " font-mono"}
                />
              </div>
            </div>

            {/* Dataset path */}
            <div>
              <FieldLabel
                label="데이터셋 파일 경로"
                hint="학습에 사용할 JSON, JSONL 또는 CSV 파일의 경로를 입력합니다. 파일에 질문-답변 쌍이 포함되어 있어야 합니다."
              />
              <input
                type="text"
                value={datasetPath}
                onChange={(e) => setDatasetPath(e.target.value)}
                placeholder="예: C:/datasets/my_data.jsonl"
                className={inputCls}
              />
            </div>

            {/* Epochs + Batch size */}
            <div className="grid grid-cols-2 gap-3">
              <div>
                <FieldLabel
                  label="반복 횟수 (Epochs)"
                  hint="데이터셋을 몇 번 반복해서 학습할지 결정합니다. 보통 1~5 사이를 권장합니다."
                />
                <input
                  type="number"
                  value={epochs}
                  min={1}
                  max={100}
                  onChange={(e) => setEpochs(parseInt(e.target.value))}
                  className={inputCls}
                />
              </div>
              <div>
                <FieldLabel
                  label="배치 크기"
                  hint="한 번에 처리하는 데이터 수입니다. 작을수록 VRAM을 덜 씁니다. 보통 1~4 사용."
                />
                <input
                  type="number"
                  value={batchSize}
                  min={1}
                  max={64}
                  onChange={(e) => setBatchSize(parseInt(e.target.value))}
                  className={inputCls}
                />
              </div>
            </div>

            <PrimaryButton
              onClick={handleStartTraining}
              disabled={isStartingTraining || !datasetPath.trim()}
              loading={isStartingTraining}
              loadingText="학습 준비 중..."
            >
              <Play size={13} />
              <span>학습 시작하기</span>
            </PrimaryButton>
          </div>

          {/* Training status */}
          {trainingStatus && (
            <div className="pt-2 border-t border-zinc-100 dark:border-zinc-800">
              <div className="flex items-center justify-between mb-2">
                <span className="text-[11px] font-medium text-zinc-500 dark:text-zinc-400">학습 상태</span>
                <span className={`text-[10px] px-2 py-0.5 rounded-full font-medium ${
                  trainingStatus.status === "running"
                    ? "bg-zinc-100 dark:bg-zinc-800 text-zinc-500"
                    : trainingStatus.status === "completed"
                    ? "bg-zinc-100 dark:bg-zinc-800 text-zinc-500"
                    : "bg-red-50 dark:bg-red-950/20 text-red-400"
                }`}>
                  {trainingStatus.status === "running" ? "진행 중" :
                   trainingStatus.status === "completed" ? "완료" : "오류"}
                </span>
              </div>

              {trainingStatus.status === "running" && (
                <div className="flex items-center gap-2 text-[11px] text-zinc-400 dark:text-zinc-500">
                  <RefreshCw size={11} className="animate-spin" />
                  <span>백그라운드에서 학습이 진행 중입니다...</span>
                </div>
              )}

              {trainingStatus.status === "completed" && (
                <div className="flex items-center gap-2 text-[11px] text-zinc-500 dark:text-zinc-400">
                  <CheckCircle2 size={11} className="text-emerald-400" />
                  <span>학습이 성공적으로 완료되었습니다.</span>
                </div>
              )}

              {trainingStatus.error && (
                <div className="mt-1 px-2.5 py-2 bg-red-50 dark:bg-red-950/20 border border-red-100 dark:border-red-900/30 rounded-lg text-[10.5px] text-red-500 dark:text-red-400 font-mono break-all">
                  {trainingStatus.error}
                </div>
              )}
            </div>
          )}
        </div>

      </div>
    </div>
  );
};
