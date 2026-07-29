/**
 * Scope TypeScript issues to changed files (+ 1-hop imports from changed sources).
 * NEVER include all `error TS` lines project-wide.
 */

import type { DiagIssue } from "./types";
import { normDiagPath } from "./types";

const IMPORT_RE =
  /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]|require\s*\(\s*['"]([^'"]+)['"]\s*\)/g;

function buildChangedSet(changedPaths: string[]): Set<string> {
  const set = new Set<string>();
  for (const p of changedPaths) {
    const n = normDiagPath(p);
    if (n) set.add(n);
  }
  return set;
}

/**
 * Extract relative import/require specifiers that look like project paths.
 */
function extractLocalImportSpecs(source: string): string[] {
  if (!source) return [];
  const out: string[] = [];
  IMPORT_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = IMPORT_RE.exec(source)) !== null) {
    const spec = (m[1] || m[2] || "").trim();
    if (!spec) continue;
    if (spec.startsWith(".") || spec.startsWith("/") || spec.startsWith("@/")) {
      out.push(spec);
    }
  }
  return out;
}

/**
 * Resolve a relative import specifier against an importer file to a normalized path key
 * (without guaranteeing filesystem existence — used for set membership against tsc paths).
 */
function resolveImportAgainst(
  importerRel: string,
  spec: string
): string[] {
  const candidates: string[] = [];
  if (spec.startsWith("@/")) {
    const rest = spec.slice(2);
    candidates.push(rest, `src/${rest}`);
  } else if (spec.startsWith("/")) {
    candidates.push(spec.replace(/^\//, ""));
  } else if (spec.startsWith(".")) {
    const importerDir = importerRel.replace(/\\/g, "/").split("/").slice(0, -1);
    const parts = spec.split("/");
    const stack = [...importerDir];
    for (const part of parts) {
      if (part === "." || part === "") continue;
      if (part === "..") stack.pop();
      else stack.push(part);
    }
    candidates.push(stack.join("/"));
  } else {
    return [];
  }

  const withExt: string[] = [];
  for (const c of candidates) {
    const base = c.replace(/\.(tsx?|jsx?|json)$/i, "");
    withExt.push(
      base,
      `${base}.ts`,
      `${base}.tsx`,
      `${base}.js`,
      `${base}.jsx`,
      `${base}/index.ts`,
      `${base}/index.tsx`
    );
  }
  return withExt.map(normDiagPath);
}

export interface ScopeFilterOptions {
  /** Map of normPath → file source (for 1-hop import expansion) */
  changedSources?: Map<string, string>;
}

/**
 * Expand changed set with files imported BY changed sources (1-hop).
 * Issues in those imported files are in-scope when a changed file depends on them.
 */
function expandScopeWithImports(
  changedSet: Set<string>,
  changedSources: Map<string, string>
): Set<string> {
  const expanded = new Set(changedSet);
  for (const [importerNorm, source] of changedSources) {
    // Find original casing path key — importerNorm is already norm
    const importerRel =
      [...changedSet].find((p) => p === importerNorm) || importerNorm;
    for (const spec of extractLocalImportSpecs(source)) {
      for (const resolved of resolveImportAgainst(importerRel, spec)) {
        expanded.add(resolved);
      }
    }
  }
  return expanded;
}

function issueInScope(issue: DiagIssue, scope: Set<string>): boolean {
  const f = normDiagPath(issue.file);
  if (scope.has(f)) return true;
  for (const s of scope) {
    if (!s) continue;
    if (f === s) return true;
    // Same logical path, different/missing extension (src/a vs src/a.ts)
    const sBase = s.replace(/\.(tsx?|jsx?|json)$/i, "");
    const fBase = f.replace(/\.(tsx?|jsx?|json)$/i, "");
    if (sBase && fBase && sBase === fBase) return true;
    // Folder import / extensionless directory key — children only, not siblings
    if (!/\.(tsx?|jsx?|json)$/i.test(s) && f.startsWith(s + "/")) return true;
    // tsc absolute path: require full multi-segment relative path as suffix
    // (never bare basename — avoids util.ts matching other/util.ts)
    if (s.includes("/") && f.endsWith("/" + s)) return true;
  }
  return false;
}

export function filterIssuesToScope(
  issues: DiagIssue[],
  changedPaths: string[],
  opts?: ScopeFilterOptions
): DiagIssue[] {
  if (!changedPaths.length) return [];
  let scope = buildChangedSet(changedPaths);
  if (opts?.changedSources && opts.changedSources.size > 0) {
    scope = expandScopeWithImports(scope, opts.changedSources);
  }
  return issues.filter((iss) => issueInScope(iss, scope));
}

export function countErrors(issues: DiagIssue[]): number {
  return issues.filter((i) => i.severity === "error").length;
}
