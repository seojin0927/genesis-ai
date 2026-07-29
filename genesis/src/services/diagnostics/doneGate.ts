/**
 * Hard gate: changed-file scoped TypeScript diagnostics must be clean before <done>.
 */

import {
  formatReportForAgent,
  getDiagnosticEngine,
  type DiagTier,
} from "./diagnosticEngine";
import type { DiagReport } from "./types";

export interface ScopedDiagGateResult {
  pass: boolean;
  report: DiagReport;
  agentMessage: string;
  /** Short UI label */
  summary: string;
}

export async function assertScopedDiagnosticsClean(
  projectRoot: string,
  changedPaths: string[],
  opts?: { tier?: DiagTier; bypassCache?: boolean }
): Promise<ScopedDiagGateResult> {
  const engine = getDiagnosticEngine();
  await engine.flushScheduled();

  const tier = opts?.tier ?? "elite";
  // Fingerprints make cached reports safe; reuse the phase-end diagnostic run.
  const report = await engine.runScoped({
    projectRoot,
    changedPaths,
    tier,
    bypassCache: opts?.bypassCache ?? false,
  });

  if (report.status === "skipped" || report.status === "unavailable") {
    return {
      pass: true,
      report,
      agentMessage: formatReportForAgent(report),
      summary: report.message || "diagnostics skipped",
    };
  }

  if (report.status === "timeout") {
    return {
      pass: false,
      report,
      agentMessage: formatReportForAgent(report, { forDoneGate: true }),
      summary: "Typecheck timed out — cannot confirm clean scoped diagnostics",
    };
  }

  if (report.scopedErrorCount > 0) {
    return {
      pass: false,
      report,
      agentMessage: formatReportForAgent(report, { forDoneGate: true }),
      summary: `Typecheck: ${report.scopedErrorCount} error(s) in ${report.changedPaths.length} changed file(s)`,
    };
  }

  return {
    pass: true,
    report,
    agentMessage: formatReportForAgent(report),
    summary:
      report.totalErrorCount > 0
        ? `Typecheck: scoped clean (${report.totalErrorCount} outside scope)`
        : "Typecheck: clean",
  };
}
