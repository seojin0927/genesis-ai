/**
 * qualityTier.ts
 * Elite Quality Engine — Quality Tier SSOT
 *
 * All implement/create/build requests default to "elite".
 * Only explicit spike/minimal/prototype keywords downgrade to "spike".
 * Edit/debug/refactor → "product" (precise patch, no unnecessary expansion).
 */

export type QualityTier = "elite" | "product" | "spike";

/** Spike keywords: user explicitly asks for minimal/prototype/spike (distinguished from small scope requests). */
const SPIKE_KEYWORDS =
  /(\b(spike|minimal|prototype only|poc|scaffolding only)\b)|(스파이크|미니멀|최소\s*구현|최소로\s*만들어|최소\s*스파이크|최소\s*버전|프로토타입\s*만)/i;

/** Intent categories that should receive product-tier (precise patch, not full rewrite). */
const PRODUCT_INTENTS = new Set(["edit", "debug", "refactor", "explore", "explain", "chat"]);

/**
 * Resolve the quality tier for a given request + intent combination.
 *
 * Priority:
 *  1. Explicit spike keyword → spike
 *  2. Non-implement intent (edit/debug/refactor/etc.) → product
 *  3. Everything else (implement / create / build) → elite
 *
 * NOTE: "작은", "간단한", "simple", "small" do NOT downgrade tier —
 *       they only affect scope (fileManifest size), not quality depth.
 */
export function resolveQualityTier(request: string, intent: string): QualityTier {
  try {
    const override = localStorage.getItem("genesis-quality-tier");
    if (override === "elite" || override === "product" || override === "spike") {
      return override;
    }
  } catch {
    // Ignore localStorage errors in non-browser envs
  }

  if (SPIKE_KEYWORDS.test(request)) return "spike";
  if (PRODUCT_INTENTS.has(intent)) return "product";
  return "elite";
}

export function isElite(tier: QualityTier): boolean {
  return tier === "elite";
}

/**
 * Strip "Minimal diff" or similar constraints that should not apply to elite-tier implement.
 * Only spike/product should honour "minimal diff" constraints.
 */
export function stripEliteIncompatibleConstraints(
  constraints: string[],
  tier: QualityTier
): string[] {
  if (tier !== "elite") return constraints;
  return constraints.filter(
    (c) => !/minimal\s*diff|change\s*only\s*what\s*is\s*required|작은\s*변경|최소\s*변경/i.test(c)
  );
}
