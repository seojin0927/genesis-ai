/**
 * Public diagnostics API — scoped tsc with cache, coalesce, fingerprinting.
 */

import { FileSystemService } from "../filesystem/fileSystemService";
import { PathResolver } from "../filesystem/pathResolver";
import { DiagCache, fingerprintsKey, hashChangedSet } from "./diagCache";
import { countErrors, filterIssuesToScope } from "./scopeFilter";
import { parseTscOutput } from "./tscOutputParser";
import { runTscNoEmit } from "./tscRunner";
import type { DiagIssue, DiagReport, DiagRunStatus, FileFingerprint } from "./types";
import { hashDiagContent, normDiagPath } from "./types";

const ELITE_TIMEOUT_MS = 25_000;
const PRODUCT_TIMEOUT_MS = 40_000;
const MIDLOOP_DEBOUNCE_MS = 220;

export type DiagTier = "elite" | "product" | "spike";

export interface RunScopedOptions {
  projectRoot: string;
  changedPaths: string[];
  /** When empty changedPaths and forceFull, return top N issues unscoped */
  forceFull?: boolean;
  maxIssues?: number;
  tier?: DiagTier;
  bypassCache?: boolean;
}

function timeoutForTier(tier: DiagTier | undefined): number {
  return tier === "elite" ? ELITE_TIMEOUT_MS : PRODUCT_TIMEOUT_MS;
}

async function readPackageHasTypescript(projectRoot: string): Promise<boolean> {
  try {
    const raw = await FileSystemService.readFile(
      PathResolver.resolvePath("package.json", projectRoot)
    );
    const pkg = JSON.parse(raw);
    return !!(
      pkg?.devDependencies?.typescript || pkg?.dependencies?.typescript
    );
  } catch {
    return false;
  }
}

async function hasTsconfig(projectRoot: string): Promise<boolean> {
  try {
    await FileSystemService.readFile(
      PathResolver.resolvePath("tsconfig.json", projectRoot)
    );
    return true;
  } catch {
    return false;
  }
}

async function projectLooksLikeTypescript(
  projectRoot: string
): Promise<boolean> {
  if (await readPackageHasTypescript(projectRoot)) return true;
  return hasTsconfig(projectRoot);
}

async function fingerprintFiles(
  projectRoot: string,
  relPaths: string[]
): Promise<FileFingerprint[]> {
  const fps: FileFingerprint[] = [];
  for (const rel of relPaths) {
    try {
      const abs = PathResolver.resolvePath(rel, projectRoot);
      const content = await FileSystemService.readFile(abs);
      fps.push({
        path: rel,
        mtimeMs: 0,
        size: content.length,
        contentHash: hashDiagContent(content),
      });
    } catch {
      fps.push({ path: rel, mtimeMs: 0, size: -1, contentHash: "missing" });
    }
  }
  return fps;
}

async function loadChangedSources(
  projectRoot: string,
  changedPaths: string[]
): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  for (const rel of changedPaths) {
    try {
      const abs = PathResolver.resolvePath(rel, projectRoot);
      const body = await FileSystemService.readFile(abs);
      map.set(normDiagPath(rel), body);
    } catch {
      /* missing */
    }
  }
  return map;
}

function formatIssuesList(issues: DiagIssue[], max: number): string[] {
  return issues
    .slice(0, max)
    .map(
      (iss) =>
        `${iss.file}:${iss.line}:${iss.column} ${iss.severity} ${iss.code}: ${iss.message}`
    );
}

