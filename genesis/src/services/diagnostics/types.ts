/** Structured TypeScript diagnostics types. */

export type DiagSeverity = "error" | "warning" | "suggestion" | "message";

export type DiagRunStatus =
  | "ok"
  | "failed"
  | "timeout"
  | "skipped"
  | "unavailable";

export interface DiagIssue {
  file: string;
  line: number;
  column: number;
  code: string;
  severity: DiagSeverity;
  message: string;
  /** Raw matched line for debugging */
  raw?: string;
}

export interface DiagReport {
  status: DiagRunStatus;
  issues: DiagIssue[];
  /** Issues after scope filter (errors only for gate) */
  scopedIssues: DiagIssue[];
  scopedErrorCount: number;
  totalErrorCount: number;
  totalIssueCount: number;
  changedPaths: string[];
  /** Wall time of tsc run (0 if cache hit) */
  durationMs: number;
  fromCache: boolean;
  tscRuns: number;
  message?: string;
  timestamp: number;
}

export interface FileFingerprint {
  path: string;
  mtimeMs: number;
  size: number;
  /** FNV-1a of file contents — size alone misses same-length edits */
  contentHash: string;
}

export function normDiagPath(p: string): string {
  return (p || "")
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/^\/+/, "")
    .toLowerCase();
}

/** Fast non-crypto content fingerprint for cache keys. */
export function hashDiagContent(text: string): string {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}
