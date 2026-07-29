import { watch } from '@tauri-apps/plugin-fs';
import { useWorkspaceStore, normalizePath } from '../../store/workspaceStore';
import { ProjectManager } from '../project/projectManager';
import { FileSystemService } from './fileSystemService';

let unwatch: (() => void) | null = null;
let debounceTimer: number | null = null;
let batchedChangedPaths: string[] = [];

export const FileSystemWatcherService = {
  async startWatching(projectRoot: string) {
    if (unwatch) {
      unwatch();
      unwatch = null;
    }

    try {
      unwatch = await watch(
        projectRoot,
        async (event) => {
          batchedChangedPaths.push(...event.paths);
          
          if (debounceTimer) {
            clearTimeout(debounceTimer);
          }

          debounceTimer = setTimeout(async () => {
            const pathsToProcess = [...new Set(batchedChangedPaths.map(p => normalizePath(p)))];
            batchedChangedPaths = [];

            console.log('[FS Watcher] Processing batched changes:', pathsToProcess.length, 'files');
            
            ProjectManager.refreshProject();

            const { tabs, updateTabContent } = useWorkspaceStore.getState();
            for (const tab of tabs) {
              const tabPathNorm = normalizePath(tab.path);
              
              if (pathsToProcess.some(p => p === tabPathNorm)) {
                try {
                  // Re-read latest dirty flag — debounce window may have edits
                  const latest = useWorkspaceStore.getState().tabs.find(
                    (t) => normalizePath(t.path) === tabPathNorm
                  );
                  if (!latest || latest.isDirty) continue;

                  const newContent = await FileSystemService.readFile(tab.path);
                  updateTabContent(tab.path, newContent, newContent);
                } catch (e) {
                  console.error('[FS Watcher] Failed to reload tab content', e);
                }
              }
            }
          }, 200) as unknown as number;
        },
        { recursive: true }
      );
      console.log(`[FS Watcher] Started watching: ${projectRoot}`);
    } catch (err) {
      console.error('[FS Watcher] Failed to start watcher:', err);
    }
  },

  stopWatching() {
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    batchedChangedPaths = [];
    if (unwatch) {
      unwatch();
      unwatch = null;
      console.log('[FS Watcher] Stopped watching.');
    }
  }
};
