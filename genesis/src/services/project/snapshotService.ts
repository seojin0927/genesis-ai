import { FileSystemService } from "../filesystem/fileSystemService";
import { Workspace } from "./workspace";
import { ProjectManager } from "./projectManager";

export interface Snapshot {
  id: string;
  filePath: string;
  originalExists: boolean;
  originalContent: string;
  proposedContent: string;
  timestamp: number;
  summary: string;
}

export type SnapshotChangeListener = (snapshots: Snapshot[]) => void;

export class SnapshotService {
  private static snapshots: Snapshot[] = [];
  private static listeners: Set<SnapshotChangeListener> = new Set();

  static addChangeListener(listener: SnapshotChangeListener): () => void {
    this.listeners.add(listener);
    // Initial emission
    listener([...this.snapshots]);
    return () => this.listeners.delete(listener);
  }

  private static emit(): void {
    const copy = [...this.snapshots];
    for (const listener of this.listeners) {
      listener(copy);
    }
  }

  static getSnapshots(): Snapshot[] {
    return [...this.snapshots];
  }

  /**
   * Records a snapshot before modifying a file.
   */
  static async recordSnapshot(
    filePath: string,
    proposedContent: string,
    summary: string
  ): Promise<string> {
    const id = crypto.randomUUID();
    let originalContent = "";
    let originalExists = true;
    try {
      originalContent = await FileSystemService.readFile(filePath);
    } catch {
      originalExists = false;
      originalContent = "";
    }

    const snapshot: Snapshot = {
      id,
      filePath,
      originalExists,
      originalContent,
      proposedContent,
      timestamp: Date.now(),
      summary,
    };

    // Remove existing snapshots for this path if we want to limit memory, 
    // but here we keep all history for multi-step rollback.
    this.snapshots.push(snapshot);
    
    // [AI-12] LRU Cache / Snapshot History Limit to 10 max
    if (this.snapshots.length > 10) {
      this.snapshots.shift();
    }
    
    this.emit();
    return id;
  }

  /**
   * Rolls back the project file state to the specified snapshot.
   */
  static async rollback(snapshotId: string): Promise<void> {
    const idx = this.snapshots.findIndex((s) => s.id === snapshotId);
    if (idx === -1) throw new Error("스냅샷을 찾을 수 없습니다.");

    // Rollback this and all subsequent snapshots in reverse order to ensure consistency
    const targets = this.snapshots.slice(idx).reverse();

    for (const snap of targets) {
      try {
        if (!snap.originalExists) {
          await FileSystemService.deleteFile(snap.filePath);
          Workspace.closeTab(snap.filePath);
        } else {
          // Restore original contents
          await FileSystemService.writeFile(snap.filePath, snap.originalContent);
          // Update active workspace tab if open
          const tabExists = Workspace.getTabs().some((t) => t.path === snap.filePath);
          if (tabExists) {
            Workspace.updateTabContent(snap.filePath, snap.originalContent);
            Workspace.saveTab(snap.filePath);
          }
        }
      } catch (err) {
        console.error(`Failed to rollback snapshot ${snap.id} for ${snap.filePath}:`, err);
      }
    }

    // Remove the rolled-back snapshots from the stack
    this.snapshots = this.snapshots.slice(0, idx);
    this.emit();

    // Refresh file explorer structure
    ProjectManager.refreshProject();
  }

  /**
   * Clears all recorded snapshots.
   */
  static clear(): void {
    this.snapshots = [];
    this.emit();
  }
}
