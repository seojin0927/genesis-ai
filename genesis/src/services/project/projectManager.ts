import { FileSystemService, FileNode } from "../filesystem/fileSystemService";
import { useWorkspaceStore } from "../../store/workspaceStore";

export type ProjectChangeListener = (projectRoot: string, tree: FileNode | null) => void;

export class ProjectManager {
  static getActiveRoot(): string | null {
    return useWorkspaceStore.getState().projectRoot || null;
  }

  static getFileTree(): FileNode | null {
    return useWorkspaceStore.getState().fileTree;
  }

  static async openProjectFolder(): Promise<string | null> {
    const selected = await FileSystemService.selectDirectory();
    if (selected) {
      await this.setActiveRoot(selected);
    }
    return selected;
  }

  static async setActiveRoot(path: string): Promise<void> {
    const { invoke } = await import("@tauri-apps/api/core");
    await invoke("set_active_project_root", { root: path });
    useWorkspaceStore.getState().setProjectRoot(path);
    localStorage.setItem("genesis-active-root", path);
    await this.refreshProject();
  }

  static async clearActiveRoot(): Promise<void> {
    const { invoke } = await import("@tauri-apps/api/core");
    await invoke("clear_active_project_root");
    useWorkspaceStore.getState().setProjectRoot("");
    useWorkspaceStore.getState().setFileTree(null);
    localStorage.removeItem("genesis-active-root");
    this.refreshGeneration += 1;
  }

  private static lastRefreshTime: number = 0;
  private static refreshGeneration = 0;

  static refreshProject(): Promise<void> {
    const root = this.getActiveRoot();
    if (!root) {
      useWorkspaceStore.getState().setFileTree(null);
      return Promise.resolve();
    }

    const generation = ++this.refreshGeneration;
    const now = Date.now();
    const elapsed = now - this.lastRefreshTime;
    const delay = elapsed < 300 ? 300 - elapsed : 0;

    return new Promise<void>((resolve) => {
      setTimeout(async () => {
        try {
          await this.doRefresh(root, generation);
        } finally {
          resolve();
        }
      }, delay);
    });
  }

  private static async doRefresh(
    root: string,
    generation: number
  ): Promise<void> {
    try {
      this.lastRefreshTime = Date.now();
      const tree = await FileSystemService.scanDirectory(root);
      if (
        generation === this.refreshGeneration &&
        this.getActiveRoot() === root
      ) {
        useWorkspaceStore.getState().setFileTree(tree);
      }
    } catch (error) {
      console.error("Failed to refresh project tree:", error);
      if (
        generation === this.refreshGeneration &&
        this.getActiveRoot() === root
      ) {
        useWorkspaceStore.getState().setFileTree(null);
      }
    }
  }

  static addChangeListener(): () => void {
    return () => {};
  }

  static stopWatcher(): void {
    // Native FileSystemWatcherService owns watching; polling removed.
  }

  static async initialize(): Promise<void> {
    const saved = localStorage.getItem("genesis-active-root");
    if (saved) {
      try {
        await this.setActiveRoot(saved);
      } catch {
        localStorage.removeItem("genesis-active-root");
      }
    }
  }
}
