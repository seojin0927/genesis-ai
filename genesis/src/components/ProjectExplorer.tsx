import React, { useState, useRef, useEffect, useCallback, useMemo } from "react";
import {
  FileNode,
  FileSystemService,
} from "../services/filesystem/fileSystemService";
import { DialogService } from "../services/dialogService";
import {
  Folder,
  FolderOpen,
  Plus,
  FolderPlus,
  Trash2,
  ChevronRight,
  ChevronDown,
  ChevronsUpDown,
  Search,
  X,
  RotateCcw,
  Copy,
  Pencil,
  FolderInput,
} from "lucide-react";
import { Workspace } from "../services/project/workspace";
import { ProjectManager } from "../services/project/projectManager";
import { getFileIcon } from "../utils/fileIcons";
import { useWorkspaceStore } from "../store/workspaceStore";

interface ProjectExplorerProps {
  onFileSelect: (path: string) => void;
  dirtyPaths?: Set<string>;
  isSearchOpen?: boolean;
  onSearchOpenChange?: (open: boolean) => void;
  collapseAllTrigger?: number;
  newFileTrigger?: number;
  newFolderTrigger?: number;
  onAddToChatContext?: (path: string) => void;
}

interface ContextMenuState {
  x: number;
  y: number;
  node: FileNode;
}