export function formatReportForAgent(
  report: DiagReport,
  opts?: {
    maxIssues?: number;
    forDoneGate?: boolean;
    showUnscopedTop?: boolean;
  }
): string {
  const max = opts?.maxIssues ?? 8;
  const statusLabel =
    report.status === "timeout"
      ? "timeout"
      : report.status === "skipped"
      ? "skipped"
      : report.status === "unavailable"
      ? "unavailable"
      : report.scopedErrorCount > 0
      ? "failed"
      : "ok";

  const lines: string[] = [
    `[SCOPED_DIAGNOSTICS] status=${statusLabel} changed=${report.changedPaths.length} scoped_errors=${report.scopedErrorCount} total_errors=${report.totalErrorCount} cache=${report.fromCache ? "hit" : "miss"} tsc_runs=${report.tscRuns}`,
  ];
  if (report.message) lines.push(report.message);

  const errScoped = report.scopedIssues.filter((i) => i.severity === "error");
  if (errScoped.length) {
    lines.push(...formatIssuesList(errScoped, max));
  } else if (opts?.showUnscopedTop && report.issues.length) {
    lines.push(
      ...formatIssuesList(
        report.issues.filter((i) => i.severity === "error"),
        max
      )
    );
  }

  if (statusLabel === "failed" && report.scopedErrorCount > 0) {
    lines.push(
      `[ACTION] Fix ONLY these scoped errors with edit_file/replace_lines. Do NOT emit <done>${
        opts?.forDoneGate ? " until scoped_errors=0" : ""
      }.`
    );
  } else if (statusLabel === "ok") {
    lines.push(
      report.totalErrorCount > 0
        ? `[NOTE] Project has ${report.totalErrorCount} total errors outside changed scope — scoped set is clean.`
        : `[NOTE] No scoped TypeScript errors.`
    );
  } else if (statusLabel === "timeout") {
    lines.push(
      `[ACTION] Typecheck timed out — do NOT emit <done> without clean scoped evidence.`
    );
  }

  return lines.join("\n");
}

class DiagnosticEngine {
  private readonly cache = new DiagCache();
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private debouncePromise: Promise<DiagReport> | null = null;
  private debounceResolve: ((r: DiagReport) => void) | null = null;
  private debounceReject: ((e: unknown) => void) | null = null;
  private debounceArgs: RunScopedOptions | null = null;
  private tsProjectCache: { root: string; has: boolean } | null = null;

  invalidate(): void {
    this.cache.invalidate();
  }

  getTscRunCount(): number {
    return this.cache.getTscRunCount();
  }

  resetTscRunCount(): void {
    this.cache.resetTscRunCount();
  }

  async hasTypescript(projectRoot: string): Promise<boolean> {
    if (
      this.tsProjectCache &&
      this.tsProjectCache.root === normDiagPath(projectRoot)
    ) {
      return this.tsProjectCache.has;
    }
    const has = await projectLooksLikeTypescript(projectRoot);
    this.tsProjectCache = { root: normDiagPath(projectRoot), has };
    return has;
  }

