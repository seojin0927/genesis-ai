import React, { useEffect, useState } from "react";
import { Activity, Cpu, Wifi } from "lucide-react";
import { LLMProviderService } from "../services/llmProviderService";
import { AdapterService, AdapterInfo } from "../services/adapterService";
import { ConnectionModeService, ConnectionMode } from "../services/connectionModeService";

/** B1 + B2 + B4: adapter picker, connection mode, VRAM/RAM strip */
export const EngineStatusBar: React.FC = () => {
  const [mode, setMode] = useState<{ mode: ConnectionMode; label: string; detail: string } | null>(null);
  const [health, setHealth] = useState<Awaited<ReturnType<typeof AdapterService.fetchHealth>> | null>(null);
  const [adapters, setAdapters] = useState<AdapterInfo[]>([]);
  const [activeAdapter, setActiveAdapter] = useState<string | null>(AdapterService.getPreferredAdapter());
  const [busy, setBusy] = useState(false);

  const refresh = async () => {
    const cfg = LLMProviderService.getConfig();
    const m = await ConnectionModeService.detect();
    setMode(m);
    if (cfg.providerType === "genesis" || /localhost|127\.0\.0\.1/.test(cfg.baseUrl)) {
      const h = await AdapterService.fetchHealth(cfg.baseUrl, cfg.apiKey);
      setHealth(h);
      if (h.ok && cfg.model) {
        try {
          const list = await AdapterService.listAdapters(cfg.baseUrl, cfg.model);
          setAdapters(list);
        } catch {
          setAdapters([]);
        }
      }
    } else {
      setHealth(null);
      setAdapters([]);
    }
  };

  useEffect(() => {
    refresh();
    const unsub = LLMProviderService.addChangeListener(() => {
      void refresh();
    });
    const t = setInterval(() => void refresh(), 15000);
    return () => {
      unsub();
      clearInterval(t);
    };
  }, []);

  const handleActivate = async (name: string) => {
    const cfg = LLMProviderService.getConfig();
    setBusy(true);
    try {
      await AdapterService.activateAdapter(cfg.baseUrl, cfg.model, name);
      setActiveAdapter(name);
      await refresh();
    } catch (err) {
      console.warn("[EngineStatusBar] activate failed:", err);
    } finally {
      setBusy(false);
    }
  };

  const modeColor =
    mode?.mode === "local-only"
      ? "text-emerald-500"
      : mode?.mode === "hybrid"
      ? "text-amber-500"
      : "text-sky-500";

  return (
    <div className="flex items-center gap-2 whitespace-nowrap shrink-0 text-[10px]">
      {mode && mode.mode !== "offline" && (
        <span className={`flex items-center gap-1 ${modeColor}`} title={mode.detail}>
          <Wifi size={10} />
          {mode.label}
        </span>
      )}
      {health?.ok && (health.vram_total_mb || health.ram_used_mb) && (
        <span className="flex items-center gap-1 text-zinc-400 dark:text-zinc-500" title="리소스">
          <Activity size={10} />
          {health.vram_used_mb != null && health.vram_total_mb != null
            ? `VRAM ${Math.round(health.vram_used_mb)}/${Math.round(health.vram_total_mb)}MB`
            : health.ram_used_mb != null
            ? `RAM ~${Math.round(health.ram_used_mb)}MB`
            : "Engine OK"}
        </span>
      )}
      {adapters.length > 0 && (
        <label className="flex items-center gap-1 text-zinc-500 dark:text-zinc-400">
          <Cpu size={10} />
          <select
            disabled={busy}
            value={activeAdapter || ""}
            onChange={(e) => {
              const v = e.target.value;
              if (v) void handleActivate(v);
            }}
            className="bg-transparent border border-zinc-200 dark:border-zinc-700 rounded px-1 py-0.5 max-w-[120px] text-[10px] outline-none"
            title="프로젝트 LoRA 어댑터"
          >
            <option value="">LoRA 없음</option>
            {adapters.map((a) => (
              <option key={a.name} value={a.name}>
                {a.name}
              </option>
            ))}
          </select>
        </label>
      )}
    </div>
  );
};
