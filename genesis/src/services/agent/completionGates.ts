import { FileSystemService } from "../filesystem/fileSystemService";
import { PathResolver } from "../filesystem/pathResolver";
import { ExecutionPlan } from "./planner";
import { isCreateTask } from "./fileManifest";
import { QualityTier } from "./qualityTier";
import { assertEliteModuleQuality } from "./eliteGates";
import { getPathQualityContract } from "./qualityContract";

/** Broad stub / omission patterns (Cursor-grade completeness). */
const STUB_CONTENT_RE =
  /\/\/\s*\.\.\.|\/\*\s*\.\.\.\s*\*\/|\.\.\.\s*$|rest of (?:the )?code|\bTODO\b(?:\s*:)?|\bFIXME\b|\bXXX\b|\bpass\b\s*(?:#.*)?$|for brevity|simplified version|implement later|\bNotImplementedError\b|\bnot implemented\b|throw new Error\(["']Not implemented|return \(\s*null\s*\);|여기에\s*.{0,40}(?:추가|구현)|코드\s*추가|구현\s*예정|(?:add|initialize|insert|implement|place|put|write)\s+(?:your\s+)?[^.\n]{1,100}\s+here|business\s+logic\s+here|채워\s*넣/im;

/** JSX/HTML comment-only body placeholders (KR + EN). */
const PLACEHOLDER_COMMENT_RE =
  /\{\s*\/\*\s*(?:여기에|TODO|FIXME|코드\s*추가|구현|add\s+.+\s+here|placeholder)[\s\S]*?\*\/\s*\}|<!--\s*(?:여기에|TODO|FIXME|placeholder)[\s\S]*?-->/im;

function codeLineCount(body: string): number {
  return body.split("\n").filter((l) => {
    const t = l.trim();
    return t && !t.startsWith("//") && !t.startsWith("/*") && !t.startsWith("*") && !t.startsWith("#");
  }).length;
}

/** Very short component body that is almost certainly a stub. */
export function looksLikeEmptyStubComponent(body: string, isJsTs: boolean = false): boolean {
  const compact = body.replace(/\s+/g, " ").trim();
  if (isJsTs && compact.length < 40) return true;
  if (
    /export default function \w+\([^)]*\)\s*\{\s*return\s*\(\s*null\s*\)\s*;?\s*\}/i.test(
      compact
    )
  ) {
    return true;
  }
  if (/=>\s*null\s*;?\s*$/i.test(compact) && compact.length < 120) return true;
  if (
    /\bon(?:Click|Change|Submit)\s*=\s*\{\s*\(\s*\)\s*=>\s*\{\s*\}\s*\}/i.test(
      compact
    ) &&
    compact.length < 400
  ) {
    return true;
  }
  if (
    /return\s*\(\s*<(?:div|section|main)[^>]*>\s*<\/(?:div|section|main)>\s*\)/i.test(
      compact
    ) &&
    compact.length < 280
  ) {
    return true;
  }
  if (
    /return\s*\(\s*<(?:div|section|main|fragment|React\.Fragment)[^>]*>\s*\{\s*\/\*[\s\S]*?\*\/\s*\}\s*<\/(?:div|section|main|fragment|React\.Fragment)>\s*\)/i.test(
      compact
    )
  ) {
    return true;
  }
  if (PLACEHOLDER_COMMENT_RE.test(body) && compact.length < 500) {
    return true;
  }
  return false;
}

/** True if content looks like an incomplete stub (for mid-loop STUB_WARNING). */
export function contentLooksLikeStub(body: string, path: string = ""): boolean {
  if (!body || !body.trim()) return true;
  if (body.includes("GENESIS_ELITE_SCAFFOLD: replace-before-done")) return true;
  const isJsTs = /\.(tsx?|jsx?)$/i.test(path);
  if (looksLikeEmptyStubComponent(body, isJsTs)) return true;
  return getPlaceholderExcerpt(body) !== null || looksLikeEmptyStubComponent(body, isJsTs);
}

