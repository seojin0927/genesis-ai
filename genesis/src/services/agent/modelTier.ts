import { LLMProviderService } from "../llmProviderService";

export type AgentTier = "slm" | "full";

// NOTE: parameter-count tokens use a negative lookbehind to avoid matching
// inside larger numbers (e.g. "7[Bb]" must not match the "7B" inside "17B"/"70B").
// Small/local models up to ~8B are weak/unreliable enough at strict tool-call
// protocols that they need the more forgiving "slm" nudge/retry budget —
// this previously excluded 4B/7B/8B, which caused local models like
// Qwen2.5-Coder-7B to be misclassified as "full" and given far too few
// no-tool-call retries before the agent aborted (see agent.ts maxNoToolRetries).
const SLM_MODEL_PATTERNS =
  /1\.5[Bb]|1\.3[Bb]|(?<![0-9])3[Bb]\b|(?<![0-9])2[Bb]\b|0\.5[Bb]|(?<![0-9])4[Bb]\b|(?<![0-9])7[Bb]\b|(?<![0-9])8[Bb]\b|Coder-1|coder-1\.5|tiny|mini|phi-3|phi3|gemma-2-2b|qwen2\.5-coder-1|qwen2\.5-coder-3/i;

/**
 * Detect whether the agent should run in SLM-optimized mode.
 * Override via localStorage `genesis-agent-tier` = "slm" | "full".
 */
export function detectAgentTier(modelOverride?: string): AgentTier {
  try {
    const forced = localStorage.getItem("genesis-agent-tier");
    if (forced === "slm" || forced === "full") return forced;
  } catch {
    /* ignore */
  }

  const config = LLMProviderService.getConfig();
  const model = (modelOverride || config.model || "").toLowerCase();

  // Genesis Engine: still detect "slm" for JSON nudge helpers only.
  // Capability limits (tools/context/planner) are identical to full.
  // Only 9B+ is treated as unambiguously "full" here — 4B/7B/8B models fall
  // through to the SLM_MODEL_PATTERNS check below and get "slm" treatment.
  if (config.providerType === "genesis") {
    if (/9[Bb]|13[Bb]|14[Bb]|32[Bb]|70[Bb]/.test(model) && !SLM_MODEL_PATTERNS.test(model)) {
      return "full";
    }
    // Small local models: mark as slm for protocol helpers, not for caps
    if (SLM_MODEL_PATTERNS.test(model)) return "slm";
    return "full";
  }

  if (config.providerType === "nvidia") {
    return "full";
  }

  if (SLM_MODEL_PATTERNS.test(model)) return "slm";
  return "full";
}
