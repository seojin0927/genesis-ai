import React, { useState, useEffect, useRef, useMemo } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { Search, FileText, Settings, Eye, Moon, Sun, Cpu, CheckCircle } from "lucide-react";
import { Workspace } from "../services/project/workspace";
import { FileSystemService, FileNode } from "../services/filesystem/fileSystemService";
import { ProjectManager } from "../services/project/projectManager";
import { ProjectIndexer } from "../services/project/projectIndexer";
import { getFileIcon } from "../utils/fileIcons";
import { LLMProviderService, PROVIDER_META } from "../services/llmProviderService";
import { McpConfigService } from "../services/mcpConfigService";
import { ToolRegistry } from "../services/agent/toolRegistry";

interface CommandPaletteProps {
  fileTree: FileNode | null;
  projectRoot: string;
  theme: "dark" | "light";
  onToggleTheme: () => void;
  selectedModelId: string;
  onSelectModel: (id: string) => void;
  sidebarCollapsed: boolean;
  onToggleSidebar: () => void;
  autoApprove: boolean;
  onToggleAutoApprove: () => void;
  onCollapseExplorer: () => void;
}

interface CommandItem {
  id: string;
  title: string;
  subtitle: string;
  icon: React.ReactNode;
  action: () => void;
}

export const CommandPalette: React.FC<CommandPaletteProps> = ({
  fileTree,
  projectRoot,
  theme,
  onToggleTheme,
  selectedModelId,
  onSelectModel,
  sidebarCollapsed,
  onToggleSidebar,
  autoApprove,
  onToggleAutoApprove,
  onCollapseExplorer,
}) => {
  const [isOpen, setIsOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [selectedIndex, setSelectedIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const resultsContainerRef = useRef<HTMLDivElement>(null);

  // Toggle Command Palette on Ctrl+P or Ctrl+Shift+P
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === "p") {
        e.preventDefault();
        setIsOpen((prev) => !prev);
        setQuery("");
        setSelectedIndex(0);
      } else if (e.key === "Escape" && isOpen) {
        e.preventDefault();
        setIsOpen(false);
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isOpen]);

  // Focus input on open
  useEffect(() => {
    if (isOpen) {
      setTimeout(() => inputRef.current?.focus(), 50);
    }
  }, [isOpen]);

  // Flatten the file tree for search
  const allFiles = useMemo(() => {
    if (!fileTree) return [];
    const files: { name: string; path: string; relPath: string }[] = [];

    const traverse = (node: FileNode) => {
      if (!node.is_dir) {
        // Compute relative path for clean display
        let relPath = node.path;
        if (projectRoot) {
          const normalizedRoot = projectRoot.replace(/\\/g, "/");
          const normalizedPath = node.path.replace(/\\/g, "/");
          if (normalizedPath.startsWith(normalizedRoot)) {
            relPath = normalizedPath.slice(normalizedRoot.length).replace(/^\//, "");
          }
        }
        files.push({
          name: node.name,
          path: node.path,
          relPath,
        });
      } else if (node.children) {
        node.children.forEach(traverse);
      }
    };

    traverse(fileTree);
    return files;
  }, [fileTree, projectRoot]);

  // Static list of commands in command mode (starts with >)
  const commands = useMemo<CommandItem[]>(() => {
    const cfg = LLMProviderService.getConfig();
    const meta = PROVIDER_META[cfg.providerType];
    const modelCmds: CommandItem[] = (meta.suggestedModels || []).slice(0, 6).map((m) => ({
      id: `select-model-${m}`,
      title: `모델 변경: ${m}`,
      subtitle: `${meta.label} · 에이전트/인라인/터미널 공통`,
      icon: (
        <Cpu
          size={14}
          className={selectedModelId === m ? "text-emerald-500" : "text-zinc-400"}
        />
      ),
      action: () => onSelectModel(m),
    }));

    return [
      {
        id: "toggle-theme",
        title: "테마 전환 (Toggle Theme)",
        subtitle: `현재: ${theme === "dark" ? "다크 모드" : "라이트 모드"}`,
        icon: theme === "dark" ? <Sun size={14} className="text-amber-500" /> : <Moon size={14} className="text-indigo-500" />,
        action: () => onToggleTheme(),
      },
      ...modelCmds,
      {
        id: "reload-mcp",
        title: "MCP 도구 다시 로드",
        subtitle: "localStorage genesis-mcp-config JSON에서 외부 도구 등록",
        icon: <Settings size={14} className="text-zinc-400" />,
        action: () => {
          ToolRegistry.initializeDefaults();
          McpConfigService.loadFromLocalStorage();
        },
      },
      {
        id: "toggle-sidebar",
        title: "사이드바 열기/닫기 (Toggle Left Sidebar)",
        subtitle: `현재: ${sidebarCollapsed ? "닫힘" : "열림"}`,
        icon: <Eye size={14} className="text-zinc-400" />,
        action: () => onToggleSidebar(),
      },
      {
        id: "toggle-auto-approve",
        title: "자동 승인 토글 (Toggle Auto-Approve)",
        subtitle: `현재: ${autoApprove ? "활성화" : "비활성화"}`,
        icon: <Settings size={14} className={autoApprove ? "text-emerald-500" : "text-zinc-400"} />,
        action: () => onToggleAutoApprove(),
      },
      {
        id: "collapse-explorer",
        title: "탐색기 모든 폴더 접기 (Collapse Explorer)",
        subtitle: "파일 트리 펼침 상태 초기화",
        icon: <Settings size={14} className="text-zinc-400" />,
        action: () => onCollapseExplorer(),
      },
      {
        id: "re-index-project",
        title: "프로젝트 코드 인덱싱 수행 (Run Project Indexing)",
        subtitle: "코드 기호 및 심볼 다시 스캔",
        icon: <CheckCircle size={14} className="text-blue-500 animate-pulse" />,
        action: () => {
          if (fileTree) {
            ProjectIndexer.indexProject(fileTree);
          }
        },
      },
      {
        id: "refresh-project",
        title: "프로젝트 새로고침 (Refresh Project File Tree)",
        subtitle: "로컬 디렉토리 변경사항 동기화",
        icon: <Settings size={14} className="text-zinc-400" />,
        action: () => ProjectManager.refreshProject(),
      },
    ];
  }, [theme, selectedModelId, sidebarCollapsed, autoApprove, fileTree, onToggleTheme, onSelectModel, onToggleSidebar, onToggleAutoApprove, onCollapseExplorer]);

  const isCommandMode = query.startsWith(">");

  // Filtered results
  const filteredResults = useMemo(() => {
    if (isCommandMode) {
      const searchCmd = query.slice(1).trim().toLowerCase();
      if (!searchCmd) return commands;
      return commands.filter(
        (cmd) =>
          cmd.title.toLowerCase().includes(searchCmd) ||
          cmd.subtitle.toLowerCase().includes(searchCmd)
      );
    } else {
      const q = query.trim().toLowerCase();
      if (!q) return allFiles.slice(0, 10); // Return first 10 files if empty

      // Score files based on query matches
      return allFiles
        .map((file) => {
          const nameLower = file.name.toLowerCase();
          const pathLower = file.relPath.toLowerCase();

          let score = 0;
          if (nameLower === q) score = 100;
          else if (nameLower.startsWith(q)) score = 80;
          else if (nameLower.includes(q)) score = 50;
          else if (pathLower.includes(q)) score = 20;

          return { ...file, score };
        })
        .filter((file) => file.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, 15); // Cap at 15 items for layout
    }
  }, [query, isCommandMode, allFiles, commands]);

  // Adjust scroll position to keep selected item in view
  useEffect(() => {
    const activeEl = resultsContainerRef.current?.children[selectedIndex] as HTMLElement;
    if (activeEl) {
      const container = resultsContainerRef.current!;
      const itemTop = activeEl.offsetTop;
      const itemBottom = itemTop + activeEl.offsetHeight;
      const containerTop = container.scrollTop;
      const containerBottom = containerTop + container.clientHeight;

      if (itemTop < containerTop) {
        container.scrollTop = itemTop;
      } else if (itemBottom > containerBottom) {
        container.scrollTop = itemBottom - container.clientHeight;
      }
    }
  }, [selectedIndex]);

  // Reset selected index when query changes
  useEffect(() => {
    setSelectedIndex(0);
  }, [query]);

  const handleSelect = async (index: number) => {
    const item = filteredResults[index];
    if (!item) return;

    if (isCommandMode) {
      const cmd = item as CommandItem;
      cmd.action();
    } else {
      const file = item as typeof allFiles[0];
      try {
        const existing = Workspace.getTab(file.path);
        if (existing) {
          Workspace.setActiveTab(existing.path);
        } else {
          const content = await FileSystemService.readFile(file.path);
          Workspace.openFile(file.path, content);
        }
      } catch (err) {
        console.error("Failed to open file from palette:", err);
      }
    }
    setIsOpen(false);
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setSelectedIndex((prev) => (prev + 1) % filteredResults.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setSelectedIndex((prev) => (prev - 1 + filteredResults.length) % filteredResults.length);
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (filteredResults.length > 0) {
        handleSelect(selectedIndex);
      }
    }
  };

  return (
    <AnimatePresence>
      {isOpen && (
        <div className="fixed inset-0 z-[9990] flex justify-center items-start pt-[12vh]">
          {/* Backdrop overlay */}
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.12 }}
            className="absolute inset-0 bg-zinc-950/20 dark:bg-black/55 backdrop-blur-[1px]"
            onClick={() => setIsOpen(false)}
          />

          {/* Palette Box */}
          <motion.div
            initial={{ opacity: 0, y: -20, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: -20, scale: 0.98 }}
            transition={{ duration: 0.15, ease: "easeOut" }}
            className="relative w-full max-w-[540px] mx-4 bg-white/95 dark:bg-zinc-900/95 border border-zinc-200 dark:border-zinc-800 rounded-xl shadow-2xl overflow-hidden flex flex-col z-10"
          >
            {/* Input Bar */}
            <div className="flex items-center px-3 border-b border-zinc-200 dark:border-zinc-800 h-11 shrink-0">
              <Search size={15} className="text-zinc-400 mr-2.5 shrink-0" />
              <input
                ref={inputRef}
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={handleKeyDown}
                placeholder={isCommandMode ? "명령어 입력..." : "파일 검색 (명령어는 '>' 입력)..."}
                className="flex-1 bg-transparent border-none text-[12.5px] outline-none text-zinc-900 dark:text-zinc-150 placeholder:text-zinc-400"
              />
              <span className="text-[9px] font-mono px-1.5 py-0.5 rounded bg-zinc-100 dark:bg-zinc-800 text-zinc-450 border border-zinc-200/20">
                ESC
              </span>
            </div>

            {/* Results List */}
            <div
              ref={resultsContainerRef}
              className="flex-1 max-h-[300px] overflow-y-auto p-1.5"
            >
              {filteredResults.length === 0 ? (
                <div className="text-zinc-450 text-[11.5px] italic text-center py-6 select-none">
                  {isCommandMode ? "일치하는 명령어가 없습니다." : "일치하는 파일이 없습니다."}
                </div>
              ) : (
                filteredResults.map((item, idx) => {
                  const isSelected = idx === selectedIndex;
                  if (isCommandMode) {
                    const cmd = item as CommandItem;
                    return (
                      <div
                        key={cmd.id}
                        onClick={() => handleSelect(idx)}
                        onMouseEnter={() => setSelectedIndex(idx)}
                        className={`flex items-center gap-3 px-3 py-2.5 rounded-lg cursor-default transition-all select-none
                          ${isSelected ? "bg-blue-500 text-white" : "text-zinc-700 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800/60"}`}
                      >
                        <span className={`shrink-0 ${isSelected ? "text-white" : "text-zinc-400"}`}>
                          {cmd.icon}
                        </span>
                        <div className="flex flex-col min-w-0">
                          <span className="text-[12px] font-medium leading-none">{cmd.title}</span>
                          <span className={`text-[10px] mt-1 leading-none ${isSelected ? "text-white/80" : "text-zinc-400 dark:text-zinc-500"}`}>
                            {cmd.subtitle}
                          </span>
                        </div>
                      </div>
                    );
                  } else {
                    const file = item as typeof allFiles[0];
                    const iconInfo = getFileIcon(file.name);
                    const isSelected = idx === selectedIndex;
                    return (
                      <div
                        key={file.path}
                        onClick={() => handleSelect(idx)}
                        onMouseEnter={() => setSelectedIndex(idx)}
                        className={`flex items-center gap-3 px-3 py-2 rounded-lg cursor-default transition-all select-none
                          ${isSelected ? "bg-blue-500 text-white" : "text-zinc-700 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800/60"}`}
                      >
                        {/* File Badge */}
                        <span
                          className={`shrink-0 inline-flex items-center justify-center rounded text-[7px] font-bold px-0.5 py-0.5 min-w-[18px] text-center uppercase select-none
                            ${isSelected ? "bg-white/20 text-white" : `${iconInfo.bgColor} ${iconInfo.color}`}`}
                        >
                          {iconInfo.label}
                        </span>
                        <div className="flex flex-col min-w-0 flex-1">
                          <span className="text-[12px] font-normal truncate leading-none">{file.name}</span>
                          <span className={`text-[9.5px] mt-0.5 truncate leading-none ${isSelected ? "text-white/80" : "text-zinc-400 dark:text-zinc-500"}`}>
                            {file.relPath}
                          </span>
                        </div>
                        <FileText size={11} className={`shrink-0 opacity-60 ${isSelected ? "text-white" : "text-zinc-400"}`} />
                      </div>
                    );
                  }
                })
              )}
            </div>
          </motion.div>
        </div>
      )}
    </AnimatePresence>
  );
};
