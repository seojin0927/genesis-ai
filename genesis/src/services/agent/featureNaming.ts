/**
 * featureNaming.ts — Feature name SSOT (generic, no domain keyword maps).
 *
 * Priority:
 *  1. Explicit preferredName (planner feature_name)
 *  2. Quoted name in request
 *  3. PascalCase English token
 *  4. Latin word → PascalCase
 *  5. Fallback "Feature" (Hangul-only requests rely on planner feature_name)
 */

const STOP =
  /^(만들|구현|추가|생성|작성|create|implement|add|build|write|the|a|an|이|그|저|please|좀|해줘|해주세요)$/i;

function toPascal(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9가-힣_\s-]/g, " ").trim();
  if (!cleaned) return "";

  if (/^[A-Z][a-zA-Z0-9]{1,39}$/.test(cleaned)) return cleaned.slice(0, 40);

  const parts = cleaned.split(/[\s_-]+/).filter(Boolean);
  if (parts.length === 0) return "";

  const latinParts = parts
    .map((p) => p.replace(/[^a-zA-Z0-9]/g, ""))
    .filter((p) => p.length >= 1);

  if (latinParts.length === 0) return "";

  const joined = latinParts
    .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
    .join("");
  if (!joined || joined.length < 2) return "";
  return (joined.charAt(0).toUpperCase() + joined.slice(1)).slice(0, 40);
}

/**
 * Resolve a feature/component stem for manifests and scaffolds.
 */
export function extractFeatureName(
  request: string,
  preferredName?: string
): string {
  if (preferredName) {
    const fromPreferred = toPascal(preferredName);
    if (fromPreferred) return fromPreferred;
  }

  const quoted =
    request.match(/["'“”‘’]([^"'“”‘’]{2,40})["'“”‘’]/)?.[1] ||
    request.match(/「([^」]{2,40})」/)?.[1];
  if (quoted) {
    const q = toPascal(quoted);
    if (q) return q;
  }

  const pascalToken = request.match(
    /\b([A-Z][a-zA-Z0-9]{2,39})(?:\s*(?:컴포넌트|component|페이지|page|화면|모듈|module|feature))?\b/
  )?.[1];
  if (pascalToken && !STOP.test(pascalToken)) {
    return pascalToken.replace(/[^a-zA-Z0-9]/g, "").slice(0, 40);
  }

  const words = request.match(/[A-Za-z][A-Za-z0-9]{2,}/g) || [];
  for (const w of words) {
    if (STOP.test(w)) continue;
    if (
      /^(please|want|need|with|from|into|make|create|build|add)$/i.test(w)
    ) {
      continue;
    }
    const p = toPascal(w);
    if (p) return p;
  }

  return "Feature";
}

/** Normalize planner feature_name to a safe PascalCase stem. */
export function normalizeFeatureName(
  name: string | undefined
): string | undefined {
  if (!name || !name.trim()) return undefined;
  return toPascal(name.trim()) || undefined;
}
