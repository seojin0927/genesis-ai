/**
 * eliteGates.ts
 * Elite Quality Engine — Measurable Static Quality Gates
 */

import { FileSystemService } from "../filesystem/fileSystemService";
import { PathResolver } from "../filesystem/pathResolver";
import { ExecutionPlan, ProjectStack } from "./planner";
import { QualityTier } from "./qualityTier";
import { isCreateTask } from "./fileManifest";
import { contentLooksLikeStub } from "./completionGates";
import { findWirePath } from "./implementPhase";

function codeLineCount(body: string): number {
  return body.split("\n").filter((l) => {
    const t = l.trim();
    return t && !t.startsWith("//") && !t.startsWith("/*") && !t.startsWith("*");
  }).length;
}

function countMatches(body: string, re: RegExp): number {
  return (body.match(re) || []).length;
}

function scoreEliteUI(body: string): number {
  let score = 0;
  if (
    /on(?:Click|Change|Submit|KeyDown|Focus|Blur|Scroll|Mouse\w+)\s*=\s*\{/i.test(body) &&
    !/on(?:Click|Change|Submit)\s*=\s*\{\s*\(\s*\)\s*=>\s*\{\s*\}\s*\}/i.test(body)
  ) score++;
  if (/useState|useReducer|useContext|zustand|jotai|recoil/i.test(body)) score++;
  if (/useEffect|useLayoutEffect|useInsertionEffect/i.test(body)) score++;
  if (
    /(?:interface|type)\s+\w+Props\b/.test(body) ||
    /\(\s*\{\s*[^}]+\}\s*:\s*\w+Props/.test(body) ||
    /:\s*React\.(?:FC|FunctionComponent)/.test(body)
  ) score++;
  if (
    /className\s*=\s*(?:\{|['"])/.test(body) ||
    /import\s+['"].+\.css['"]/.test(body) ||
    /styled\.|css`|clsx\(|cn\(/i.test(body)
  ) score++;
  if (/\b(?:isLoading|loading|error|isEmpty|isError|isFetching)\b/i.test(body)) score++;
  if (/aria-\w+|role\s*=\s*['"]|tabIndex|htmlFor|<(?:button|input|label|nav|main|aside)\b/i.test(body)) score++;
  if (/canvas|WebGL|THREE|requestAnimationFrame|useFrame|OffscreenCanvas/i.test(body)) score += 2;
  return score;
}

export interface GateResult {
  pass: boolean;
  reason?: string;
  score?: number;
  loc?: number;
}

export function assertEliteModuleQuality(
  path: string,
  body: string,
  tier: QualityTier = "elite"
): GateResult {
  const rel = path.replace(/\\/g, "/");
  const loc = codeLineCount(body);
  const trimmed = body.trim();

  // Universal scaffold / truly-empty
  if (
    !trimmed ||
    body.includes("GENESIS_ELITE_SCAFFOLD: replace-before-done") ||
    trimmed === "// empty" ||
    trimmed === "/* styles */" ||
    /^export\s*\{\s*\};?$/i.test(trimmed)
  ) {
    return { pass: false, reason: `"${rel}" is still a scaffold stub.`, loc, score: 0 };
  }

  if (/\.css$/i.test(rel)) {
    const minLen = tier === "spike" ? 20 : tier === "elite" ? 80 : 40;
    const minLines = tier === "spike" ? 2 : tier === "elite" ? 6 : 3;
    if (trimmed.length < minLen || loc < minLines) {
      return { pass: false, reason: `CSS "${rel}" is too thin for ${tier} tier (${loc} LOC).`, loc };
    }
    return { pass: true, loc };
  }

  if (/\.(tsx|jsx)$/i.test(rel)) {
    const score = scoreEliteUI(body);
    if (tier === "spike") {
      if (score < 1 && loc < 20) {
        return { pass: false, reason: `Spike UI "${rel}" has no interaction or state (score ${score}).`, score, loc };
      }
      return { pass: true, score, loc };
    }
    const elitePass = score >= 4 || (loc >= 120 && score >= 3);
    if (!elitePass) {
      return {
        pass: false,
        reason: `Elite UI "${rel}" quality too low (score ${score}/4 required, LOC ${loc}). Add: typed props, real handlers, loading/error states, a11y, CSS import.`,
        score, loc,
      };
    }
    const anyCount = countMatches(body, /\bany\b/g);
    const totalTokens = body.split(/\s+/).length;
    if (anyCount / totalTokens > 0.05 && anyCount > 5) {
      return { pass: false, reason: `"${rel}" has excessive any usage (${anyCount} occurrences).`, score, loc };
    }
    const eslintDisables = countMatches(body, /eslint-disable(?:-next-line|-line)?/g);
    if (eslintDisables > 4) {
      return { pass: false, reason: `"${rel}" has ${eslintDisables} eslint-disable comments — fix the issues instead.`, score, loc };
    }
    if (
      /return\s*\(\s*<(?:div|span|p)[^>]*>\s*(?:Hello|Click me|Test|Placeholder|Sample)[^<]*<\/(?:div|span|p)>\s*\)/i.test(body) &&
      loc < 60
    ) {
      return { pass: false, reason: `"${rel}" contains hardcoded demo strings.`, score, loc };
    }
    return { pass: true, score, loc };
  }

  if (/\/types\.ts$/i.test(rel) || /^types\.ts$/i.test(rel.split("/").pop() || "")) {
    const hasExports =
      /\b(?:export\s+)?(?:interface|type|enum)\s+\w+/m.test(body) ||
      /\bexport\s+(?:type|interface)\b/.test(body);
    const minLoc = tier === "elite" ? 10 : 5;
    if (!hasExports || loc < minLoc) {
      return { pass: false, reason: `types.ts must export real definitions (>=${minLoc} lines for ${tier}).`, loc };
    }
    return { pass: true, loc };
  }

  if (/\/store\.ts$/i.test(rel) || /^store\.ts$/i.test(rel.split("/").pop() || "")) {
    const hasStore =
      /create\s*\(|zustand|useSyncExternalStore|createContext|useReducer|setState|getState/i.test(body) ||
      /\bexport\s+(?:const|function)\s+use\w+/i.test(body);
    const hasSelectorOrImmutable =
      /\bexport\s+(?:const|function)\s+(?:use|select)\w+/i.test(body) ||
      /\.\.\.\s*state\b|\bimmer\b|produce\(|structuredClone/i.test(body);
    const minLoc = tier === "elite" ? 15 : 8;
    if (!hasStore || loc < minLoc) {
      return { pass: false, reason: `store.ts must implement real state >=${minLoc} LOC for ${tier}. Got ${loc}.`, loc };
    }
    if (tier === "elite" && !hasSelectorOrImmutable) {
      return { pass: false, reason: `Elite store.ts must export selector hooks or use immutable update patterns.`, loc };
    }
    return { pass: true, loc };
  }

  if (/\/engine\//i.test(rel) && /\.ts$/i.test(rel)) {
    const minLoc = tier === "elite" ? 30 : 15;
    const hasLogic =
      /\b(?:export\s+)?(?:class|function|const)\s+\w+/m.test(body) &&
      (loc >= minLoc || /requestAnimationFrame|WebGL|THREE|canvas|tick|update|render/i.test(body));
    if (!hasLogic) {
      return { pass: false, reason: `Engine module "${rel}" needs real logic (>=${minLoc} LOC or rAF/WebGL/Three APIs).`, loc };
    }
    if (tier === "elite") {
      const hasDispose = /dispose\s*\(\s*\)|destroy\s*\(\s*\)|cancelAnimationFrame|clearInterval|cleanup/i.test(body);
      if (!hasDispose) {
        return { pass: false, reason: `Elite engine "${rel}" must include a dispose/destroy/cancel path.`, loc };
      }
    }
    return { pass: true, loc };
  }

  if (/\/index\.ts$/i.test(rel) && /\/features\//i.test(rel)) {
    const hasReexport = /export\s+\*\s+from|export\s+\{[^}]+\}\s+from|export\s+(?:type\s+)?\{/m.test(body);
    if (!hasReexport || loc < 2) {
      return { pass: false, reason: `Feature barrel index.ts must re-export public modules.`, loc };
    }
    return { pass: true, loc };
  }

  if (/\.ts$/i.test(rel) && !/\.tsx$/i.test(rel)) {
    const minLoc = tier === "elite" ? 8 : 5;
    if (loc < minLoc) {
      return { pass: false, reason: `TypeScript module "${rel}" is too thin (${loc} LOC, need >=${minLoc} for ${tier}).`, loc };
    }
  }

  return { pass: true, loc };
}

export interface PerfSmell {
  path: string;
  severity: "error" | "warn";
  pattern: string;
  detail: string;
}

export function assertElitePerf(path: string, body: string): PerfSmell[] {
  const rel = path.replace(/\\/g, "/");
  const smells: PerfSmell[] = [];
  const isUI = /\.(tsx|jsx)$/i.test(rel);
  const isTS = /\.ts$/i.test(rel) && !/\.tsx$/i.test(rel);
  const isEngine = /\/engine\//i.test(rel);
  const isHook = /\/hooks?\//i.test(rel) || /use[A-Z]\w+\.(ts|tsx)$/i.test(rel);
  if (!isUI && !isTS && !isEngine && !isHook) return smells;

  if (isUI) {
    const hasInlineArrayProps = /=\s*\{\s*\[/.test(body) && !/useMemo\s*\(/.test(body);
    const hasInlineObjectProps = /=\s*\{\s*\{/.test(body) && !/useMemo\s*\(/.test(body);
    const hasRerender = /useState|useReducer|useEffect/.test(body);
    if ((hasInlineArrayProps || hasInlineObjectProps) && hasRerender) {
      smells.push({ path: rel, severity: "warn", pattern: "inline-object-props",
        detail: `"${rel}": passes inline object/array literals as JSX props without useMemo. Wrap in useMemo() or extract to module scope.` });
    }
    const jsonParseInRender =
      /JSON\.parse\s*\(/.test(body) &&
      !/useMemo\s*\(\s*\(\s*\)\s*=>\s*\{[^}]*JSON\.parse/i.test(body) &&
      !/useEffect\s*\(\s*\(\s*\)\s*=>\s*\{[^}]*JSON\.parse/i.test(body);
    if (jsonParseInRender) {
      smells.push({ path: rel, severity: "error", pattern: "json-parse-in-render",
        detail: `"${rel}": JSON.parse() appears to be called during render. Move to useMemo(), useEffect(), or module initialization.` });
    }
    const nestedLoopRe = /\.(?:forEach|map|filter)\s*\([^)]*\)\s*\.(?:forEach|map|filter)\s*\(/g;
    const nestedLoops = body.match(nestedLoopRe) || [];
    if (nestedLoops.length >= 2) {
      smells.push({ path: rel, severity: "warn", pattern: "nested-iteration",
        detail: `"${rel}": ${nestedLoops.length} nested array iteration chains detected. Use Map/Set lookups or single-pass reduction.` });
    }
  }

  if (isEngine || isTS) {
    const rafBlockRe = /(?:requestAnimationFrame|rAF)\s*\([^)]*(?:=>|\bfunction\b)[^{]*\{([\s\S]{0,800})\}/;
    const rafMatch = body.match(rafBlockRe);
    if (rafMatch) {
      const rafBody = rafMatch[1] || "";
      if (/\bnew\s+(?:THREE\.|Vector[23]|Matrix[34]|Quaternion|Color\b|Euler|Box[23])/i.test(rafBody)) {
        smells.push({ path: rel, severity: "error", pattern: "allocation-in-raf",
          detail: `"${rel}": allocates new THREE objects inside requestAnimationFrame. Pre-allocate and reuse via ObjectPool.` });
      }
      if (/\bnew\s+(?:Object|Array)\s*\(/.test(rafBody)) {
        smells.push({ path: rel, severity: "error", pattern: "allocation-in-raf",
          detail: `"${rel}": allocates new Object/Array inside requestAnimationFrame. Use object pooling.` });
      }
    }
  }

  if (isUI || isHook) {
    const largeSyncLoop =
      /for\s*\([^;]*;\s*\w+\s*<\s*(?:[5-9]\d{2,}|\d{4,})\s*;/.test(body) &&
      !/scheduler|requestIdleCallback|setTimeout|queueMicrotask|chunked|yield/i.test(body);
    if (largeSyncLoop) {
      smells.push({ path: rel, severity: "warn", pattern: "large-sync-loop",
        detail: `"${rel}": contains a large synchronous for-loop (> 500 iterations) on the main thread. Consider chunking with requestIdleCallback.` });
    }
  }

  if (isUI || isTS) {
    const layoutThrash =
      /\.style\.\w+\s*=/.test(body) &&
      /\.(offsetHeight|offsetWidth|clientHeight|clientWidth|getBoundingClientRect)\s*\(/.test(body);
    if (layoutThrash) {
      smells.push({ path: rel, severity: "warn", pattern: "layout-thrash",
        detail: `"${rel}": sets element style then reads layout property — layout thrash pattern. Batch all reads before writes.` });
    }
  }

  return smells;
}


export interface DoneContractResult {
  pass: boolean;
  failures: string[];
}

export async function assertEliteDoneContract(
  plan: ExecutionPlan,
  projectRoot: string,
  tier: QualityTier,
  opts?: { elitePass?: "A" | "B" | "C"; doneMessage?: string; stack?: ProjectStack }
): Promise<DoneContractResult> {
  const failures: string[] = [];
  if (tier !== "elite") return { pass: true, failures };

  if (opts?.elitePass !== "C") {
    failures.push(`[STATE] Not in Pass C — complete Pass A and B first.`);
    return { pass: false, failures };
  }

  const stack = opts?.stack || "react";
  
  if (!opts?.doneMessage) {
    failures.push(`[CONTRACT] done message is required for Elite tier self-verification.`);
  } else {
    const msg = opts.doneMessage.toLowerCase();
    if (stack === "react") {
      const hasPerfToken = /raf|pool|usememo|fixeddt|dispose|chunk|worker|memo|usecallback/i.test(msg);
      if (!hasPerfToken) {
        failures.push(`[CONTRACT] done message lacks React architectural/performance justification (e.g. useMemo, rAF, pool, dispose, useCallback).`);
      }
    } else {
      // General non-react perf tokens
      const hasPerfToken = /pool|dispose|chunk|worker|async|cache|optimize|batch/i.test(msg);
      if (!hasPerfToken) {
        failures.push(`[CONTRACT] done message lacks architectural/performance justification (e.g. cache, pool, dispose, batch).`);
      }
    }
  }

  const createPaths = [
    ...new Set(
      plan.tasks
        .filter((t) => t.filePath && isCreateTask(t))
        .map((t) => t.filePath!.replace(/\\/g, "/"))
    ),
  ];

  let hasPerfEvidenceInFiles = false;

  for (const rel of createPaths) {
    let body: string;
    try {
      const abs = PathResolver.resolvePath(rel, projectRoot);
      body = await FileSystemService.readFile(abs);
    } catch {
      failures.push(`[MISSING] ${rel} — file was not created.`);
      continue;
    }
    if (contentLooksLikeStub(body, rel)) {
      failures.push(`[STUB] ${rel} — file contains stub/placeholder content.`);
      continue;
    }
    const qr = assertEliteModuleQuality(rel, body, tier);
    if (!qr.pass) {
      failures.push(`[QUALITY] ${rel} — ${qr.reason}`);
      continue;
    }
    const perfSmells = assertElitePerf(rel, body);
    for (const s of perfSmells) {
      failures.push(`[PERF] ${rel} — ${s.detail}`);
    }
    if (stack === "react") {
      if (/useMemo\s*\(|useCallback\s*\(|\.dispose\s*\(|ObjectPool|requestAnimationFrame\s*\(|\brAF\b|React\.memo\s*\(/i.test(body)) {
        hasPerfEvidenceInFiles = true;
      }
    } else {
      if (/\b(?:cache|pool|dispose|async|await|batch)\b/i.test(body)) {
        hasPerfEvidenceInFiles = true;
      }
    }
  }

  if (createPaths.length > 0 && !hasPerfEvidenceInFiles) {
    if (stack === "react") {
      failures.push(`[CONTRACT] Pass C rejected: No actual performance evidence (useMemo, useCallback, dispose, ObjectPool, rAF) found in created React files.`);
    } else {
      failures.push(`[CONTRACT] Pass C rejected: No actual performance evidence (cache, pool, dispose, batch) found in created files.`);
    }
  }

  try {
    const wirePath = findWirePath(plan);
    if (wirePath) {
      const wireAbs = PathResolver.resolvePath(wirePath, projectRoot);
      const wireBody = await FileSystemService.readFile(wireAbs);
      
      for (const rel of createPaths) {
        if (!/\.(tsx|jsx|ts|js)$/i.test(rel)) continue;
        
        // Only require wiring for public UI or feature index
        const isPublicUI = /View\.tsx$/i.test(rel) || /\/components\/[^/]+\.tsx$/i.test(rel);
        const featureMatch = rel.match(/\/features\/([^/]+)\/index\.ts$/i);
        
        if (!isPublicUI && !featureMatch) continue;
        
        if (featureMatch) {
          const featureName = featureMatch[1];
          const featureRe = new RegExp(`\\b${featureName}\\b`, "i");
          if (!featureRe.test(wireBody)) {
            failures.push(`[REACHABILITY] Feature index for "${featureName}" (${rel}) is not wired/imported into entry "${wirePath}".`);
          }
        } else {
          const baseName = rel.split("/").pop()?.replace(/\.[^.]+$/, "") || "";
          if (baseName) {
            const importRe = new RegExp(`\\b${baseName}\\b`, "i");
            if (!importRe.test(wireBody)) {
              failures.push(`[REACHABILITY] Module "${baseName}" (${rel}) is not wired/imported into entry "${wirePath}".`);
            }
          }
        }
      }
    }
  } catch {
    // skip reachability check if wire path is not found/readable
  }

  return { pass: failures.length === 0, failures };
}