/** Detect placeholder comments and return the matched string and surrounding excerpt. */
export function getPlaceholderExcerpt(body: string): { match: string; excerpt: string } | null {
  const stubRe = new RegExp(STUB_CONTENT_RE.source, "gim");
  let match;
  while ((match = stubRe.exec(body)) !== null) {
    const suffix = body.slice(match.index + match[0].length, match.index + match[0].length + 10);
    if (/^\s*=/.test(suffix)) continue;
    const beforeMatch = body.slice(0, match.index);
    const doubleQuotes = (beforeMatch.match(/"""/g) || []).length;
    const singleQuotes = (beforeMatch.match(/'''/g) || []).length;
    if (doubleQuotes % 2 !== 0 || singleQuotes % 2 !== 0) continue;
    
    const start = Math.max(0, match.index - 20);
    const end = Math.min(body.length, match.index + match[0].length + 20);
    return { match: match[0], excerpt: body.slice(start, end).trim() };
  }
  
  const commentRe = new RegExp(PLACEHOLDER_COMMENT_RE.source, "gim");
  while ((match = commentRe.exec(body)) !== null) {
    const start = Math.max(0, match.index - 20);
    const end = Math.min(body.length, match.index + match[0].length + 20);
    return { match: match[0], excerpt: body.slice(start, end).trim() };
  }
  return null;
}

/**
 * Quality bar for non-UI modules (types, store, engine, barrel index, css).
 * tier: "elite" enforces stricter LOC minimums.
 */
export function assessModuleQuality(
  path: string,
  body: string,
  intent?: string,
  _request?: string,
  tier: QualityTier = "elite"
): { pass: boolean; reason?: string } {
  if (intent !== "implement") return { pass: true };
  if (tier === "spike") {
    return { pass: true };
  }

  const rel = path.replace(/\\/g, "/");
  const trimmed = body.trim();
  const lines = codeLineCount(body);

  if (
    !trimmed ||
    trimmed === "// empty" ||
    trimmed === "/* styles */" ||
    trimmed === "# module" ||
    /^export\s*\{\s*\}\s*;?$/i.test(trimmed) ||
    /skeleton\s*—/i.test(trimmed)
  ) {
    return { pass: false, reason: `Module "${rel}" is still a scaffold stub.` };
  }

  if (/\.css$/i.test(rel)) {
    if (trimmed.length < 40 || lines < 3) {
      return {
        pass: false,
        reason: `CSS "${rel}" is too thin — add real layout/visual rules.`,
      };
    }
    return { pass: true };
  }

  if (/\/types\.ts$/i.test(rel)) {
    const hasType =
      /\b(?:export\s+)?(?:interface|type|enum)\s+\w+/m.test(body) ||
      /\bexport\s+(?:type|interface)\b/.test(body);
    const minLoc = getPathQualityContract(rel, tier).minimumCodeLines;
    if (!hasType || lines < minLoc) {
      return {
        pass: false,
        reason:
          `types.ts must export real interface/type definitions (≥${minLoc} code lines for ${tier} tier).`,
      };
    }
    return { pass: true };
  }

  if (/\/store\.ts$/i.test(rel)) {
    const hasStore =
      /create\s*\(|zustand|useSyncExternalStore|createContext|useReducer|setState|getState/i.test(
        body
      ) || /\bexport\s+(?:const|function)\s+use\w+/i.test(body);
    const minLoc = getPathQualityContract(rel, tier).minimumCodeLines;
    if (!hasStore || lines < minLoc) {
      return {
        pass: false,
        reason:
          `store.ts must implement real state (zustand/context/hook) ≥${minLoc} LOC — not an empty export.`,
      };
    }
    return { pass: true };
  }

  if (/\/index\.ts$/i.test(rel) && /\/features\//i.test(rel)) {
    const hasReexport =
      /export\s+\*\s+from|export\s+\{[^}]+\}\s+from|export\s+(?:type\s+)?\{/m.test(
        body
      );
    if (!hasReexport || lines < 2) {
      return {
        pass: false,
        reason: "Feature barrel index.ts must re-export public modules.",
      };
    }
    return { pass: true };
  }

  if (/\/engine\//i.test(rel) && /\.ts$/i.test(rel)) {
    // Elite tier demands 30 LOC for engine modules; product/spike: 15
    const engineMinLoc = getPathQualityContract(rel, tier).minimumCodeLines;
    const hasLogic =
      /\b(?:export\s+)?(?:class|function|const)\s+\w+/m.test(body) &&
      (lines >= engineMinLoc ||
        /requestAnimationFrame|WebGL|THREE|canvas|tick|update|render/i.test(
          body
        ));
    if (!hasLogic) {
      return {
        pass: false,
        reason: `Engine module "${rel}" needs real simulation/render logic (≥${engineMinLoc} LOC or rAF/WebGL/Three APIs).`,
      };
    }
    return { pass: true };
  }

  if (/\.py$/i.test(rel)) {
    const pyMinLoc = getPathQualityContract(rel, tier).minimumCodeLines;
    if (lines < pyMinLoc) {
      return {
        pass: false,
        reason: `Python module "${rel}" is too thin (${lines} LOC, need ≥${pyMinLoc}). Provide complete implementation.`,
      };
    }
    if (rel.endsWith("__init__.py")) {
      if (!/import|__all__/m.test(body)) {
        return {
          pass: false,
          reason: `Python __init__.py must re-export modules or declare __all__.`,
        };
      }
    } else {
      if (!/\b(?:def|class)\s+\w+/m.test(body)) {
        return {
          pass: false,
          reason: `Python module "${rel}" must implement real functions or classes (def/class).`,
        };
      }
    }
    return { pass: true };
  }

  const genericMinLoc = getPathQualityContract(rel, tier).minimumCodeLines;
  if (/\.ts$/i.test(rel) && !/\.tsx$/i.test(rel) && lines < genericMinLoc) {
    return {
      pass: false,
      reason: `TypeScript module "${rel}" is too thin (${lines} LOC, need ≥${genericMinLoc} for ${tier} tier).`,
    };
  }

  return { pass: true };
}

export async function assertManifestComplete(
  plan: ExecutionPlan,
  projectRoot: string,
  intent?: string,
  request?: string,
  tier: QualityTier = "elite"
): Promise<{ pass: boolean; missing: string[]; stubs: string[] }> {
  const missing: string[] = [];
  const stubs: string[] = [];

  const createPaths = [
    ...new Set(
      plan.tasks
        .filter((t) => t.filePath && isCreateTask(t))
        .map((t) => t.filePath!.replace(/\\/g, "/"))
    ),
  ];

  for (const rel of createPaths) {
    try {
      const abs = PathResolver.resolvePath(rel, projectRoot);
      const body = await FileSystemService.readFile(abs);
      const trimmed = body.trim();
      if (
        !trimmed ||
        trimmed === "// empty" ||
        trimmed === "/* styles */" ||
        trimmed === "# module" ||
        /^export\s*\{\s*\}\s*;?$/i.test(trimmed) ||
        /return\s*\(\s*null\s*\)/i.test(trimmed) ||
        /skeleton\s*—/i.test(trimmed)
      ) {
        stubs.push(rel);
        continue;
      }
      if (contentLooksLikeStub(body, rel)) {
        stubs.push(rel);
        continue;
      }
      if (tier === "elite") {
        const qr = assertEliteModuleQuality(rel, body, tier);
        if (!qr.pass) stubs.push(rel);
      } else {
        if (/\.(tsx|jsx)$/i.test(rel)) {
          const ui = assessImplementQuality(rel, body, intent, request, tier);
          if (!ui.pass) stubs.push(rel);
        } else {
          const mod = assessModuleQuality(rel, body, intent, request, tier);
          if (!mod.pass) stubs.push(rel);
        }
      }
    } catch {
      missing.push(rel);
    }
  }

  return { pass: missing.length === 0 && stubs.length === 0, missing, stubs };
}

export function assessImplementQuality(
  path: string,
  body: string,
  intent?: string,
  _request?: string,
  tier: QualityTier = "elite"
): { pass: boolean; reason?: string } {
  if (intent !== "implement") return { pass: true };
  if (!/\.(tsx|jsx)$/i.test(path)) return { pass: true };
  if (!/export\s+(?:default\s+)?(?:function|const)/.test(body)) return { pass: true };

  // Spike: always pass once past stub checks
  if (tier === "spike") return { pass: true };



  const codeLines = codeLineCount(body);

  // Product/legacy threshold
  if (tier !== "elite" && codeLines >= 80) return { pass: true };

  let score = 0;
  if (
    /on(?:Click|Change|Submit|KeyDown|Focus|Blur)\s*=\s*\{/i.test(body) &&
    !/\bon(?:Click|Change|Submit)\s*=\s*\{\s*\(\s*\)\s*=>\s*\{\s*\}\s*\}/i.test(
      body
    )
  ) {
    score++;
  }
  if (/useState|useReducer|useEffect/.test(body)) score++;
  if (/useEffect|useLayoutEffect/.test(body)) score++; // extra point for lifecycle
  if (
    /(?:interface|type)\s+\w+Props\b/.test(body) ||
    /\(\s*\{\s*[^}]+\}\s*:\s*\w+Props/.test(body) ||
    /:\s*React\.(?:FC|FunctionComponent)/.test(body)
  ) {
    score++;
  }
  if (
    /className\s*=\s*(?:\{|["'])/.test(body) ||
    /import\s+['"].+\.css['"]/.test(body)
  ) {
    score++;
  }
  if (/\b(?:loading|error|empty|isEmpty|isLoading|isError)\b/i.test(body)) {
    score++;
  }
  if (/aria-\w+|role\s*=\s*['"]|tabIndex|htmlFor/i.test(body)) {
    score++; // a11y point
  }
  if (/canvas|WebGL|THREE|requestAnimationFrame|useFrame/i.test(body)) {
    score += 2;
  }

  // Elite: require score >= 4
  const requiredScore = tier === "elite" ? 4 : 2;
  const minLoc = tier === "elite" ? 120 : 80;

  // Pass when score >= requiredScore OR (LOC >= 120 AND score >= requiredScore - 1 for elite)
  const passLax = tier === "elite"
    ? (score >= 4 || (codeLines >= 120 && score >= 3))
    : (score >= 2);

  if (!passLax) {
    if (
      /return\s*\(\s*<(?:div|span|p)[^>]*>\s*(?:Hello|Test|Click me)[^<]*<\/(?:div|span|p)>\s*\)/i.test(
        body
      )
    ) {
      return {
        pass: false,
        reason:
          "Thin UI component with hardcoded demo text and missing interaction/state logic.",
      };
    }
    return {
      pass: false,
      reason: `Thin UI component (LOC: ${codeLines}/${minLoc}, Score: ${score}/${requiredScore} for ${tier} tier). Add styles, props, typed interactions, and state guards.`,
    };
  }

  return { pass: true };
}

/** Detect obviously truncated / unbalanced file content before commit. */
export function isTruncatedWriteContent(
  content: string,
  toolName: string
): string | null {
  if (!content || !content.trim()) {
    return "empty content";
  }
  if (toolName !== "write_file" && toolName !== "create_file") return null;

  const openCurly = (content.match(/\{/g) || []).length;
  const closeCurly = (content.match(/\}/g) || []).length;
  if (openCurly > closeCurly + 1) {
    return `unbalanced braces ({${openCurly} }${closeCurly}) — likely truncated`;
  }
  const openParen = (content.match(/\(/g) || []).length;
  const closeParen = (content.match(/\)/g) || []).length;
  if (openParen > closeParen + 2) {
    return `unbalanced parentheses — likely truncated`;
  }
  // Cut mid-string / mid-tag heuristics
  if (/["'`]\s*$/.test(content.trim()) && content.length > 80) {
    return "ends inside an open string — likely truncated";
  }
  if (/<(?!\/)[A-Za-z][^>]*$/.test(content.trim())) {
    return "ends inside an open JSX/HTML tag — likely truncated";
  }
  return null;
}
