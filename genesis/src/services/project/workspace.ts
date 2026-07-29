import { useWorkspaceStore, normalizePath, canonicalPath } from '../../store/workspaceStore';

export interface EditorTab {
  path: string;
  name: string;
  content: string; // Current content in editor
  originalContent: string; // Content on disk
  isDirty: boolean;
}

export type WorkspaceChangeListener = (tabs: EditorTab[], activePath: string | null) => void;

export class Workspace {
  private static cursorPosition: { line: number; ch: number } = { line: 1, ch: 1 };
  private static recentEdits: { path: string; timestamp: number; linesChanged: number }[] = [];

  static getTabs(): EditorTab[] {
    return useWorkspaceStore.getState().tabs;
  }

  static getActiveTab(): EditorTab | null {
    const state = useWorkspaceStore.getState();
    if (!state.activeTabPath) return null;
    const norm = normalizePath(state.activeTabPath);
    return state.tabs.find(t => normalizePath(t.path) === norm) || null;
  }

  static getTab(path: string): EditorTab | undefined {
    const state = useWorkspaceStore.getState();
    const normalizedPath = normalizePath(path);
    return state.tabs.find(t => normalizePath(t.path) === normalizedPath);
  }

  static setActiveTab(path: string): void {
    // setActiveTabPath resolves to existing tab.path (canonical)
    useWorkspaceStore.getState().setActiveTabPath(path);
  }

  static getCursorPosition(): { line: number; ch: number } {
    return this.cursorPosition;
  }

  static getRecentEdits() {
    return this.recentEdits;
  }

  static setCursorPosition(line: number, ch: number): void {
    this.cursorPosition = { line, ch };
  }

  static openFile(path: string, content: string): void {
    useWorkspaceStore.getState().openFileTab(canonicalPath(path), content);
  }

  /**
   * Force-replace tab buffer (agent writes / disk reload of clean files).
   * Prefer openFile for user navigation (activate-only on existing tabs).
   */
  static replaceFileContent(path: string, content: string, markClean = true): void {
    const store = useWorkspaceStore.getState();
    const existing = this.getTab(path);
    if (!existing) {
      store.openFileTab(canonicalPath(path), content);
      return;
    }
    if (markClean) {
      store.updateTabContent(existing.path, content, content);
    } else {
      store.updateTabContent(existing.path, content);
    }
    store.setActiveTabPath(existing.path);
  }

  static closeTab(path: string): void {
    useWorkspaceStore.getState().closeTab(path);
  }

  static closeTabsInPath(path: string): void {
    useWorkspaceStore.getState().closeTabsInPath(path);
  }

  static remapTabPaths(oldPrefix: string, newPrefix: string): void {
    useWorkspaceStore.getState().remapTabPaths(oldPrefix, newPrefix);
  }

  static updateTabContent(path: string, content: string): void {
    useWorkspaceStore.getState().updateTabContent(path, content);
  }

  static saveTab(path: string): void {
    useWorkspaceStore.getState().saveTab(path);
    this.recentEdits.push({
      path,
      timestamp: Date.now(),
      linesChanged: 1
    });
  }

  static addChangeListener(): () => void {
    return () => {};
  }

  static clear(): void {
    useWorkspaceStore.getState().clear();
  }
}