  private armDebounceTimer(): void {
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      void this.fireDebounced();
    }, MIDLOOP_DEBOUNCE_MS);
  }

  private async fireDebounced(): Promise<void> {
    this.debounceTimer = null;
    const args = this.debounceArgs;
    const resolve = this.debounceResolve;
    const reject = this.debounceReject;
    this.debounceArgs = null;
    this.debounceResolve = null;
    this.debounceReject = null;
    this.debouncePromise = null;
    if (!args || !resolve) return;
    try {
      resolve(await this.runScoped(args));
    } catch (e) {
      reject?.(e);
    }
  }

  /**
   * Debounced scoped run — concurrent callers share one promise; changedPaths coalesce.
   */
  scheduleScoped(opts: RunScopedOptions): Promise<DiagReport> {
    if (this.debounceArgs) {
      const merged = new Set([
        ...this.debounceArgs.changedPaths,
        ...opts.changedPaths,
      ]);
      this.debounceArgs = { ...opts, changedPaths: [...merged] };
    } else {
      this.debounceArgs = { ...opts };
    }

    if (!this.debouncePromise) {
      this.debouncePromise = new Promise<DiagReport>((resolve, reject) => {
        this.debounceResolve = resolve;
        this.debounceReject = reject;
      });
    }
    this.armDebounceTimer();
    return this.debouncePromise;
  }

  /** Flush pending debounce immediately (done gate). */
  async flushScheduled(): Promise<DiagReport | null> {
    if (!this.debounceArgs && !this.debouncePromise) return null;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    const args = this.debounceArgs;
    const resolve = this.debounceResolve;
    const reject = this.debounceReject;
    this.debounceArgs = null;
    this.debounceResolve = null;
    this.debounceReject = null;
    this.debouncePromise = null;
    if (!args) return null;
    try {
      const report = await this.runScoped(args);
      resolve?.(report);
      return report;
    } catch (e) {
      reject?.(e);
      throw e;
    }
  }

  async runScoped(opts: RunScopedOptions): Promise<DiagReport> {
    const {
      projectRoot,
      changedPaths,
      forceFull,
      maxIssues = 30,
      tier = "elite",
      bypassCache,
    } = opts;

    const changed = [
      ...new Set(changedPaths.map((p) => p.replace(/\\/g, "/"))),
    ];
    const now = Date.now();

    if (tier === "spike") {
      return {
        status: "skipped",
        issues: [],
        scopedIssues: [],
        scopedErrorCount: 0,
        totalErrorCount: 0,
        totalIssueCount: 0,
        changedPaths: changed,
        durationMs: 0,
        fromCache: false,
        tscRuns: this.cache.getTscRunCount(),
        message: "Spike tier — scoped diagnostics skipped",
        timestamp: now,
      };
    }

    const hasTs = await this.hasTypescript(projectRoot);
    if (!hasTs) {
      return {
        status: "skipped",
        issues: [],
        scopedIssues: [],
        scopedErrorCount: 0,
        totalErrorCount: 0,
        totalIssueCount: 0,
        changedPaths: changed,
        durationMs: 0,
        fromCache: false,
        tscRuns: this.cache.getTscRunCount(),
        message: "No typescript / tsconfig — diagnostics skipped",
        timestamp: now,
      };
    }

    const fps = await fingerprintFiles(projectRoot, changed);
    const key = this.cache.makeKey(
      projectRoot,
      hashChangedSet(changed),
      fingerprintsKey(fps)
    );

    if (!bypassCache) {
      const hit = this.cache.get(key);
      if (hit) {
        hit.tscRuns = this.cache.getTscRunCount();
        return hit;
      }
    }

    const tsc = await runTscNoEmit(projectRoot, timeoutForTier(tier));
    this.cache.bumpTscRun();

    if (tsc.timedOut) {
      return {
        status: "timeout",
        issues: [],
        scopedIssues: [],
        scopedErrorCount: 1,
        totalErrorCount: 0,
        totalIssueCount: 0,
        changedPaths: changed,
        durationMs: tsc.durationMs,
        fromCache: false,
        tscRuns: this.cache.getTscRunCount(),
        message: `tsc timed out after ${timeoutForTier(tier)}ms`,
        timestamp: now,
      };
    }

    if (tsc.unavailable && !/error TS\d+/i.test(tsc.stdout)) {
      return {
        status: "unavailable",
        issues: [],
        scopedIssues: [],
        scopedErrorCount: 0,
        totalErrorCount: 0,
        totalIssueCount: 0,
        changedPaths: changed,
        durationMs: tsc.durationMs,
        fromCache: false,
        tscRuns: this.cache.getTscRunCount(),
        message: "tsc unavailable",
        timestamp: now,
      };
    }

    const issues = parseTscOutput(tsc.stdout);
    const sources = await loadChangedSources(projectRoot, changed);
    const scoped =
      changed.length === 0 && forceFull
        ? issues.slice(0, maxIssues)
        : filterIssuesToScope(issues, changed, { changedSources: sources });

    const totalErrorCount = countErrors(issues);
    const scopedErrorCount = countErrors(scoped);

    let status: DiagRunStatus = "ok";
    if (scopedErrorCount > 0) status = "failed";

    const report: DiagReport = {
      status,
      issues,
      scopedIssues: scoped,
      scopedErrorCount,
      totalErrorCount,
      totalIssueCount: issues.length,
      changedPaths: changed,
      durationMs: tsc.durationMs,
      fromCache: false,
      tscRuns: this.cache.getTscRunCount(),
      timestamp: now,
    };

    this.cache.set(key, report);
    return report;
  }
}

let engineSingleton: DiagnosticEngine | null = null;

export function getDiagnosticEngine(): DiagnosticEngine {
  if (!engineSingleton) engineSingleton = new DiagnosticEngine();
  return engineSingleton;
}
