/**
 * Fingerprint + report cache for scoped diagnostics.
 */

import type { DiagReport, FileFingerprint } from "./types";
import { normDiagPath } from "./types";

export function hashChangedSet(paths: string[]): string {
  return [...paths]
    .map(normDiagPath)
    .filter(Boolean)
    .sort()
    .join("|");
}

export function fingerprintsKey(fps: FileFingerprint[]): string {
  return fps
    .map(
      (f) =>
        `${normDiagPath(f.path)}:${f.mtimeMs}:${f.size}:${f.contentHash || ""}`
    )
    .sort()
    .join(";");
}

export class DiagCache {
  private report: DiagReport | null = null;
  private key = "";
  private tscRunCount = 0;

  getTscRunCount(): number {
    return this.tscRunCount;
  }

  bumpTscRun(): void {
    this.tscRunCount++;
  }

  resetTscRunCount(): void {
    this.tscRunCount = 0;
  }

  makeKey(
    projectRoot: string,
    changedHash: string,
    fpKey: string
  ): string {
    return `${normDiagPath(projectRoot)}::${changedHash}::${fpKey}`;
  }

  get(key: string): DiagReport | null {
    if (this.report && this.key === key) {
      return { ...this.report, fromCache: true, issues: [...this.report.issues], scopedIssues: [...this.report.scopedIssues] };
    }
    return null;
  }

  set(key: string, report: DiagReport): void {
    this.key = key;
    this.report = report;
  }

  invalidate(): void {
    this.report = null;
    this.key = "";
  }
}
