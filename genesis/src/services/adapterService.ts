/** Active LoRA adapter preference for Genesis Engine (B1). */

import { summarizeErrorBody } from "../utils/errorText";

const STORAGE_KEY = "genesis-active-adapter";

export interface AdapterInfo {
  name: string;
  active?: boolean;
}

export class AdapterService {
  static getPreferredAdapter(): string | null {
    try {
      return localStorage.getItem(STORAGE_KEY);
    } catch {
      return null;
    }
  }

  static setPreferredAdapter(name: string | null): void {
    try {
      if (!name) localStorage.removeItem(STORAGE_KEY);
      else localStorage.setItem(STORAGE_KEY, name);
    } catch {
      /* ignore */
    }
  }

  static engineRoot(baseUrl: string): string {
    return baseUrl.replace(/\/+$/, "").replace(/\/v1$/, "");
  }

  static async listAdapters(
    baseUrl: string,
    modelId: string
  ): Promise<AdapterInfo[]> {
    const root = this.engineRoot(baseUrl);
    const res = await fetch(
      `${root}/v1/adapters?model_id=${encodeURIComponent(modelId)}`
    );
    if (!res.ok) return [];
    const data = await res.json();
    const list = data.adapters || data || [];
    if (!Array.isArray(list)) return [];
    return list.map((a: any) =>
      typeof a === "string"
        ? { name: a }
        : { name: a.name || a.adapter_name, active: !!a.active }
    );
  }

  static async activateAdapter(
    baseUrl: string,
    modelId: string,
    adapterName: string
  ): Promise<void> {
    const root = this.engineRoot(baseUrl);
    const res = await fetch(`${root}/v1/adapters/activate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model_id: modelId, adapter_name: adapterName }),
    });
    if (!res.ok) {
      const t = await res.text();
      throw new Error(`어댑터 활성화 실패: ${summarizeErrorBody(t)}`);
    }
    this.setPreferredAdapter(adapterName);
  }

  static async fetchHealth(
    baseUrl: string,
    apiKey?: string | null
  ): Promise<{
    ok: boolean;
    vram_used_mb?: number;
    vram_total_mb?: number;
    ram_used_mb?: number;
    loaded_models?: string[];
    mode?: string;
  }> {
    try {
      const root = this.engineRoot(baseUrl);
      const headers: Record<string, string> = {
        "ngrok-skip-browser-warning": "true",
      };
      if (apiKey?.trim()) {
        headers["Authorization"] = `Bearer ${apiKey.trim()}`;
      }
      const res = await fetch(`${root}/health`, {
        headers,
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) return { ok: false };
      const data = await res.json();
      return {
        ok: true,
        vram_used_mb: data.vram_used_mb ?? data.vram?.used_mb,
        vram_total_mb: data.vram_total_mb ?? data.vram?.total_mb,
        ram_used_mb: data.ram_used_mb ?? data.ram?.used_mb,
        loaded_models: data.loaded_models || data.models,
        mode: data.mode,
      };
    } catch {
      return { ok: false };
    }
  }
}
