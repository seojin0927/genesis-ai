import { create } from 'zustand';
import { FileNode } from '../services/filesystem/fileSystemService';
import { EditorTab } from '../services/project/workspace';

interface WorkspaceState {
  projectRoot: string;
  fileTree: FileNode | null;
  tabs: EditorTab[];
  activeTabPath: string | null;
  isAgentEditing: Record<string, boolean>;

  setProjectRoot: (root: string) => void;
  setFileTree: (tree: FileNode | null) => void;
  setTabs: (tabs: EditorTab[]) => void;
  setActiveTabPath: (path: string | null) => void;
  setFileLock: (path: string, locked: boolean) => void;
  openFileTab: (path: string, content: string) => void;
  closeTab: (path: string) => void;
  closeTabsInPath: (path: string) => void;
  updateTabContent: (path: string, content: string, originalContent?: string) => void;
  remapTabPaths: (oldPrefix: string, newPrefix: string) => void;
  saveTab: (path: string) => void;
  clear: () => void;
  resetAllFileLocks: () => void;
}

/** Compare paths case-insensitively with unified separators. */
export function normalizePath(p: string | null | undefined): string {
  if (!p) return "";
  return p.replace(/\\/g, '/').toLowerCase();
}

/** Canonical form stored on tabs / activeTabPath (forward slashes, original case). */
export function canonicalPath(p: string): string {
  return p.replace(/\\/g, '/');
}

export const useWorkspaceStore = create<WorkspaceState>((set) => ({
  projectRoot: "",
  fileTree: null,
  tabs: [],
  activeTabPath: null,
  isAgentEditing: {},

  setProjectRoot: (root: string) => set({ projectRoot: root }),
  setFileTree: (tree: FileNode | null) => set({ fileTree: tree }),
  setTabs: (tabs: EditorTab[]) => set({ tabs }),

  setActiveTabPath: (path: string | null) => set((state) => {
    if (!path) return { activeTabPath: null };
    const norm = normalizePath(path);
    const existing = state.tabs.find(t => normalizePath(t.path) === norm);
    // Prefer existing tab.path so explorer/agent path variants don't break === lookups
    return { activeTabPath: existing ? existing.path : canonicalPath(path) };
  }),
  
  setFileLock: (path: string, locked: boolean) => set((state) => {
    const normPath = normalizePath(path);
    return {
      isAgentEditing: { ...state.isAgentEditing, [normPath]: locked }
    };
  }),

  openFileTab: (path: string, content: string) => set((state) => {
    const canon = canonicalPath(path);
    const normPath = normalizePath(canon);
    const existingIdx = state.tabs.findIndex(t => normalizePath(t.path) === normPath);
    
    if (existingIdx >= 0) {
      // Activate only — never wipe unsaved / agent buffer content
      return { activeTabPath: state.tabs[existingIdx].path };
    }

    const name = canon.split('/').pop() || canon;
    const newTab: EditorTab = {
      path: canon,
      name,
      content,
      originalContent: content,
      isDirty: false
    };
    return { tabs: [...state.tabs, newTab], activeTabPath: canon };
  }),

  closeTab: (path: string) => set((state) => {
    const normPath = normalizePath(path);
    const idx = state.tabs.findIndex(t => normalizePath(t.path) === normPath);
    if (idx === -1) return state;

    const newTabs = [...state.tabs];
    newTabs.splice(idx, 1);
    
    let newActive = state.activeTabPath;
    if (normalizePath(state.activeTabPath) === normPath) {
      newActive = newTabs.length > 0 ? newTabs[Math.max(0, idx - 1)].path : null;
    }
    
    return { tabs: newTabs, activeTabPath: newActive };
  }),

  updateTabContent: (path: string, content: string, originalContent?: string) => set((state) => {
    const normPath = normalizePath(path);
    const idx = state.tabs.findIndex(t => normalizePath(t.path) === normPath);
    if (idx === -1) return state;

    const newTabs = [...state.tabs];
    const tab = newTabs[idx];
    const isDirty = content !== (originalContent !== undefined ? originalContent : tab.originalContent);
    
    newTabs[idx] = {
      ...tab,
      content,
      originalContent: originalContent !== undefined ? originalContent : tab.originalContent,
      isDirty
    };
    
    return { tabs: newTabs };
  }),

  remapTabPaths: (oldPrefix: string, newPrefix: string) => set((state) => {
    const oldNorm = normalizePath(oldPrefix).replace(/\/$/, '');
    const newCanon = canonicalPath(newPrefix).replace(/\/$/, '');
    let changed = false;
    const newTabs = state.tabs.map((tab) => {
      const tp = normalizePath(tab.path);
      if (tp === oldNorm || tp.startsWith(oldNorm + '/')) {
        changed = true;
        const suffix = tab.path.replace(/\\/g, '/').slice(canonicalPath(oldPrefix).replace(/\/$/, '').length);
        const nextPath = canonicalPath(newCanon + suffix);
        return {
          ...tab,
          path: nextPath,
          name: nextPath.split('/').pop() || nextPath,
        };
      }
      return tab;
    });
    if (!changed) return state;
    let newActive = state.activeTabPath;
    if (newActive) {
      const an = normalizePath(newActive);
      if (an === oldNorm || an.startsWith(oldNorm + '/')) {
        const suffix = newActive.replace(/\\/g, '/').slice(canonicalPath(oldPrefix).replace(/\/$/, '').length);
        newActive = canonicalPath(newCanon + suffix);
      }
    }
    return { tabs: newTabs, activeTabPath: newActive };
  }),

  closeTabsInPath: (path: string) => set((state) => {
    const normPath = normalizePath(path);
    let changed = false;
    const newTabs = [...state.tabs];
    let newActive = state.activeTabPath;

    for (let i = newTabs.length - 1; i >= 0; i--) {
      const tabPath = normalizePath(newTabs[i].path);
      if (tabPath === normPath || tabPath.startsWith(normPath + '/')) {
        newTabs.splice(i, 1);
        changed = true;
        if (newActive && normalizePath(newActive) === tabPath) {
          newActive = null;
        }
      }
    }

    if (changed && !newActive && newTabs.length > 0) {
      newActive = newTabs[newTabs.length - 1].path;
    }

    return changed ? { tabs: newTabs, activeTabPath: newActive } : state;
  }),

  saveTab: (path: string) => set((state) => {
    const normPath = normalizePath(path);
    const idx = state.tabs.findIndex(t => normalizePath(t.path) === normPath);
    if (idx === -1) return state;

    const newTabs = [...state.tabs];
    newTabs[idx] = {
      ...newTabs[idx],
      originalContent: newTabs[idx].content,
      isDirty: false
    };
    
    return { tabs: newTabs };
  }),

  clear: () => set({ tabs: [], activeTabPath: null }),

  resetAllFileLocks: () => set({ isAgentEditing: {} }),
}));
