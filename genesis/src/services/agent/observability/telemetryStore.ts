import { FileSystemService } from "../../filesystem/fileSystemService";
import { PathResolver } from "../../filesystem/pathResolver";
import type { AgentRunTelemetryReport } from "./types";
import { ensurePrivateProjectStateDirectory } from "../privateProjectState";

const TELEMETRY_DIRECTORY = ".genesis/telemetry/runs";
const DEFAULT_RETENTION = 100;

export interface TelemetryPersistenceResult {
  persisted: boolean;
  path?: string;
  error?: string;
}

function safeRunId(runId: string): string {
  const cleaned = runId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 80);
  return cleaned || "run";
}

async function ensureTelemetryDirectory(projectRoot: string): Promise<string> {
  await ensurePrivateProjectStateDirectory(projectRoot);
  const directory = PathResolver.resolvePath(TELEMETRY_DIRECTORY, projectRoot);
  await FileSystemService.mkdir(directory);
  return directory;
}

async function pruneOldReports(
  directory: string,
  retention: number
): Promise<void> {
  if (retention < 1) return;
  const entries = await FileSystemService.listDirectory(directory);
  const reports = entries
    .filter((entry) => !entry.is_dir && entry.name.endsWith(".json"))
    .sort((a, b) => b.name.localeCompare(a.name));
  for (const stale of reports.slice(retention)) {
    try {
      await FileSystemService.deleteFile(stale.path);
    } catch {
      // Retention is best-effort and must never fail an agent run.
    }
  }
}

export async function persistAgentRunTelemetry(
  projectRoot: string,
  report: AgentRunTelemetryReport,
  retention = DEFAULT_RETENTION
): Promise<TelemetryPersistenceResult> {
  if (!projectRoot) {
    return { persisted: false, error: "project root is unavailable" };
  }

  try {
    const directory = await ensureTelemetryDirectory(projectRoot);
    const filename = `${String(report.startedAt).padStart(16, "0")}-${safeRunId(report.runId)}.json`;
    const path = PathResolver.resolvePath(
      `${TELEMETRY_DIRECTORY}/${filename}`,
      projectRoot
    );
    await FileSystemService.writeFile(path, JSON.stringify(report, null, 2));
    await pruneOldReports(directory, retention);
    return { persisted: true, path };
  } catch (error) {
    return {
      persisted: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
