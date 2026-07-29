/**
 * Parse `tsc --noEmit` / `tsc --pretty false` style output into DiagIssue[].
 * Handles both classic and some pretty-wrapped forms.
 */

import type { DiagIssue, DiagSeverity } from "./types";
import { normDiagPath } from "./types";

/** file(line,col): error TSxxxx: message */
const CLASSIC_RE =
  /^(.+?)\((\d+),(\d+)\):\s*(error|warning|suggestion|message)\s+(TS\d+):\s*(.+)$/i;

/** file:line:col - error TSxxxx: message  (some tools) */
const COLON_RE =
  /^(.+?):(\d+):(\d+)\s*[-–—]?\s*(error|warning|suggestion|message)\s+(TS\d+):\s*(.+)$/i;

/** Pretty mode often still emits classic lines; also catch "error TS1234: msg" without path (orphan — skip) */

function toSeverity(s: string): DiagSeverity {
  const x = s.toLowerCase();
  if (x === "error") return "error";
  if (x === "warning") return "warning";
  if (x === "suggestion") return "suggestion";
  return "message";
}

function cleanFile(file: string): string {
  let f = file.trim().replace(/^["']|["']$/g, "");
  // Strip ANSI if any slipped through
  f = f.replace(/\u001b\[[0-9;]*m/g, "");
  return f.replace(/\\/g, "/");
}

export function parseTscOutput(text: string): DiagIssue[] {
  if (!text || !text.trim()) return [];
  const issues: DiagIssue[] = [];
  const seen = new Set<string>();

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/\u001b\[[0-9;]*m/g, "").trim();
    if (!line) continue;

    let m = line.match(CLASSIC_RE);
    let file: string;
    let lineNo: number;
    let col: number;
    let sev: string;
    let code: string;
    let message: string;

    if (m) {
      [, file, , , sev, code, message] = m;
      lineNo = parseInt(m[2], 10);
      col = parseInt(m[3], 10);
    } else {
      m = line.match(COLON_RE);
      if (!m) continue;
      [, file, , , sev, code, message] = m;
      lineNo = parseInt(m[2], 10);
      col = parseInt(m[3], 10);
    }

    const cleaned = cleanFile(file);
    // Skip dependency noise only — project .d.ts errors stay in scope when changed.
    if (!cleaned || cleaned.includes("node_modules/")) {
      continue;
    }

    const issue: DiagIssue = {
      file: cleaned,
      line: lineNo,
      column: col,
      code: code.toUpperCase(),
      severity: toSeverity(sev),
      message: (message || "").trim(),
      raw: line,
    };

    const key = `${normDiagPath(issue.file)}:${issue.line}:${issue.column}:${issue.code}:${issue.message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    issues.push(issue);
  }

  return issues;
}
