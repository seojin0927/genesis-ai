import { create } from 'zustand';

type Updater<T> = T | ((prev: T) => T);

interface UIState {
  theme: "dark" | "light";
  sandboxWidth: number;
  sandboxCollapsed: boolean;
  sidebarWidth: number;
  sidebarCollapsed: boolean;
  rightSidebarWidth: number;
  terminalHeight: number;
  reviewingFilePath: string | null;
  explorerSearchOpen: boolean;
  showRecentFolders: boolean;
  
  setTheme: (theme: Updater<"dark" | "light">) => void;
  setSandboxWidth: (width: number) => void;
  setSandboxCollapsed: (collapsed: boolean) => void;
  setSidebarWidth: (width: number) => void;
  setSidebarCollapsed: (collapsed: boolean) => void;
  setRightSidebarWidth: (width: number) => void;
  setTerminalHeight: (height: number) => void;
  setReviewingFilePath: (path: string | null) => void;
  setExplorerSearchOpen: (open: Updater<boolean>) => void;
  setShowRecentFolders: (show: Updater<boolean>) => void;
}

export const useUIStore = create<UIState>((set) => ({
  theme: "dark",
  sandboxWidth: 600,
  sandboxCollapsed: true,
  sidebarWidth: 240,
  sidebarCollapsed: false,
  rightSidebarWidth: 320,
  terminalHeight: 340,
  reviewingFilePath: null,
  explorerSearchOpen: false,
  showRecentFolders: false,
  
  setTheme: (theme) => set((state) => ({ theme: typeof theme === 'function' ? theme(state.theme) : theme })),
  setSandboxWidth: (sandboxWidth) => set({ sandboxWidth }),
  setSandboxCollapsed: (sandboxCollapsed) => set({ sandboxCollapsed }),
  setSidebarWidth: (sidebarWidth) => set({ sidebarWidth }),
  setSidebarCollapsed: (sidebarCollapsed) => set({ sidebarCollapsed }),
  setRightSidebarWidth: (rightSidebarWidth) => set({ rightSidebarWidth }),
  setTerminalHeight: (terminalHeight) => set({ terminalHeight }),
  setReviewingFilePath: (reviewingFilePath) => set({ reviewingFilePath }),
  setExplorerSearchOpen: (explorerSearchOpen) => set((state) => ({ explorerSearchOpen: typeof explorerSearchOpen === 'function' ? explorerSearchOpen(state.explorerSearchOpen) : explorerSearchOpen })),
  setShowRecentFolders: (showRecentFolders) => set((state) => ({ showRecentFolders: typeof showRecentFolders === 'function' ? showRecentFolders(state.showRecentFolders) : showRecentFolders })),
}));
