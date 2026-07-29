import { FileSystemService, type FileNode } from "../filesystem/fileSystemService";
import { ProjectManager } from "../project/projectManager";
import { Workspace } from "../project/workspace";

type BaselineKind = "missing" | "file" | "directory";

interface DirectoryEntryBaseline {
  relativePath: string;
  kind: "file" | "directory";
  content?: string;
}

export interface RunPathBaseline {
  canonicalPath: string;
  existed: boolean;
  kind: BaselineKind;
  content: string;
  entries: DirectoryEntryBaseline[];
  operation: string;
}

export interface MutationGroup {
  operation: string;
  paths: string[];
}

interface ActiveRunTransaction {
  runId: string;
  projectRoot: string;
  startedAt: number;
  undoRequested: boolean;
  baselines: Map<string, RunPathBaseline>;
  mutations: MutationGroup[];
}

export interface RollbackFailure {
  path: string;
  error: string;
}

export interface RollbackReport {
  runId: string | null;
  restored: string[];
  removed: string[];
  failures: RollbackFailure[];
}

function canonicalKey(path: string): string {
  return path.replace(/\\/g, "/").toLowerCase();
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await FileSystemService.readFile(path);
    return true;
  } catch {
    try {
      await FileSystemService.listDirectory(path);
      return true;
    } catch {
      return false;
    }
  }
}

async function captureDirectory(
  root: string,
  node: FileNode
): Promise<DirectoryEntryBaseline[]> {
  const entries: DirectoryEntryBaseline[] = [];
  const walk = async (current: FileNode): Promise<void> => {
    const relativePath = current.path
      .slice(root.length)
      .replace(/^[\\/]+/, "")
      .replace(/\\/g, "/");
    if (relativePath) {
      if (current.is_dir) {
        entries.push({ relativePath, kind: "directory" });
      } else {
        entries.push({
          relativePath,
          kind: "file",
          content: await FileSystemService.readFile(current.path),
        });
      }
    }
    for (const child of current.children || []) {
      await walk(child);
    }
  };
  await walk(node);
  return entries;
}

async function captureBaseline(
  path: string,
  operation: string
): Promise<RunPathBaseline> {
  try {
    const content = await FileSystemService.readFile(path);
    return {
      canonicalPath: path,
      existed: true,
      kind: "file",
      content,
      entries: [],
      operation,
    };
  } catch {
    try {
      const tree = await FileSystemService.scanDirectory(path);
      return {
        canonicalPath: path,
        existed: true,
        kind: "directory",
        content: "",
        entries: await captureDirectory(path, tree),
        operation,
      };
    } catch {
      return {
        canonicalPath: path,
        existed: false,
        kind: "missing",
        content: "",
        entries: [],
        operation,
      };
    }
  }
}

export class RunTransaction {
  private static active: ActiveRunTransaction | null = null;

  static start(runId: string, projectRoot: string): void {
    if (
      this.active &&
      canonicalKey(this.active.projectRoot) === canonicalKey(projectRoot) &&
      !this.active.undoRequested
    ) {
      return;
    }
    this.active = {
      runId,
      projectRoot,
      startedAt: Date.now(),
      undoRequested: false,
      baselines: new Map(),
      mutations: [],
    };
  }

  static getRunId(): string | null {
    return this.active?.runId || null;
  }

  static requestUndo(): void {
    if (this.active) this.active.undoRequested = true;
  }

  static getMutations(): MutationGroup[] {
    return this.active ? [...this.active.mutations] : [];
  }

  static assertMutationAllowed(): void {
    if (this.active?.undoRequested) {
      throw new Error(
        "[USER_UNDO_ALL] The current run was cancelled by Undo All; no further mutation is allowed."
      );
    }
  }

  static async recordMutation(
    operation: string,
    paths: string[]
  ): Promise<void> {
    const transaction = this.active;
    if (!transaction) return;
    this.assertMutationAllowed();
    const unique = [...new Set(paths.filter(Boolean))];
    for (const path of unique) {
      const key = canonicalKey(path);
      if (!transaction.baselines.has(key)) {
        transaction.baselines.set(
          key,
          await captureBaseline(path, operation)
        );
      }
    }
    transaction.mutations.push({ operation, paths: unique });
  }

  static commit(): void {
    this.active = null;
  }

  static async rollback(): Promise<RollbackReport> {
    const transaction = this.active;
    const report: RollbackReport = {
      runId: transaction?.runId || null,
      restored: [],
      removed: [],
      failures: [],
    };
    if (!transaction) return report;
    transaction.undoRequested = true;

    const baselines = [...transaction.baselines.values()].reverse();
    for (const baseline of baselines) {
      const path = baseline.canonicalPath;
      try {
        if (baseline.kind === "missing") {
          if (await pathExists(path)) {
            await FileSystemService.deleteFile(path);
            Workspace.closeTabsInPath(path);
          }
          report.removed.push(path);
          continue;
        }

        if (baseline.kind === "file") {
          if (await pathExists(path)) {
            await FileSystemService.deleteFile(path);
          }
          await FileSystemService.writeFile(path, baseline.content);
          const tab = Workspace.getTab(path);
          if (tab) {
            Workspace.updateTabContent(path, baseline.content);
            Workspace.saveTab(path);
          }
          report.restored.push(path);
          continue;
        }

        if (await pathExists(path)) {
          await FileSystemService.deleteFile(path);
        }
        await FileSystemService.mkdir(path);
        const directories = baseline.entries
          .filter((entry) => entry.kind === "directory")
          .sort(
            (a, b) =>
              a.relativePath.split("/").length -
              b.relativePath.split("/").length
          );
        for (const entry of directories) {
          await FileSystemService.mkdir(
            `${path}/${entry.relativePath}`.replace(/\\/g, "/")
          );
        }
        for (const entry of baseline.entries.filter(
          (item) => item.kind === "file"
        )) {
          await FileSystemService.writeFile(
            `${path}/${entry.relativePath}`.replace(/\\/g, "/"),
            entry.content || ""
          );
        }
        report.restored.push(path);
      } catch (error) {
        report.failures.push({
          path,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    await ProjectManager.refreshProject();
    if (report.failures.length === 0) {
      this.active = null;
    }
    return report;
  }
}
