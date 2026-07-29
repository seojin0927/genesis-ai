/** Connection / offline mode detection (B2). */

import { LLMProviderService } from "./llmProviderService";
import { AdapterService } from "./adapterService";

export type ConnectionMode = "online" | "local-only" | "offline" | "hybrid";

export class ConnectionModeService {
  static async detect(): Promise<{
    mode: ConnectionMode;
    label: string;
    detail: string;
  }> {
    const cfg = LLMProviderService.getConfig();
    const isGenesis = cfg.providerType === "genesis";
    const isLocalUrl = /localhost|127\.0\.0\.1/.test(cfg.baseUrl || "");
    const isRemoteTunnel = /ngrok|trycloudflare|\.dev\/v1|cloudflare/i.test(
      cfg.baseUrl || ""
    );

    if (isGenesis) {
      const health = await AdapterService.fetchHealth(cfg.baseUrl, cfg.apiKey);
      if (health.ok) {
        if (isLocalUrl && !isRemoteTunnel) {
          return {
            mode: "local-only",
            label: "Local-only",
            detail: "Genesis Engine 로컬 추론",
          };
        }
        return {
          mode: "online",
          label: "Online",
          detail: `Genesis Engine · ${cfg.model}`,
        };
      }
      return {
        mode: "offline",
        label: "Offline",
        detail: isRemoteTunnel
          ? "원격 터널(ngrok)에 연결할 수 없습니다. Colab 셀을 확인하세요."
          : "Genesis Engine에 연결할 수 없습니다",
      };
    }

    if (isLocalUrl && !cfg.apiKey) {
      const health = await AdapterService.fetchHealth(cfg.baseUrl, cfg.apiKey);
      if (health.ok) {
        return {
          mode: "local-only",
          label: "Local-only",
          detail: "로컬 추론 엔드포인트",
        };
      }
      return {
        mode: "offline",
        label: "Offline",
        detail: "로컬 엔진에 연결할 수 없습니다",
      };
    }

    if (!LLMProviderService.isReady()) {
      return {
        mode: "offline",
        label: "Offline",
        detail: "공급자 설정이 완료되지 않았습니다",
      };
    }

    const hasLocalAdapter = !!AdapterService.getPreferredAdapter();
    if (hasLocalAdapter) {
      return {
        mode: "hybrid",
        label: "Hybrid",
        detail: "클라우드 공급자 + 로컬 어댑터 선호",
      };
    }

    return {
      mode: "online",
      label: "Online",
      detail: `${cfg.providerType} · ${cfg.model}`,
    };
  }
}