/* ───────────────────────────────────────────────
   Utility: sort children — dirs first, then alpha
─────────────────────────────────────────────────*/
function sortedChildren(children: FileNode[]): FileNode[] {
  return [...children].sort((a, b) => {
    if (a.is_dir !== b.is_dir) return a.is_dir ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

/* ───────────────────────────────────────────────
   Flatten all nodes for search
─────────────────────────────────────────────────*/
function flattenTree(node: FileNode): FileNode[] {
  const results: FileNode[] = [];
  if (!node.is_dir) results.push(node);
  if (node.children) {
    for (const child of node.children) {
      results.push(...flattenTree(child));
    }
  }
  return results;
}

/* ───────────────────────────────────────────────
   File badge showing the extension label
─────────────────────────────────────────────────*/
const FileBadge: React.FC<{ name: string }> = ({ name }) => {
  const icon = getFileIcon(name);
  return (
    <span
      className={`shrink-0 inline-flex items-center justify-center rounded text-[8px] font-bold leading-none px-0.5 py-0.5 min-w-[18px] ${icon.bgColor} ${icon.color} select-none`}
      style={{ fontSize: "7px", letterSpacing: "0.04em" }}
    >
      {icon.label}
    </span>
  );
};

/* ═══════════════════════════════════════════════
   Main Component
═══════════════════════════════════════════════*/
export const ProjectExplorer: React.FC<ProjectExplorerProps> = ({
  onFileSelect,
  isSearchOpen: isSearchOpenProp,
  onSearchOpenChange,
  collapseAllTrigger = 0,
  newFileTrigger = 0,
  newFolderTrigger = 0,
  onAddToChatContext,
}) => {
  const tree = useWorkspaceStore((state) => state.fileTree);
  const activeTabPath = useWorkspaceStore((state) => state.activeTabPath);
  
  // Select stable tabs reference — filtering inside the selector returns a new
  // array every call and triggers Zustand's Object.is check → React #185.
  const tabs = useWorkspaceStore((state) => state.tabs);
  const dirtyPaths = useMemo(
    () => new Set(tabs.filter((t) => t.isDirty).map((t) => t.path)),
    [tabs]
  );

  const [expandedDirs, setExpandedDirs] = useState<Record<string, boolean>>({});
  const [createInput, setCreateInput] = useState<{
    parentPath: string;
    type: "file" | "dir";
  } | null>(null);
  const [inputName, setInputName] = useState("");
  const [renameTarget, setRenameTarget] = useState<FileNode | null>(null);
  const [renameName, setRenameName] = useState("");
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [clipboard, setClipboard] = useState<{ path: string, is_dir: boolean, action: 'copy' | 'cut' } | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [isSearchOpen, setIsSearchOpenInternal] = useState(isSearchOpenProp ?? false);

  const setIsSearchOpen = useCallback((val: boolean | ((prev: boolean) => boolean)) => {
    setIsSearchOpenInternal(prev => {
      const next = typeof val === "function" ? val(prev) : val;
      onSearchOpenChange?.(next);
      return next;
    });
  }, [onSearchOpenChange]);

  // Sync from parent
  useEffect(() => {
    if (isSearchOpenProp !== undefined) setIsSearchOpenInternal(isSearchOpenProp);
  }, [isSearchOpenProp]);

  // Collapse all when trigger changes
  useEffect(() => {
    if (collapseAllTrigger > 0) setExpandedDirs({});
  }, [collapseAllTrigger]);

  // New root file when trigger changes
  useEffect(() => {
    if (newFileTrigger > 0 && tree) {
      setCreateInput({ parentPath: tree.path, type: "file" });
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [newFileTrigger]);

  // New root folder when trigger changes
  useEffect(() => {
    if (newFolderTrigger > 0 && tree) {
      setCreateInput({ parentPath: tree.path, type: "dir" });
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [newFolderTrigger]);

  const contextMenuRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const renameInputRef = useRef<HTMLInputElement>(null);

  // Removed legacy Workspace listener, activeTabPath is now from Zustand

  // Close context menu on outside click / Escape
  useEffect(() => {
    if (!contextMenu) return;
    const handleClick = (e: MouseEvent) => {
      if (
        contextMenuRef.current &&
        !contextMenuRef.current.contains(e.target as Node)
      ) {
        setContextMenu(null);
      }
    };
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setContextMenu(null);
    };
    document.addEventListener("mousedown", handleClick);
    document.addEventListener("keydown", handleKey);
    return () => {
      document.removeEventListener("mousedown", handleClick);
      document.removeEventListener("keydown", handleKey);
    };
  }, [contextMenu]);

  // Focus rename input when it appears
  useEffect(() => {
    if (renameTarget) {
      setTimeout(() => renameInputRef.current?.focus(), 30);
    }
  }, [renameTarget]);

  // Focus search input when opened
  useEffect(() => {
    if (isSearchOpen) {
      setTimeout(() => searchInputRef.current?.focus(), 30);
    }
  }, [isSearchOpen]);

  // Keyboard shortcut: Ctrl+F toggles search
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === "f") {
        const target = e.target as HTMLElement;
        if (target.closest("aside")) {
          e.preventDefault();
          setIsSearchOpen((v) => !v);
        }
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [setIsSearchOpen]);

  /* ── Expand / collapse ── */
  const toggleExpand = useCallback((path: string) => {
    setExpandedDirs((prev) => ({ ...prev, [path]: !prev[path] }));
  }, []);

  /* ── Open file ── */
  const handleFileClick = useCallback(
    async (path: string) => {
      try {
        const existingTab = Workspace.getTab(path);
        if (existingTab) {
          Workspace.setActiveTab(path);
          onFileSelect(path);
          return;
        }

        const content = await FileSystemService.readFile(path);
        Workspace.openFile(path, content);
        onFileSelect(path);
      } catch (err) {
        console.error("Failed to read file:", err);
      }
    },
    [onFileSelect]
  );

  /* ── Create file/folder ── */
  const handleCreateSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!inputName.trim() || !createInput) return;
    const fullPath = `${createInput.parentPath}/${inputName.trim()}`;
    try {
      if (createInput.type === "file") {
        await FileSystemService.createFile(fullPath);
      } else {
        await FileSystemService.mkdir(fullPath);
      }
      setInputName("");
      setCreateInput(null);
      await ProjectManager.refreshProject();
    } catch (err: any) {
      DialogService.alert(`오류: ${err.message || err}`, "생성 오류");
    }
  };

  /* ── Delete ── */
  const handleDelete = async (node: FileNode) => {
    setContextMenu(null);
    const confirmed = await DialogService.confirm(
      `이 항목을 영구히 삭제하시겠습니까?\n${node.path}`,
      "항목 삭제"
    );
    if (!confirmed) return;
    try {
      await FileSystemService.deleteFile(node.path);
      Workspace.closeTabsInPath(node.path);
      await ProjectManager.refreshProject();
    } catch (err: any) {
      DialogService.alert(`삭제 오류: ${err.message || err}`, "삭제 오류");
    }
  };

  /* ── Rename ── */
  const startRename = (node: FileNode) => {
    setContextMenu(null);
    setRenameTarget(node);
    setRenameName(node.name);
  };

  const submitRename = async () => {
    if (!renameTarget || !renameName.trim() || renameName === renameTarget.name) {
      setRenameTarget(null);
      return;
    }
    const parentDir = renameTarget.path.replace(/[\\/][^\\/]+$/, "");
    const newPath = `${parentDir}/${renameName.trim()}`;
    try {
      const tab = Workspace.getTab(renameTarget.path);
      const isDirty = tab?.isDirty;
      const dirtyContent = tab?.content;

      await FileSystemService.renameFile(renameTarget.path, newPath);
      
      if (renameTarget.is_dir) {
        Workspace.remapTabPaths(renameTarget.path, newPath);
      } else {
        Workspace.closeTab(renameTarget.path);
        const content = await FileSystemService.readFile(newPath);
        Workspace.openFile(newPath, content);
        if (isDirty && dirtyContent) {
           Workspace.updateTabContent(newPath, dirtyContent);
        }
      }
      await ProjectManager.refreshProject();
    } catch (err: any) {
      DialogService.alert(`이름 변경 오류: ${err.message || err}`, "이름 변경 오류");
    }
    setRenameTarget(null);
  };

  /* ── Copy path ── */
  const copyPath = (node: FileNode) => {
    setContextMenu(null);
    navigator.clipboard.writeText(node.path).catch(() => {});
  };

  /* ── Context menu trigger ── */
  const handleContextMenu = (e: React.MouseEvent, node: FileNode) => {
    e.preventDefault();
    e.stopPropagation();
    setContextMenu({ x: e.clientX, y: e.clientY, node });
  };

  const handleEmptyContextMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    if (tree) {
      setContextMenu({ x: e.clientX, y: e.clientY, node: tree });
    }
  };

  /* ── Clipboard ── */
  const handleCopy = (node: FileNode) => {
    setClipboard({ path: node.path, is_dir: node.is_dir, action: 'copy' });
    setContextMenu(null);
  };

  const handleCut = (node: FileNode) => {
    setClipboard({ path: node.path, is_dir: node.is_dir, action: 'cut' });
    setContextMenu(null);
  };

  const handlePaste = async (targetNode: FileNode) => {
    setContextMenu(null);
    if (!clipboard) return;
    const targetDir = targetNode.is_dir ? targetNode.path : targetNode.path.replace(/[\\/][^\\/]+$/, "");
    
    let fileName = clipboard.path.split(/[\\/]/).pop() || 'copy';
    let newPath = `${targetDir}/${fileName}`;

    const pathExists = async (p: string): Promise<boolean> => {
      try {
        await FileSystemService.readFile(p);
        return true;
      } catch {
        try {
          await FileSystemService.listDirectory(p);
          return true;
        } catch {
          return false;
        }
      }
    };

    const uniqueCopyPath = async (dir: string, name: string): Promise<string> => {
      const dot = name.lastIndexOf('.');
      const stem = dot > 0 ? name.slice(0, dot) : name;
      const ext = dot > 0 ? name.slice(dot) : '';
      let candidate = `${dir}/${stem}_copy${ext}`;
      let n = 2;
      while (await pathExists(candidate)) {
        candidate = `${dir}/${stem}_copy${n}${ext}`;
        n++;
      }
      return candidate;
    };
    
    try {
      if (await pathExists(newPath)) {
        const overwrite = await DialogService.confirm(
          `같은 이름의 항목이 이미 있습니다:\n${fileName}\n\n덮어쓰시겠습니까? (취소 시 복사본 이름으로 저장)`,
          "파일 충돌"
        );
        if (!overwrite) {
          newPath = await uniqueCopyPath(targetDir, fileName);
        }
      }

      if (clipboard.action === 'cut') {
        await FileSystemService.moveFile(clipboard.path, newPath);
        Workspace.remapTabPaths(clipboard.path, newPath);
        setClipboard(null);
      } else {
        if (clipboard.is_dir) {
          DialogService.alert("폴더 복사는 아직 지원되지 않습니다.", "지원 안됨");
          return;
        } else {
          const content = await FileSystemService.readFile(clipboard.path);
          await FileSystemService.writeFile(newPath, content);
        }
      }
      await ProjectManager.refreshProject();
    } catch (err: any) {
      DialogService.alert(`붙여넣기 오류: ${err.message || err}`, "오류");
    }
  };

  /* ── Search result list ── */
  const searchResults = useMemo(() => {
    if (!tree || !searchQuery.trim()) return [];
    const q = searchQuery.toLowerCase();
    return flattenTree(tree).filter((n) =>
      n.name.toLowerCase().includes(q)
    );
  }, [tree, searchQuery]);

  /* ════════════════════════════════════════
     Empty state
  ═══════════════════════════════════════*/
  if (!tree) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center gap-3 select-none px-4 py-8">
        <div className="w-10 h-10 rounded-xl bg-zinc-100 dark:bg-zinc-800/60 flex items-center justify-center">
          <FolderInput size={20} className="text-zinc-400 dark:text-zinc-500" />
        </div>
        <p className="text-[11.5px] text-zinc-400 dark:text-zinc-500 text-center leading-relaxed">
          폴더를 열어 파일을 탐색하세요.
        </p>
      </div>
    );
  }

  /* ════════════════════════════════════════
     Node renderer
  ═══════════════════════════════════════*/
  const renderNode = (node: FileNode, depth: number = 0): React.ReactNode => {
    const isExpanded = expandedDirs[node.path];
    const isDir = node.is_dir;
    const isActive = !isDir && activeTabPath?.replace(/\\/g, '/').toLowerCase() === node.path.replace(/\\/g, '/').toLowerCase();
    const isDirty = dirtyPaths.has(node.path);
    const isRenaming = renameTarget?.path === node.path;

    const sorted = isDir && node.children ? sortedChildren(node.children) : [];

    return (
      <div key={node.path} className="select-none">
        {/* ── Node row ── */}
        <div
          onContextMenu={(e) => handleContextMenu(e, node)}
          onClick={() =>
            isDir ? toggleExpand(node.path) : handleFileClick(node.path)
          }
          onDoubleClick={() => !isDir && startRename(node)}
          onKeyDown={(e) => {
            if (e.key === "F2") {
              e.preventDefault();
              startRename(node);
            }
          }}
          tabIndex={0}
          style={{ paddingLeft: `${depth * 12 + 4}px` }}
          className={`group relative h-[26px] flex items-center gap-1.5 pr-1.5 pl-2 rounded-sm text-[12.5px] transition-colors cursor-default outline-none
            focus-visible:ring-1 focus-visible:ring-blue-400/50
            ${
              isActive
                ? "bg-blue-50 dark:bg-blue-500/10 text-blue-700 dark:text-blue-300"
                : "text-zinc-600 dark:text-zinc-400 hover:bg-zinc-100 dark:hover:bg-zinc-800/50"
            }`}
        >
          {/* Chevron for dirs */}
          {isDir ? (
            <span className="shrink-0 text-zinc-400 dark:text-zinc-600 w-3.5 flex items-center justify-center">
              {isExpanded ? (
                <ChevronDown size={12} />
              ) : (
                <ChevronRight size={12} />
              )}
            </span>
          ) : (
            <span className="w-3.5 shrink-0" />
          )}

          {/* Icon */}
          {isDir ? (
            <span className={`shrink-0 ${isExpanded ? "text-amber-400" : "text-zinc-400 dark:text-zinc-500"}`}>
              {isExpanded ? <FolderOpen size={14} /> : <Folder size={14} />}
            </span>
          ) : (
            <FileBadge name={node.name} />
          )}

          {/* Name or rename input */}
          {isRenaming ? (
            <input
              ref={renameInputRef}
              type="text"
              value={renameName}
              onChange={(e) => setRenameName(e.target.value)}
              onBlur={submitRename}
              onKeyDown={(e) => {
                if (e.key === "Enter") { e.preventDefault(); submitRename(); }
                if (e.key === "Escape") setRenameTarget(null);
                e.stopPropagation();
              }}
              onClick={(e) => e.stopPropagation()}
              className="flex-1 min-w-0 bg-white dark:bg-zinc-900 border border-blue-400 dark:border-blue-500 rounded px-1 py-0 text-[12px] outline-none text-zinc-900 dark:text-zinc-100 h-5"
            />
          ) : (
            <span className={`truncate flex-1 font-${isDir ? "medium" : "normal"}`}>
              {node.name}
            </span>
          )}

          {/* Dirty indicator */}
          {isDirty && !isRenaming && (
            <span
              className="shrink-0 w-1.5 h-1.5 rounded-full bg-amber-400 dark:bg-amber-300"
              title="저장되지 않은 변경사항"
            />
          )}

          {/* Hover action buttons */}
          {!isRenaming && (
            <div className="hidden group-hover:flex items-center gap-0.5 ml-auto">
              {isDir && (
                <>
                  <button
                    onClick={(e) => {
                      e.stopPropagation();
                      setCreateInput({ parentPath: node.path, type: "file" });
                      setExpandedDirs((prev) => ({ ...prev, [node.path]: true }));
                    }}
                    className="p-0.5 rounded hover:bg-zinc-200 dark:hover:bg-zinc-700 text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200 transition-colors"
                    title="새 파일"
                  >
                    <Plus size={11} />
                  </button>
                  <button
                    onClick={(e) => {
                      e.stopPropagation();
                      setCreateInput({ parentPath: node.path, type: "dir" });
                      setExpandedDirs((prev) => ({ ...prev, [node.path]: true }));
                    }}
                    className="p-0.5 rounded hover:bg-zinc-200 dark:hover:bg-zinc-700 text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200 transition-colors"
                    title="새 폴더"
                  >
                    <FolderPlus size={11} />
                  </button>
                </>
              )}
              <button
                onClick={(e) => { e.stopPropagation(); startRename(node); }}
                className="p-0.5 rounded hover:bg-zinc-200 dark:hover:bg-zinc-700 text-zinc-400 hover:text-zinc-600 dark:hover:text-zinc-300 transition-colors"
                title="이름 변경 (F2)"
              >
                <Pencil size={10} />
              </button>
              <button
                onClick={(e) => { e.stopPropagation(); handleDelete(node); }}
                className="p-0.5 rounded hover:bg-red-50 dark:hover:bg-red-950/30 text-zinc-400 hover:text-red-600 dark:hover:text-red-400 transition-colors"
                title="삭제"
              >
                <Trash2 size={10} />
              </button>
            </div>
          )}
        </div>

        {/* Creation input row */}
        {createInput && createInput.parentPath === node.path && (
          <form
            onSubmit={handleCreateSubmit}
            style={{ paddingLeft: `${(depth + 1) * 12 + 20}px` }}
            className="flex items-center gap-1.5 py-0.5 pr-2"
          >
            {createInput.type === "file" ? (
              <FileBadge name="file.txt" />
            ) : (
              <Folder size={13} className="text-zinc-400 shrink-0" />
            )}
            <input
              autoFocus
              type="text"
              value={inputName}
              onChange={(e) => setInputName(e.target.value)}
              onBlur={() => { setCreateInput(null); setInputName(""); }}
              onKeyDown={(e) => {
                if (e.key === "Escape") { setCreateInput(null); setInputName(""); }
              }}
              placeholder={createInput.type === "file" ? "파일명.txt" : "폴더명"}
              className="h-5 flex-1 bg-white dark:bg-zinc-900 border border-blue-400 dark:border-blue-500 rounded px-1.5 text-[11.5px] outline-none text-zinc-900 dark:text-zinc-100"
            />
          </form>
        )}

        {/* Children */}
        {isDir && isExpanded && sorted.length > 0 && (
          <div>
            {sorted.map((child) => renderNode(child, depth + 1))}
          </div>
        )}

        {/* Empty dir indicator */}
        {isDir && isExpanded && sorted.length === 0 && (
          <div
            style={{ paddingLeft: `${(depth + 1) * 12 + 20}px` }}
            className="h-6 flex items-center text-[11px] text-zinc-300 dark:text-zinc-600 italic select-none"
          >
            비어 있음
          </div>
        )}
      </div>
    );
  };

  /* ════════════════════════════════════════
     Root-level creation form
  ═══════════════════════════════════════*/
  const rootCreationForm = createInput && createInput.parentPath === tree.path && (
    <form
      onSubmit={handleCreateSubmit}
      className="flex items-center gap-1.5 py-1 px-2 mx-1"
    >
      {createInput.type === "file" ? (
        <FileBadge name="file.txt" />
      ) : (
        <Folder size={12} className="text-zinc-400 shrink-0" />
      )}
      <input
        autoFocus
        type="text"
        value={inputName}
        onChange={(e) => setInputName(e.target.value)}
        onBlur={() => { setCreateInput(null); setInputName(""); }}
        onKeyDown={(e) => {
          if (e.key === "Escape") { setCreateInput(null); setInputName(""); }
        }}
        placeholder={createInput.type === "file" ? "파일명.txt" : "폴더명"}
        className="h-5 flex-1 bg-white dark:bg-zinc-900 border border-blue-400 dark:border-blue-500 rounded px-1.5 text-[11.5px] outline-none text-zinc-900 dark:text-zinc-100"
      />
    </form>
  );

  const sorted = tree.children ? sortedChildren(tree.children) : [];

  return (
    <div className="flex-1 flex flex-col overflow-hidden min-h-0">

      {/* ── Search bar ── */}
      {isSearchOpen && (
        <div className="shrink-0 px-2 pb-1.5">
          <div className="relative">
            <Search size={11} className="absolute left-2 top-1/2 -translate-y-1/2 text-zinc-400 pointer-events-none" />
            <input
              ref={searchInputRef}
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  setIsSearchOpen(false);
                  setSearchQuery("");
                }
              }}
              placeholder="파일 검색..."
              className="w-full h-6 bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 rounded pl-6 pr-6 text-[11.5px] outline-none focus:border-blue-400 dark:focus:border-blue-500 text-zinc-800 dark:text-zinc-200 placeholder:text-zinc-400"
            />
            {searchQuery && (
              <button
                onClick={() => setSearchQuery("")}
                className="absolute right-1.5 top-1/2 -translate-y-1/2 text-zinc-400 hover:text-zinc-600 dark:hover:text-zinc-200"
              >
                <X size={11} />
              </button>
            )}
          </div>
        </div>
      )}

      {/* ── Search results ── */}
      {isSearchOpen && searchQuery && (
        <div className="flex-1 overflow-y-auto px-1 flex flex-col gap-0.5">
          {searchResults.length === 0 ? (
            <div className="text-[11px] text-zinc-400 italic p-3 text-center">
              결과 없음
            </div>
          ) : (
            searchResults.map((node) => {
              const icon = getFileIcon(node.name);
              return (
                <div
                  key={node.path}
                  onClick={() => handleFileClick(node.path)}
                  className="flex items-center gap-2 h-7 px-2 rounded-sm cursor-default hover:bg-zinc-100 dark:hover:bg-zinc-800/50 text-zinc-600 dark:text-zinc-400"
                >
                  <span className={`text-[10px] font-bold ${icon.color} shrink-0`}>
                    {icon.label}
                  </span>
                  <span className="truncate text-[12px]">{node.name}</span>
                  <span className="ml-auto text-[9.5px] text-zinc-300 dark:text-zinc-600 truncate max-w-[80px]">
                    {node.path.replace(/.*[\\/]/, "")}
                  </span>
                </div>
              );
            })
          )}
        </div>
      )}

      {/* ── Normal file tree ── */}
      {!(isSearchOpen && searchQuery) && (
        <div 
          className="flex-1 overflow-y-auto px-1 flex flex-col gap-0"
          onContextMenu={handleEmptyContextMenu}
        >
          {rootCreationForm}
          {sorted.length > 0 ? (
            sorted.map((child) => renderNode(child, 0))
          ) : (
            <div className="text-[11.5px] text-zinc-400 dark:text-zinc-600 italic p-3 text-center">
              빈 폴더입니다. 파일을 생성해보세요.
            </div>
          )}
        </div>
      )}

      {/* ── Context Menu ── */}
      {contextMenu && (
        <div
          ref={contextMenuRef}
          style={{ top: contextMenu.y, left: contextMenu.x, zIndex: 9999 }}
          className="fixed min-w-[160px] bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 rounded-lg shadow-xl py-1 text-[12.5px] text-zinc-700 dark:text-zinc-300"
        >
          {contextMenu.node.is_dir && (
            <>
              <button
                onClick={() => {
                  setContextMenu(null);
                  setCreateInput({ parentPath: contextMenu.node.path, type: "file" });
                  setExpandedDirs((prev) => ({ ...prev, [contextMenu.node.path]: true }));
                }}
                className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-zinc-50 dark:hover:bg-zinc-800 text-left transition-colors"
              >
                <Plus size={12} className="text-zinc-400" />
                새 파일
              </button>
              <button
                onClick={() => {
                  setContextMenu(null);
                  setCreateInput({ parentPath: contextMenu.node.path, type: "dir" });
                  setExpandedDirs((prev) => ({ ...prev, [contextMenu.node.path]: true }));
                }}
                className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-zinc-50 dark:hover:bg-zinc-800 text-left transition-colors"
              >
                <FolderPlus size={12} className="text-zinc-400" />
                새 폴더
              </button>
              <div className="my-1 border-t border-zinc-100 dark:border-zinc-800" />
            </>
          )}
          {!contextMenu.node.is_dir && onAddToChatContext && (
            <>
              <button
                onClick={() => {
                  setContextMenu(null);
                  onAddToChatContext(contextMenu.node.path);
                }}
                className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-zinc-50 dark:hover:bg-zinc-800 text-left transition-colors font-medium text-blue-600 dark:text-blue-400"
              >
                채팅에 추가
              </button>
              <div className="my-1 border-t border-zinc-100 dark:border-zinc-800" />
            </>
          )}

          {/* COPY/CUT/PASTE */}
          <button
            onClick={() => handleCopy(contextMenu.node)}
            className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-zinc-50 dark:hover:bg-zinc-800 text-left transition-colors"
          >
            <Copy size={12} className="text-zinc-400" />
            복사
          </button>
          
          {contextMenu.node.path !== tree.path && (
            <button
              onClick={() => handleCut(contextMenu.node)}
              className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-zinc-50 dark:hover:bg-zinc-800 text-left transition-colors"
            >
              <svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="text-zinc-400"><circle cx="6" cy="6" r="3"></circle><circle cx="6" cy="18" r="3"></circle><line x1="20" y1="4" x2="8.12" y2="15.88"></line><line x1="14.47" y1="14.48" x2="20" y2="20"></line><line x1="8.12" y1="8.12" x2="12" y2="12"></line></svg>
              잘라내기
            </button>
          )}

          <button
            onClick={() => handlePaste(contextMenu.node)}
            disabled={!clipboard}
            className={`w-full flex items-center gap-2 px-3 py-1.5 text-left transition-colors ${clipboard ? 'hover:bg-zinc-50 dark:hover:bg-zinc-800' : 'opacity-50 cursor-not-allowed'}`}
          >
            <svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="text-zinc-400"><rect x="8" y="2" width="8" height="4" rx="1" ry="1"></rect><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"></path></svg>
            붙여넣기
          </button>
          <div className="my-1 border-t border-zinc-100 dark:border-zinc-800" />

          {contextMenu.node.path !== tree.path && (
            <button
              onClick={() => startRename(contextMenu.node)}
              className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-zinc-50 dark:hover:bg-zinc-800 text-left transition-colors"
            >
              <Pencil size={12} className="text-zinc-400" />
              이름 변경
            </button>
          )}
          
          <button
            onClick={() => copyPath(contextMenu.node)}
            className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-zinc-50 dark:hover:bg-zinc-800 text-left transition-colors"
          >
            <Copy size={12} className="text-zinc-400" />
            경로 복사
          </button>

          {contextMenu.node.path !== tree.path && (
            <>
              <div className="my-1 border-t border-zinc-100 dark:border-zinc-800" />
              <button
                onClick={() => handleDelete(contextMenu.node)}
                className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-red-50 dark:hover:bg-red-950/30 text-red-600 dark:text-red-400 text-left transition-colors"
              >
                <Trash2 size={12} />
                삭제
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
};

/* ───────────────────────────────────────────────
   Explorer Header (toolbar) – exported separately
   so App.tsx can compose it with sidebar controls
─────────────────────────────────────────────────*/
interface ExplorerHeaderProps {
  isSearchOpen: boolean;
  onToggleSearch: () => void;
  onCollapseAll: () => void;
  onNewFile: () => void;
  onNewFolder: () => void;
  onRefresh: () => void;
}

export const ExplorerHeader: React.FC<ExplorerHeaderProps> = ({
  isSearchOpen,
  onToggleSearch,
  onCollapseAll,
  onNewFile,
  onNewFolder,
  onRefresh,
}) => {
  const buildLabel = (() => {
    try {
      const d = new Date(__BUILD_TIME__);
      const date = d.toLocaleString("ko-KR", {
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      });
      return `v${__APP_VERSION__} · ${date}`;
    } catch {
      return `v${__APP_VERSION__}`;
    }
  })();

  return (
  <div className="flex items-center justify-between px-2.5 py-1 shrink-0 select-none">
    <div className="flex flex-col min-w-0">
      <span className="text-[10.5px] font-semibold text-zinc-400 dark:text-zinc-500 tracking-widest uppercase">
        탐색기
      </span>
      <span className="text-[8.5px] text-zinc-300 dark:text-zinc-600 font-mono truncate" title={buildLabel}>
        {buildLabel}
      </span>
    </div>
    <div className="flex items-center gap-0.5">
      <IconBtn onClick={onToggleSearch} title="파일 검색 (Ctrl+F)" active={isSearchOpen}>
        <Search size={12} />
      </IconBtn>
      <IconBtn onClick={onNewFile} title="새 파일">
        <Plus size={12} />
      </IconBtn>
      <IconBtn onClick={onNewFolder} title="새 폴더">
        <FolderPlus size={12} />
      </IconBtn>
      <IconBtn onClick={onCollapseAll} title="모두 접기">
        <ChevronsUpDown size={12} />
      </IconBtn>
      <IconBtn onClick={onRefresh} title="새로고침">
        <RotateCcw size={12} />
      </IconBtn>
    </div>
  </div>
  );
};

const IconBtn: React.FC<{
  onClick: () => void;
  title: string;
  active?: boolean;
  children: React.ReactNode;
}> = ({ onClick, title, active, children }) => (
  <button
    onClick={onClick}
    title={title}
    className={`p-1 rounded transition-colors
      ${active
        ? "bg-zinc-200 dark:bg-zinc-700 text-zinc-700 dark:text-zinc-200"
        : "text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800"
      }`}
  >
    {children}
  </button>
);
