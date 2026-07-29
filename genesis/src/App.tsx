import { useState, useEffect, useRef, useCallback } from "react";
import { Titlebar } from "./components/Titlebar";
import "./App.css";

// Services
import { ProjectManager } from "./services/project/projectManager";
import { ProjectIndexer } from "./services/project/projectIndexer";
import { Workspace } from "./services/project/workspace";
import { FileNode, FileSystemService } from "./services/filesystem/fileSystemService";
import { PathResolver } from "./services/filesystem/pathResolver";
import { AIAgent } from "./services/agent/agent";
import { collectFilePreviewDiscardPaths } from "./services/agent/filePreviewDiscard";
import { ApprovalManager, PendingPatch } from "./services/agent/approvalManager";
import { RunTransaction } from "./services/agent/runTransaction";
import { ToolRegistry } from "./services/agent/toolRegistry";
import { WorkspaceStateMachine } from "./services/agent/workspaceState";
import { DialogueMemory } from "./services/agent/dialogueMemory";
import { PersistentAgentMemory } from "./services/agent/persistentMemory";
import { DialogService } from "./services/dialogService";
import { CustomDialog } from "./components/CustomDialog";
import { CommandPalette } from "./components/CommandPalette";
import { LLMProviderSettings } from "./components/LLMProviderSettings";
import { LLMProviderService } from "./services/llmProviderService";
import { AdapterService } from "./services/adapterService";
import { ChatSessionService } from "./services/chat/chatSessionService";
import { McpConfigService } from "./services/mcpConfigService";
import { BenchmarkAdapterBootstrap } from "./services/benchmark/benchmarkAdapter";
import { EngineStatusBar } from "./components/EngineStatusBar";
import { ComposerModelPicker } from "./components/chat/ComposerModelPicker";

// Components
import { ProjectExplorer, ExplorerHeader } from "./components/ProjectExplorer";
import { WorkspaceTabs } from "./components/WorkspaceTabs";
import { DiffViewer } from "./components/DiffViewer";
import { ComposerReviewPanel } from "./components/ComposerReviewPanel";
import { AgentActionReview } from "./components/AgentActionReview";
import { DiffEditor } from "./components/DiffEditor";
import { SessionManager } from "./services/agent/sessionManager";

import { SandboxPreview } from "./components/SandboxPreview";
import { SnapshotService, Snapshot } from "./services/project/snapshotService";
import { TerminalPanel } from "./components/terminal/TerminalPanel";
import { cleanSystemTags } from "./components/MarkdownLite";
import { CodeEditor, CodeEditorRef } from "./components/CodeEditor";
import { ModelSurgeryPanel } from "./components/ModelSurgeryPanel";

// Stores
import { useWorkspaceStore } from "./store/workspaceStore";
import { useAgentStore } from "./store/agentStore";
import { useUIStore } from "./store/uiStore";
import { useChatStore } from "./store/chatStore";
import { FileSystemWatcherService } from "./services/filesystem/fsWatcher";
import { StreamComposer } from "./services/stream/streamComposer";
import { shouldDiscardMutationPreview } from "./services/agent/mutationCandidateValidator";
import type { StreamBlockPatch } from "./services/stream/streamProtocol";

import { ChatThread } from "./components/chat/ChatThread";
import type { ChatMessage, ChatContextFile } from "./components/chat/chatTypes";
import { RunInspector } from "./components/agent/RunInspector";
export type { ChatContextFile };

import {
  AlertCircle,
  Square,
  ArrowUp,
  FileSpreadsheet,
  FolderOpen,
  ChevronDown,
  ChevronRight,
  X,
  Search,
  Plus,
  MessageSquare,
  Pencil,
} from "lucide-react";

interface MentionResultItem {
  kind: "file" | "symbol";
  label: string;
  path: string;
  line?: number;
  type?: string;
}

const COMPOSER_LINE_PX = 20;
const COMPOSER_MAX_PX = 100;

/** Empty → fixed 1 line (ignore placeholder scrollHeight). Content → grow up to 100px. */
function resizeComposerTextarea(
  el: HTMLTextAreaElement | null,
  value?: string
) {
  if (!el) return;
  const text = value !== undefined ? value : el.value;
  if (!text.trim()) {
    el.style.height = `${COMPOSER_LINE_PX}px`;
    el.style.overflowY = "hidden";
    return;
  }
  el.style.height = "0px";
  const measured = el.scrollHeight;
  const next = Math.min(Math.max(measured, COMPOSER_LINE_PX), COMPOSER_MAX_PX);
  el.style.height = `${next}px`;
  el.style.overflowY = measured > COMPOSER_MAX_PX ? "auto" : "hidden";
}

const flattenFileTree = (node: FileNode, paths: string[] = []) => {
  if (node.is_dir && node.children) {
    node.children.forEach(c => flattenFileTree(c, paths));
  } else if (!node.is_dir) {
    paths.push(node.path);
  }
  return paths;
};

function App() {
  // --- Zustand Stores ---
  const theme = useUIStore(state => state.theme);
  const setTheme = useUIStore(state => state.setTheme);
  
  const prompt = useAgentStore(state => state.prompt);
  const setPrompt = useAgentStore(state => state.setPrompt);
  
  const isGenerating = useAgentStore(state => state.isRunning);
  const setIsGenerating = useAgentStore(state => state.setIsRunning);
  
  const status = useAgentStore(state => state.status);
  const setStatus = useAgentStore(state => state.setStatus);
  
  const autoApprove = useAgentStore(state => state.autoApprove);
  const setAutoApprove = useAgentStore(state => state.setAutoApprove);
  
  // UI Sandbox states
  const sandboxWidth = useUIStore(state => state.sandboxWidth);
  const setSandboxWidth = useUIStore(state => state.setSandboxWidth);
  const reviewingFilePath = useUIStore(state => state.reviewingFilePath);
  const setReviewingFilePath = useUIStore(state => state.setReviewingFilePath);
  const sandboxCollapsed = useUIStore(state => state.sandboxCollapsed);
  const setSandboxCollapsed = useUIStore(state => state.setSandboxCollapsed);

  const [previewRefreshToken, setPreviewRefreshToken] = useState(0);
  const [isSandboxResizing, setIsSandboxResizing] = useState<boolean>(false);
  const [lowerTab, setLowerTab] = useState<"terminal" | "timemachine" | "runinspector">("terminal");
  const sandboxResizeRef = useRef<boolean>(false);
  const sandboxStartXRef = useRef<number>(0);
  const sandboxStartWRef = useRef<number>(450);
  
  // Project & Workspace states
  const projectRoot = useWorkspaceStore(state => state.projectRoot);
  const fileTree = useWorkspaceStore(state => state.fileTree);
  const activeTabPath = useWorkspaceStore(state => state.activeTabPath);

  // Sidebar state
  const sidebarWidth = useUIStore(state => state.sidebarWidth);
  const setSidebarWidth = useUIStore(state => state.setSidebarWidth);
  const sidebarCollapsed = useUIStore(state => state.sidebarCollapsed);
  const setSidebarCollapsed = useUIStore(state => state.setSidebarCollapsed);
  const explorerSearchOpen = useUIStore(state => state.explorerSearchOpen);
  const setExplorerSearchOpen = useUIStore(state => state.setExplorerSearchOpen);
  const showRecentFolders = useUIStore(state => state.showRecentFolders);
  const setShowRecentFolders = useUIStore(state => state.setShowRecentFolders);

  const [isSidebarResizing, setIsSidebarResizing] = useState<boolean>(false);
  const [explorerCollapseTrigger, setExplorerCollapseTrigger] = useState<number>(0);
  const [explorerNewFileTrigger, setExplorerNewFileTrigger] = useState<number>(0);
  const [explorerNewFolderTrigger, setExplorerNewFolderTrigger] = useState<number>(0);
  const [recentFolders, setRecentFolders] = useState<string[]>([]);
  const sidebarResizeRef = useRef<boolean>(false);
  const sidebarStartXRef = useRef<number>(0);
  const sidebarStartWRef = useRef<number>(240);

  // Right sidebar (Agent logs) state
  const rightSidebarWidth = useUIStore(state => state.rightSidebarWidth);
  const setRightSidebarWidth = useUIStore(state => state.setRightSidebarWidth);
  
  const [isRightSidebarResizing, setIsRightSidebarResizing] = useState<boolean>(false);
  const rightSidebarResizeRef = useRef<boolean>(false);
  const rightSidebarStartXRef = useRef<number>(0);
  const rightSidebarStartWRef = useRef<number>(320);

  // Terminal height state
  const terminalHeight = useUIStore(state => state.terminalHeight);
  const setTerminalHeight = useUIStore(state => state.setTerminalHeight);
  
  const [isTerminalResizing, setIsTerminalResizing] = useState<boolean>(false);
  const terminalResizeRef = useRef<boolean>(false);
  const terminalStartYRef = useRef<number>(0);
  const terminalStartHRef = useRef<number>(340);
  const commitTransactionOnRunEndRef = useRef(false);
  const activeAgentRunIdRef = useRef<string | null>(null);
  
  // Diff Approval queue state
  const [pendingPatches, setPendingPatches] = useState<PendingPatch[]>([]);

  // Agent Telemetry state
  const [latestTelemetry, setLatestTelemetry] = useState<any | null>(null);

  // Chat message history + multi-thread persistence (A1)
  const messages = useChatStore(state => state.messages);
  const setMessages = useChatStore(state => state.setMessages);
  const patchAssistantMessage = useChatStore(state => state.patchAssistantMessage);
  const appendToolLog = useChatStore(state => state.appendToolLog);
  const chatThreads = useChatStore(state => state.chatThreads);
  const setChatThreads = useChatStore(state => state.setChatThreads);
  const showThreadList = useChatStore(state => state.showThreadList);
  const setShowThreadList = useChatStore(state => state.setShowThreadList);
  const editingThreadId = useChatStore(state => state.editingThreadId);
  const setEditingThreadId = useChatStore(state => state.setEditingThreadId);
  const editThreadTitle = useChatStore(state => state.editThreadTitle);
  const setEditThreadTitle = useChatStore(state => state.setEditThreadTitle);
  
  const chatHydratedRef = useRef(false);
  
  // Agent Instance (AI-11)
  const agentRef = useRef<AIAgent>(new AIAgent());
  const activeComposerRef = useRef<StreamComposer | null>(null);
  useEffect(() => {
    void BenchmarkAdapterBootstrap.startIfRequested(agentRef.current);
  }, []);
  
  // Chat Context Files (@ Mention)
  const [chatContextFiles, setChatContextFiles] = useState<ChatContextFile[]>([]);
  const [mentionQuery, setMentionQuery] = useState<string | null>(null);
  const [mentionIndex, setMentionIndex] = useState(-1);
  const [mentionResults, setMentionResults] = useState<MentionResultItem[]>([]);
  /** Per-message Reasoning expand (C4) — true=open, false=closed, undefined=default */
  const [reasoningOpen, setReasoningOpen] = useState<Record<string, boolean>>({});
  const [attachWarning, setAttachWarning] = useState<string | null>(null);
  
  const handleAddChatContext = (ctx: ChatContextFile) => {
    setChatContextFiles(prev => {
      if (ctx.type === 'file' && prev.some(p => p.type === 'file' && p.path === ctx.path)) return prev;
      return [...prev, ctx];
    });
  };

  const openContextFile = useCallback(async (path: string) => {
    try {
      const existing = Workspace.getTab(path);
      if (existing) {
        Workspace.setActiveTab(path);
        return;
      }
      const content = await FileSystemService.readFile(path);
      Workspace.openFile(path, content);
      Workspace.setActiveTab(path);
    } catch {
      Workspace.setActiveTab(path);
    }
  }, []);

  const handleChatOpenFile = useCallback(
    (path: string) => {
      void openContextFile(path);
    },
    [openContextFile]
  );

  const handleRemoveChatContext = (index: number) => {
    setChatContextFiles(prev => prev.filter((_, i) => i !== index));
  };

  const handlePromptChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const val = e.target.value;
    setPrompt(val);
    resizeComposerTextarea(e.target, val);

    const cursor = e.target.selectionStart;
    const beforeCursor = val.slice(0, cursor);
    const match = beforeCursor.match(/@([a-zA-Z0-9_.\-\/\\]*)$/);
    if (match) {
      setMentionQuery(match[1]);
      const q = match[1].toLowerCase();
      const symbols = ProjectIndexer.searchSymbols(match[1]).slice(0, 6).map((s) => ({
        kind: "symbol" as const,
        label: `${s.name} (${s.type})`,
        path: s.filePath,
        line: s.line,
        type: s.type,
      }));
      const files = fileTree
        ? flattenFileTree(fileTree)
            .filter((p) => p.toLowerCase().includes(q))
            .slice(0, 8)
            .map((p) => ({
              kind: "file" as const,
              label: p.split(/[/\\]/).pop() || p,
              path: p,
            }))
        : [];
      // Prefer symbols when query looks like an identifier
      const merged = [...symbols, ...files].slice(0, 12);
      setMentionResults(merged);
      setMentionIndex(0);
    } else {
      setMentionQuery(null);
    }
  };

  const handleSelectMention = async (item: MentionResultItem) => {
    if (!textareaRef.current) return;
    const path = item.path;
    const cursor = textareaRef.current.selectionStart;
    const val = prompt;
    const beforeCursor = val.slice(0, cursor);
    const afterCursor = val.slice(cursor);
    const match = beforeCursor.match(/@([a-zA-Z0-9_.\-\/\\]*)$/);
    if (match) {
      const newBefore = beforeCursor.slice(0, match.index);
      setPrompt(newBefore + afterCursor);
      
      try {
        const content = await FileSystemService.readFile(path);
        if (!content || !content.trim()) {
          setAttachWarning(`첨부 파일이 비어 있습니다: ${path.split(/[/\\]/).pop()}`);
        } else {
          setAttachWarning(null);
        }
        if (item.kind === "symbol" && item.line) {
          const lines = content.split("\n");
          const start = Math.max(1, item.line - 2);
          const end = Math.min(lines.length, item.line + 8);
          const snippet = lines.slice(start - 1, end).join("\n");
          handleAddChatContext({
            path,
            type: "selection",
            lines: [start, end],
            content: snippet,
          });
          await openContextFile(path);
        } else {
          handleAddChatContext({ path, type: "file", content });
        }
      } catch (err) {
        setAttachWarning(`파일을 읽지 못했습니다: ${path.split(/[/\\]/).pop()}`);
        handleAddChatContext({ path, type: "file", content: "" });
      }
      setMentionQuery(null);
      setTimeout(() => {
        textareaRef.current?.focus();
        textareaRef.current?.setSelectionRange(newBefore.length, newBefore.length);
      }, 0);
    }
  };

  const handlePromptKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (mentionQuery !== null && mentionResults.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setMentionIndex(prev => (prev + 1) % mentionResults.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setMentionIndex(prev => (prev - 1 + mentionResults.length) % mentionResults.length);
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        handleSelectMention(mentionResults[mentionIndex]);
        return;
      }
      if (e.key === "Escape") {
        setMentionQuery(null);
        return;
      }
    }

    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      handleGenerate();
    }
  };

  
  // Mirror of LLMProviderService.getConfig().model (SSOT = service)
  const [selectedModelId, setSelectedModelId] = useState<string>(
    () => LLMProviderService.getConfig().model || ""
  );
  const [isAtBottom, setIsAtBottom] = useState(true);
  const [copiedMessageId, setCopiedMessageId] = useState<string | null>(null);
  // Provider-ready state — refreshed after config changes
  const [providerReady, setProviderReady] = useState(() => LLMProviderService.isReady());
  const [snapshots, setSnapshots] = useState<Snapshot[]>([]);

  const chatEndRef = useRef<HTMLDivElement>(null);
  const chatScrollRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const recentDropdownRef = useRef<HTMLDivElement>(null);
  const chatThreadDropdownRef = useRef<HTMLDivElement>(null);
  const codeEditorRef = useRef<CodeEditorRef>(null);

  // ── 1. Initialization & Event Listeners ────────────────────────────────────
  useEffect(() => {
    if (projectRoot) {
      FileSystemWatcherService.startWatching(projectRoot);
      DialogueMemory.bindProject(projectRoot);
      const activeId = useChatStore.getState().chatThreads.activeThreadId;
      if (activeId) {
        void PersistentAgentMemory.loadDialogue(projectRoot, activeId);
      } else {
        DialogueMemory.clear();
      }
    }
    return () => {
      FileSystemWatcherService.stopWatching();
    };
  }, [projectRoot]);

  useEffect(() => {
    // Theme restore
    const saved = localStorage.getItem("genesis-theme") as "dark" | "light" | null;
    const t = saved || "dark";
    setTheme(t);
    document.documentElement.classList.toggle("dark", t === "dark");

    // Initialize LLM Provider Service (restores non-sensitive config from localStorage)
    LLMProviderService.initialize();
    ToolRegistry.initializeDefaults();
    McpConfigService.loadFromLocalStorage();
    WorkspaceStateMachine.loadStateFromLocal();
    setProviderReady(LLMProviderService.isReady());
    setSelectedModelId(LLMProviderService.getConfig().model);
    const unSubProvider = LLMProviderService.addChangeListener((cfg) => {
      setProviderReady(LLMProviderService.isReady());
      setSelectedModelId(cfg.model);
    });

    // Auto-connect Genesis Engine (ngrok) + mount default model on launch
    void LLMProviderService.bootstrapOnStartup().then(() => {
      setProviderReady(LLMProviderService.isReady());
    });

    // Initialize Auto-Approve state
    const savedAutoApprove = localStorage.getItem("genesis-auto-approve") === "true";
    setAutoApprove(savedAutoApprove);

    // Restore sidebar width
    const savedWidth = localStorage.getItem("genesis-sidebar-width");
    if (savedWidth) setSidebarWidth(Math.max(180, Math.min(480, parseInt(savedWidth, 10))));
    const savedCollapsed = localStorage.getItem("genesis-sidebar-collapsed") === "true";
    setSidebarCollapsed(savedCollapsed);

    // Restore right sidebar width
    const savedRightWidth = localStorage.getItem("genesis-right-sidebar-width");
    if (savedRightWidth) setRightSidebarWidth(Math.max(200, Math.min(600, parseInt(savedRightWidth, 10))));

    // Restore terminal height
    const savedTerminalHeight = localStorage.getItem("genesis-terminal-height");
    if (savedTerminalHeight) setTerminalHeight(Math.max(100, Math.min(600, parseInt(savedTerminalHeight, 10))));

    // Restore recent folders
    try {
      const savedRecent = JSON.parse(localStorage.getItem("genesis-recent-folders") || "[]");
      if (Array.isArray(savedRecent)) setRecentFolders(savedRecent.slice(0, 8));
    } catch {}

    // Initialize Project Manager (restores last project path)
    ProjectManager.initialize();



    // Listen to Approval Manager (File diff patches queue)
    const unSubApproval = ApprovalManager.addChangeListener((queue: PendingPatch[]) => {
      setPendingPatches([...queue]);
    });

    // Listen to Snapshots (Time Machine History) updates
    const unSubSnapshots = SnapshotService.addChangeListener((snaps) => {
      setSnapshots(snaps);
    });

    // Close open dropdowns when the user clicks elsewhere.
    const handleOutsideClick = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        recentDropdownRef.current &&
        !recentDropdownRef.current.contains(target)
      ) {
        setShowRecentFolders(false);
      }
      if (
        chatThreadDropdownRef.current &&
        !chatThreadDropdownRef.current.contains(target)
      ) {
        setShowThreadList(false);
        setEditingThreadId(null);
      }
    };
    document.addEventListener("mousedown", handleOutsideClick);

    return () => {
      unSubProvider();
      unSubApproval();
      unSubSnapshots();
      ProjectManager.stopWatcher();
      document.removeEventListener("mousedown", handleOutsideClick);
    };
  }, []);

  // React to fileTree changes to index project
  useEffect(() => {
    if (fileTree) {
      ProjectIndexer.indexProject(fileTree);
    }
  }, [fileTree]);

  // React to projectRoot changes to auto-open sandbox
  useEffect(() => {
    if (projectRoot) {
      void (async () => {
        try {
          const pkgPath = PathResolver.resolvePath("package.json", projectRoot);
          await FileSystemService.readFile(pkgPath);
          setSandboxCollapsed(false);
        } catch {
          /* no package.json */
        }
      })();
    }
  }, [projectRoot, setSandboxCollapsed]);

  // A1: Load chat threads when project root changes
  useEffect(() => {
    if (!projectRoot) {
      chatHydratedRef.current = false;
      setChatThreads(ChatSessionService.emptyStore());
      setMessages([]);
      return;
    }
    // Block persist until hydration finishes (next tick) to avoid stale-message pollution
    chatHydratedRef.current = false;
    const store = ChatSessionService.load(projectRoot);
    setChatThreads(store);
    setMessages((ChatSessionService.getActive(store).messages || []) as ChatMessage[]);
    DialogueMemory.bindProject(projectRoot);
    void PersistentAgentMemory.loadDialogue(projectRoot, store.activeThreadId);
    const t = window.setTimeout(() => {
      chatHydratedRef.current = true;
    }, 0);
    return () => window.clearTimeout(t);
  }, [projectRoot]);

  // A1: Persist messages into active thread
  useEffect(() => {
    if (!projectRoot || !chatHydratedRef.current) return;
    const prev = useChatStore.getState().chatThreads;
    const next = ChatSessionService.updateActiveMessages(prev, messages as any);
    const activeId = prev.activeThreadId;
    const prevActive = prev.threads.find((t: { id: string }) => t.id === activeId);
    const nextActive = next.threads.find((t: { id: string }) => t.id === activeId);
    if (
      prevActive &&
      nextActive &&
      prevActive.messages === nextActive.messages &&
      prevActive.title === nextActive.title
    ) {
      return;
    }
    setChatThreads(next);
  }, [messages, projectRoot]);

  useEffect(() => {
    if (!projectRoot || !chatHydratedRef.current) return;
    // Skip thrashing localStorage during streaming; flush when generation ends
    if (isGenerating) return;
    const t = setTimeout(() => ChatSessionService.save(projectRoot, chatThreads), 2000);
    return () => clearTimeout(t);
  }, [chatThreads, projectRoot, isGenerating]);

  const handleNewChatThread = () => {
    const next = ChatSessionService.createThread(chatThreads);
    setChatThreads(next);
    setMessages([]);
    ChatSessionService.save(projectRoot, next);
    setShowThreadList(false);
    DialogueMemory.clear();
    // Clears this thread's (empty) CP entry; also migrates away unscoped legacy CP.
    if (projectRoot) {
      void PersistentAgentMemory.clearCheckpoint(projectRoot, next.activeThreadId);
    }
    void PersistentAgentMemory.loadDialogue(projectRoot, next.activeThreadId);
  };

  const handleSwitchThread = (threadId: string) => {
    const next = ChatSessionService.setActive(chatThreads, threadId);
    setChatThreads(next);
    setMessages(ChatSessionService.getActive(next).messages as ChatMessage[]);
    ChatSessionService.save(projectRoot, next);
    setShowThreadList(false);
    DialogueMemory.clear();
    void PersistentAgentMemory.loadDialogue(projectRoot, threadId);
  };

  const handleDeleteThread = (threadId: string) => {
    const next = ChatSessionService.deleteThread(chatThreads, threadId);
    setChatThreads(next);
    setMessages(ChatSessionService.getActive(next).messages as ChatMessage[]);
    ChatSessionService.save(projectRoot, next);
    if (projectRoot) {
      void PersistentAgentMemory.purgeThread(projectRoot, threadId);
    }
    DialogueMemory.clear();
    void PersistentAgentMemory.loadDialogue(
      projectRoot,
      next.activeThreadId
    );
  };

  const handleRenameThread = (threadId: string) => {
    if (editThreadTitle.trim()) {
      const next = ChatSessionService.renameThread(chatThreads, threadId, editThreadTitle.trim());
      setChatThreads(next);
      ChatSessionService.save(projectRoot, next);
    }
    setEditingThreadId(null);
  };

  // Monitor keyboard Save (Ctrl+S / Cmd+S)
  useEffect(() => {
    const handleKeyDown = async (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === "s") {
        e.preventDefault();
        // Prefer editor flush so debounced keystrokes are not lost
        const flushed = codeEditorRef.current?.flushPendingChanges?.();
        const active = Workspace.getActiveTab();
        if (!active) {
          DialogService.alert("저장할 열린 파일이 없습니다.", "저장");
          return;
        }
        try {
          await FileSystemService.writeFile(active.path, flushed ?? active.content);
          Workspace.saveTab(active.path);
          ProjectManager.refreshProject();
        } catch (err: any) {
          console.error("Save failed:", err);
          DialogService.alert(`저장 실패: ${err?.message || err}`, "오류");
        }
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, []);

  useEffect(() => {
    const handleApprovalHotkeys = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable)
      ) {
        return;
      }

      if (pendingPatches.length === 0) return;
      const activePatch =
        (activeTabPath && pendingPatches.find((p) => p.filePath === activeTabPath)) ||
        pendingPatches[0];
      const key = e.key.toLowerCase();

      if (key === "y") {
        e.preventDefault();
        activePatch.onApprove(activePatch.proposedContent);
      } else if (key === "n") {
        e.preventDefault();
        activePatch.onReject();
      }
    };

    window.addEventListener("keydown", handleApprovalHotkeys);
    return () => window.removeEventListener("keydown", handleApprovalHotkeys);
  }, [pendingPatches, activeTabPath]);

  // Keep remote ngrok/Genesis tunnel warm during long agent runs
  useEffect(() => {
    if (!isGenerating) return;
    const cfg = LLMProviderService.getConfig();
    if (cfg.providerType !== "genesis") return;
    const tick = () => {
      void AdapterService.fetchHealth(cfg.baseUrl, cfg.apiKey);
    };
    tick();
    const id = setInterval(tick, 40000);
    return () => clearInterval(id);
  }, [isGenerating]);

  // Auto-scroll chat log, but only if the user hasn't scrolled away from the bottom
  useEffect(() => {
    if (isAtBottom) {
      chatEndRef.current?.scrollIntoView({ behavior: "smooth" });
    }
  }, [messages, isGenerating, isAtBottom]);

  // Auto-resize chat input: empty = fixed 1 line; content grows up to 100px
  useEffect(() => {
    resizeComposerTextarea(textareaRef.current, prompt);
  }, [prompt, projectRoot, selectedModelId, providerReady]);

  const handleChatScroll = () => {
    const el = chatScrollRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    setIsAtBottom(distanceFromBottom < 48);
  };

  const scrollToBottom = () => {
    chatEndRef.current?.scrollIntoView({ behavior: "smooth" });
    setIsAtBottom(true);
  };

  const handleCopyMessage = async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(cleanSystemTags(text));
      setCopiedMessageId(id);
      setTimeout(() => setCopiedMessageId((prev) => (prev === id ? null : prev)), 1500);
    } catch {
      // Clipboard permissions unavailable; silently ignore.
    }
  };

  const handleSelectModel = (id: string) => {
    const cfg = LLMProviderService.getConfig();
    if (cfg.providerType === "genesis") {
      void LLMProviderService.ensureModelLoaded(id).catch(() => undefined);
    } else {
      LLMProviderService.setConfig({ ...cfg, model: id });
    }
  };

  // ── 3. Directory Picking & Workspace Open ──────────────────────────────────
  // --- Handlers ---
  const handleUndoAll = async () => {
    commitTransactionOnRunEndRef.current = false;
    agentRef.current.abort();
    RunTransaction.requestUndo();
    if (activeAgentRunIdRef.current) {
      ApprovalManager.rejectGroup(activeAgentRunIdRef.current, "abort");
    } else {
      ApprovalManager.rejectAll("abort");
    }
    setStatus("Undoing current request…");
    const report = await RunTransaction.rollback();
    if (report.failures.length > 0) {
      setStatus(`Undo failed for ${report.failures.length} file(s)`);
      window.alert(
        `일부 파일을 복원하지 못했습니다. 다시 시도할 수 있도록 트랜잭션을 보존했습니다.\n\n${report.failures
          .map((failure) => `${failure.path}: ${failure.error}`)
          .join("\n")}`
      );
      return;
    }
    SessionManager.clearFileChanges();
    setReviewingFilePath(null);
    setIsGenerating(false);
    setStatus("Undone");
  };

  const handleKeepAll = () => {
    if (activeAgentRunIdRef.current) {
      ApprovalManager.approveGroup(activeAgentRunIdRef.current);
    } else {
      ApprovalManager.approveAll();
    }
    if (isGenerating) {
      commitTransactionOnRunEndRef.current = true;
    } else {
      RunTransaction.commit();
    }
    SessionManager.clearFileChanges();
    setReviewingFilePath(null);
  };

  const handleRejectFile = async (path: string) => {
    const change = SessionManager.getFileChange(path);
    if (change) {
      const resolvedPath = PathResolver.resolvePath(path, projectRoot || "");
      if (change.originalExists) {
        await FileSystemService.writeFile(resolvedPath, change.originalContent);
        Workspace.updateTabContent(resolvedPath, change.originalContent);
        Workspace.saveTab(resolvedPath);
      } else {
        await FileSystemService.deleteFile(resolvedPath);
        Workspace.closeTabsInPath(resolvedPath);
      }
      SessionManager.removeFileChange(path);
      if (reviewingFilePath === path) setReviewingFilePath(null);
    }
  };

  const handleAcceptFile = (path: string) => {
    SessionManager.removeFileChange(path);
    if (reviewingFilePath === path) setReviewingFilePath(null);
  };

  const flushAndStopAgentForProjectSwitch = () => {
    // Persist in-flight chat before hydration replaces state
    if (projectRoot && chatHydratedRef.current) {
      try {
        const next = ChatSessionService.updateActiveMessages(
          chatThreads,
          messages as any
        );
        ChatSessionService.save(projectRoot, next);
      } catch (e) {
        console.warn("[chat] flush before project switch failed:", e);
      }
    }
    agentRef.current.abort();
    ApprovalManager.abortAll();
    setIsGenerating(false);
    setStatus("Idle");
    DialogueMemory.clear();
    DialogueMemory.bindProject(null);
  };

  const handleOpenFolder = async () => {
    try {
      if (isGenerating) {
        const ok = window.confirm(
          "에이전트가 실행 중입니다. 프로젝트를 전환하면 현재 작업이 중단됩니다. 계속할까요?"
        );
        if (!ok) return;
      }
      flushAndStopAgentForProjectSwitch();
      const selected = await ProjectManager.openProjectFolder();
      if (selected) {
        Workspace.clear();
        addRecentFolder(selected);
      }
    } catch (err: any) {
      console.error("Failed to open folder:", err);
      DialogService.alert(`폴더 열기 실패: ${err?.message || err}`, "폴더 열기 실패");
    }
  };

  const handleOpenRecentFolder = async (path: string) => {
    setShowRecentFolders(false);
    try {
      if (isGenerating) {
        const ok = window.confirm(
          "에이전트가 실행 중입니다. 프로젝트를 전환하면 현재 작업이 중단됩니다. 계속할까요?"
        );
        if (!ok) return;
      }
      flushAndStopAgentForProjectSwitch();
      await ProjectManager.setActiveRoot(path);
      Workspace.clear();
      addRecentFolder(path);
    } catch (err: any) {
      console.error("Failed to open recent folder:", err);
      DialogService.alert(`폴더 열기 실패: ${err?.message || err}`, "폴더 열기 실패");
    }
  };

  const addRecentFolder = (path: string) => {
    setRecentFolders(prev => {
      const updated = [path, ...prev.filter(p => p !== path)].slice(0, 8);
      localStorage.setItem("genesis-recent-folders", JSON.stringify(updated));
      return updated;
    });
  };

  // ── Sidebar resize handlers ────────────────────────────────────────────────
  const handleSidebarResizeStart = (e: React.MouseEvent) => {
    e.preventDefault();
    sidebarResizeRef.current = true;
    setIsSidebarResizing(true);
    sidebarStartXRef.current = e.clientX;
    sidebarStartWRef.current = sidebarWidth;

    const onMove = (ev: MouseEvent) => {
      if (!sidebarResizeRef.current) return;
      const delta = ev.clientX - sidebarStartXRef.current;
      const newW = Math.max(160, Math.min(500, sidebarStartWRef.current + delta));
      setSidebarWidth(newW);
      localStorage.setItem("genesis-sidebar-width", String(newW));
    };
    const onUp = () => {
      sidebarResizeRef.current = false;
      setIsSidebarResizing(false);
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  // ── Right Sidebar resize handlers ──────────────────────────────────────────
  const handleRightSidebarResizeStart = (e: React.MouseEvent) => {
    e.preventDefault();
    rightSidebarResizeRef.current = true;
    setIsRightSidebarResizing(true);
    rightSidebarStartXRef.current = e.clientX;
    rightSidebarStartWRef.current = rightSidebarWidth;

    const onMove = (ev: MouseEvent) => {
      if (!rightSidebarResizeRef.current) return;
      const delta = rightSidebarStartXRef.current - ev.clientX;
      const newW = Math.max(200, Math.min(600, rightSidebarStartWRef.current + delta));
      setRightSidebarWidth(newW);
      localStorage.setItem("genesis-right-sidebar-width", String(newW));
    };
    const onUp = () => {
      rightSidebarResizeRef.current = false;
      setIsRightSidebarResizing(false);
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };



  // ── Terminal resize handlers ───────────────────────────────────────────────
  const handleTerminalResizeStart = (e: React.MouseEvent) => {
    e.preventDefault();
    terminalResizeRef.current = true;
    setIsTerminalResizing(true);
    terminalStartYRef.current = e.clientY;
    terminalStartHRef.current = terminalHeight;

    const onMove = (ev: MouseEvent) => {
      if (!terminalResizeRef.current) return;
      const delta = ev.clientY - terminalStartYRef.current;
      const newH = Math.max(100, Math.min(600, terminalStartHRef.current - delta));
      setTerminalHeight(newH);
      localStorage.setItem("genesis-terminal-height", String(newH));
    };
    const onUp = () => {
      terminalResizeRef.current = false;
      setIsTerminalResizing(false);
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  // ── 4. Main AI Agentic Reasoning Loop ──────────────────────────────────────
  const handleGenerate = async (overridePrompt?: string) => {
    const promptText = overridePrompt ?? prompt;
    if (!promptText.trim() || isGenerating) return;

    // Check provider readiness via the unified service
    if (!providerReady) {
      DialogService.alert(
        "LLM 공급자 설정이 완료되지 않았습니다.\n설정 메뉴(⚙)에서 공급자, 모델, API 키를 확인해 주세요.",
        "준비 필요"
      );
      return;
    }

    let finalPrompt = promptText;
    if (chatContextFiles.length > 0) {
      finalPrompt = `[Attached Context]\n` + chatContextFiles.map(c => {
        if (c.type === 'file') {
          return `File: ${c.path}\n\`\`\`\n${c.content || "(Content unavailable)"}\n\`\`\``;
        } else {
          return `File: ${c.path} (Lines ${c.lines?.[0]}-${c.lines?.[1]})\n\`\`\`\n${c.content}\n\`\`\``;
        }
      }).join("\n\n") + `\n\n[User Prompt]\n${promptText}`;
    }

    const displayPrompt = promptText;
    const currentContext = [...chatContextFiles];
    
    setPrompt("");
    setChatContextFiles([]);
    setIsGenerating(true);
    setStatus("Thinking...");

    const userMsgId = crypto.randomUUID();
    const assistantMsgId = crypto.randomUUID();
    const runId = crypto.randomUUID();
    activeAgentRunIdRef.current = runId;

    // Create user message and a placeholder assistant log card
    setMessages(prev => [
      ...prev,
      { id: userMsgId, role: "user", content: displayPrompt, contextFiles: currentContext, timestamp: Date.now() },
      {
        id: assistantMsgId,
        role: "assistant",
        content: "",
        timestamp: Date.now(),
        toolLogs: [
          {
            type: "info",
            message: "에이전트 준비 중…",
            timestamp: Date.now(),
          },
        ],
        tasks: [],
      }
    ]);
    setIsAtBottom(true);

    const activeConfig = LLMProviderService.getConfig();
    const modelToUse = activeConfig.model;

    // Recent chat turns — paths only for attachments/changes (token-efficient)
    const recentChatHistory = messages
      .filter((m) => m.role === "user" || m.role === "assistant")
      .slice(-10)
      .map((m) => {
        if (m.role === "user") {
          const paths = (m.contextFiles || []).map((c) => c.path).filter(Boolean);
          const pathTag = paths.length ? `\n[Attached paths: ${paths.join(", ")}]` : "";
          return {
            role: "user" as const,
            content: ((m.content || "") + pathTag).slice(0, 2000),
          };
        }
        const changed: string[] = [];
        for (const log of m.toolLogs || []) {
          if (
            log.success &&
            log.toolName &&
            /write_file|edit_file|patch_file|create_file|insert_lines|replace_lines|delete_file/.test(
              log.toolName
            )
          ) {
            const pathMatch = log.message.match(/(?:[:：]\s*|path[=:]\s*)([^\s,)]+\.\w+)/i);
            if (pathMatch) changed.push(pathMatch[1]);
            else if (log.message.includes("/")) {
              const m2 = log.message.match(/([\w./\\-]+\.\w{1,8})/);
              if (m2) changed.push(m2[1]);
            }
          }
        }
        for (const b of m.blocks || []) {
          if (b.kind === "diff" && b.file) changed.push(b.file);
        }
        const changeTag = changed.length
          ? `\n[Changed files: ${[...new Set(changed)].slice(0, 8).join(", ")}]`
          : "";
        const intentTag = m.intentSummary ? `\n[Intent: ${m.intentSummary}]` : "";
        const body =
          (m.content || "").trim() ||
          (m.blocks?.some((b) => b.kind === "diff") ? "(code changes)" : "(no text)");
        return {
          role: "assistant" as const,
          content: (body + intentTag + changeTag).slice(0, 2000),
        };
      })
      .filter((m) => m.content.trim().length > 0);

    if (activeComposerRef.current) activeComposerRef.current.dispose();
    const composer = new StreamComposer();
    activeComposerRef.current = composer;
    composer.start(assistantMsgId, (id, patch: StreamBlockPatch) => {
      patchAssistantMessage(id, patch);
    });
    commitTransactionOnRunEndRef.current = false;
    RunTransaction.start(assistantMsgId, projectRoot);

    try {
    await agentRef.current.run(
      modelToUse,
      finalPrompt,
      (log) => {
        // onProgress: Add diagnostic tool call log entries
        if (
          log.toolName &&
          /^(read_file|list_directory|grep_search|codebase_search)$/.test(log.toolName) &&
          log.type === "tool_call"
        ) {
          composer.pushMeta({
            variant: "explored",
            label:
              log.toolName === "list_directory"
                ? "Explored 1 directory"
                : log.toolName === "grep_search" || log.toolName === "codebase_search"
                ? "Explored 1 search"
                : "Explored 1 file",
            detail: log.message,
          });
        }

        const entry = {
          type: log.type,
          message: log.message,
          toolName: log.toolName,
          success: log.success,
          agentRole: log.agentRole,
          recoverable: log.recoverable,
          timestamp: Date.now(),
        } as const;

        const extras: Partial<ChatMessage> = {};
        if (
          log.success === true &&
          log.toolName &&
          /^(write_file|edit_file|create_file|patch_file|insert_lines|replace_lines|multi_replace_file_content)$/.test(
            log.toolName
          )
        ) {
          setPreviewRefreshToken((t) => t + 1);
        }
        if (log.agentRole === "verifier") {
          if (/확인 중|검사 중|빌드|테스트|검증 실패|수정 재시도/.test(log.message)) {
            extras.verification = { status: "running", summary: log.message };
          } else if (/실패|FAILED|error/i.test(log.message) || log.type === "error") {
            extras.verification = {
              status: "failed",
              summary: log.message,
              log: log.message,
            };
          } else if (log.type === "done") {
            extras.verification = {
              status: "passed",
              summary: log.message || "검증 통과",
            };
          }
        }
        const isAbortMsg = /중단됨|중단되어|사용자에 의해 중단/.test(log.message || "");
        if (log.type === "error") {
          const isScopedToolFailure = !!log.toolName && log.success === false;
          if (!isScopedToolFailure) {
            extras.isError = true;
            extras.isDone = false;
            const prevLogs =
              useChatStore.getState().messages.find((m) => m.id === assistantMsgId)
                ?.toolLogs || [];
            extras.recoverable =
              !!log.recoverable &&
              [...prevLogs, entry].every((l) => l.type !== "error" || l.recoverable);
            if (log.agentRole === "verifier") {
              extras.verification = {
                status: "failed",
                summary: log.message,
                log: log.message,
              };
            }
            const prevContent =
              useChatStore.getState().messages.find((m) => m.id === assistantMsgId)
                ?.content || "";
            if (!prevContent) extras.content = log.message;
            else extras.doneMessage = log.message;
          }
        } else if (log.type === "info" && isAbortMsg) {
          extras.isCancelled = true;
          extras.isDone = false;
        } else if (log.type === "done") {
          const prev = useChatStore
            .getState()
            .messages.find((m) => m.id === assistantMsgId);
          if (prev?.isError || prev?.isCancelled) {
            /* keep */
          } else if (isAbortMsg) {
            extras.isCancelled = true;
            extras.isDone = false;
          } else {
            extras.isDone = true;
            extras.doneMessage = log.message;
            if (
              log.agentRole === "verifier" &&
              prev?.verification?.status !== "failed"
            ) {
              extras.verification = {
                status: "passed",
                summary: log.message || "검증 통과",
              };
            }
            if (!prev?.content && !prev?.blocks?.length && log.message) {
              extras.content = log.message;
            }
          }
        }
        appendToolLog(assistantMsgId, entry, extras);
        
        if (log.type === "error") {
          // Don't flip the status bar to Failed for scoped tool failures
          if (!(log.toolName && log.success === false)) {
            setStatus("Failed");
          }
        } else if (log.type === "info" && /중단됨|사용자에 의해 중단|작업을 중단/.test(log.message || "")) {
          setStatus("Cancelled");
        } else if (log.type === "done") {
          // Don't override Failed/Cancelled with Done
          setStatus((prev) =>
            prev === "Failed" || prev === "Cancelled" ? prev : "Done"
          );
        } else if (
          log.type === "tool_call" ||
          log.type === "tool_response" ||
          log.type === "info"
        ) {
          const live = (log.message || "").replace(/\s+/g, " ").trim();
          if (live && live.length < 90) setStatus(live);
        }
      },
      (tasks, rationale) => {
        // onPlanUpdate: Render decomposed prioritized tasks
        setMessages(prev => {
          const next = [...prev];
          const idx = next.findIndex(m => m.id === assistantMsgId);
          if (idx !== -1) {
            next[idx].tasks = tasks;
            next[idx].planRationale = rationale;
          }
          return next;
        });
      },
      (thinkText) => {
        composer.pushThink(thinkText);
      },
      (responseText) => {
        composer.pushText(responseText);
      },
      async (path, content, isComplete, outcome) => {
        // Keep generated-file progress in the chat diff card. Agent writes must not
        // open, switch, or animate editor tabs; the editor remains user-controlled.
        const normalizedPath = path ? path.replace(/\\/g, '/') : path;
        if (outcome === "discard") {
          if (normalizedPath) {
            const discardKeys = projectRoot
              ? collectFilePreviewDiscardPaths(normalizedPath, projectRoot)
              : [normalizedPath];
            for (const key of discardKeys) {
              if (key) composer.discardFile(key);
            }
          } else {
            composer.discardPendingFiles();
          }
          return;
        }
        if (!isComplete && normalizedPath && content !== undefined) {
          if (shouldDiscardMutationPreview(content)) {
            composer.discardFile(normalizedPath);
            return;
          }
          await composer.ensureOriginal(normalizedPath, async () => {
            const tracked = SessionManager.getFileChange(normalizedPath);
            if (tracked) return tracked.originalContent;
            try {
              return await FileSystemService.readFile(normalizedPath);
            } catch {
              return null;
            }
          });
          if (activeAgentRunIdRef.current !== runId) return;
          composer.pushFile(normalizedPath, content, false);
        } else if (isComplete && outcome === "persisted") {
          if (normalizedPath) {
            await composer.ensureOriginal(normalizedPath, async () => {
              const tracked = SessionManager.getFileChange(normalizedPath);
              if (tracked) return tracked.originalContent;
              try {
                return await FileSystemService.readFile(normalizedPath);
              } catch {
                return null;
              }
            });
            if (activeAgentRunIdRef.current !== runId) return;
            composer.pushFile(normalizedPath, content ?? "", true);
          }
        }
      },
      {
        chatHistory: recentChatHistory,
        chatId: chatThreads.activeThreadId,
        onIntentUpdate: (triage) => {
          const summary =
            `${triage.intent} · ${triage.complexity}` +
            (triage.skip_planner ? " · planner skip" : "") +
            (triage.needs_tools ? "" : " · direct reply");
          setMessages((prev) => {
            const next = [...prev];
            const idx = next.findIndex((m) => m.id === assistantMsgId);
            if (idx !== -1) {
              next[idx].intentSummary = summary;
              const logs = next[idx].toolLogs || [];
              next[idx].toolLogs = [
                {
                  type: "info",
                  message: `Intent: ${summary}`,
                  timestamp: Date.now(),
                },
                ...logs.filter((l) => !l.message.startsWith("에이전트 준비")),
              ];
            }
            return next;
          });
        },
        onTelemetryComplete: (report) => {
          setLatestTelemetry(report);
        },
      }
    );
    } finally {
      if (activeAgentRunIdRef.current === runId) {
        setIsGenerating(false);
      }
      composer.end();
      if (commitTransactionOnRunEndRef.current) {
        if (activeAgentRunIdRef.current === runId) {
          RunTransaction.commit();
          commitTransactionOnRunEndRef.current = false;
          SessionManager.clearFileChanges();
          setReviewingFilePath(null);
        }
      }
    }

    // Refresh folder structure on end of agent run
    ProjectManager.refreshProject();
  };

  const handleStop = () => {
    agentRef.current.abort();
    try {
      if (activeComposerRef.current) activeComposerRef.current.end();
    } catch {
      /* ignore */
    }
    setIsGenerating(false);
    setStatus("Cancelled");

    setMessages(prev => {
      if (prev.length === 0) return prev;
      const next = [...prev];
      for (let i = next.length - 1; i >= 0; i--) {
        if (next[i].role === "assistant") {
          // C3: always mark cancelled on abort (content 유무 무관)
          next[i] = {
            ...next[i],
            isCancelled: true,
            isDone: false,
          };
          break;
        }
      }
      return next;
    });
  };

  /**
   * "이어하기" — resumes a run that stopped only because it hit a budget/limit
   * (recoverable), not because of a real failure. Session/dialogue memory already
   * carries changed files + last goal across turns, and the system prompt treats
   * elliptical continuations ("계속") as "continue the last unfinished objective",
   * so a plain continuation message is enough to pick the work back up.
   */
  const handleContinue = async (messageId: string) => {
    if (isGenerating) return;
    setMessages((prev) => {
      const idx = prev.findIndex((m) => m.id === messageId);
      if (idx === -1) return prev;
      const next = [...prev];
      next[idx] = { ...next[idx], recoverable: false };
      return next;
    });
    let continueMsg = "이어서 남은 작업을 계속 진행해 주세요.";
    try {
      if (projectRoot) {
        const { PersistentAgentMemory } = await import(
          "./services/agent/persistentMemory"
        );
        const cp = await PersistentAgentMemory.loadCheckpoint(
          projectRoot,
          chatThreads.activeThreadId
        );
        if (cp?.userGoal) {
          continueMsg =
            `이어서 남은 작업을 계속 진행해 주세요. (목표: ${cp.userGoal.slice(0, 120)})`;
        }
      }
    } catch {
      /* optional */
    }
    void handleGenerate(continueMsg);
  };

  // UI Sandbox Resizing listeners (Premium Resizable Split)
  const handleSandboxResizeStart = (e: React.MouseEvent) => {
    e.preventDefault();
    sandboxResizeRef.current = true;
    sandboxStartXRef.current = e.clientX;
    sandboxStartWRef.current = sandboxWidth;
    setIsSandboxResizing(true);
  };

  useEffect(() => {
    const handleMouseMove = (e: MouseEvent) => {
      if (!sandboxResizeRef.current) return;
      const deltaX = sandboxStartXRef.current - e.clientX; // Resizing from right edge (moving cursor left increases width)
      const newWidth = Math.max(250, Math.min(850, sandboxStartWRef.current + deltaX));
      setSandboxWidth(newWidth);
    };

    const handleMouseUp = () => {
      if (sandboxResizeRef.current) {
        sandboxResizeRef.current = false;
        setIsSandboxResizing(false);
      }
    };

    window.addEventListener("mousemove", handleMouseMove);
    window.addEventListener("mouseup", handleMouseUp);
    return () => {
      window.removeEventListener("mousemove", handleMouseMove);
      window.removeEventListener("mouseup", handleMouseUp);
    };
  }, [sandboxWidth]);

  // ── 5. Render Helper Variables ─────────────────────────────────────────────
  const canSend = providerReady;



  const handleToggleSidebar = () => {
    const next = !sidebarCollapsed;
    setSidebarCollapsed(next);
    localStorage.setItem("genesis-sidebar-collapsed", String(next));
  };

  const handleToggleAutoApprove = () => {
    const next = !autoApprove;
    setAutoApprove(next);
    localStorage.setItem("genesis-auto-approve", String(next));
  };

  const handleToggleTheme = useCallback(() => {
    setTheme((prev) => {
      const next = prev === "dark" ? "light" : "dark";
      localStorage.setItem("genesis-theme", next);
      document.documentElement.classList.toggle("dark", next === "dark");
      return next;
    });
  }, []);

  const handleCollapseExplorer = () => {
    setExplorerCollapseTrigger(prev => prev + 1);
  };

  return (
    <div className="flex flex-col h-screen bg-white dark:bg-zinc-950 text-zinc-900 dark:text-zinc-100 transition-colors duration-150 relative overflow-hidden">
      {/* 1. Header Navigation Bar */}
      <Titlebar
        projectName={projectRoot.replace(/\\/g, "/").split("/").pop() || "No Project"}
        surgeryContent={<ModelSurgeryPanel theme={theme} />}
        dropdownContent={
          <div className="flex flex-col text-xs text-zinc-700 dark:text-zinc-300 font-sans">
            <div className="px-3.5 py-2.5 border-b border-zinc-200 dark:border-zinc-800 bg-zinc-50/50 dark:bg-zinc-900/10 font-semibold select-none flex items-center justify-between">
              <span>Genesis Engine Settings</span>
              {providerReady ? (
                <span className="flex items-center gap-1 text-[10px] text-emerald-500 font-normal">
                  <span className="inline-flex rounded-full h-1.5 w-1.5 bg-emerald-500" />
                  채팅 준비됨
                </span>
              ) : (
                <span className="flex items-center gap-1 text-[10px] text-zinc-400 font-normal">
                  <span className="inline-flex rounded-full h-1.5 w-1.5 bg-zinc-400" />
                  미설정
                </span>
              )}
            </div>

            {/* Auto-Approve Toggle */}
            <div className="flex flex-col gap-1 px-3.5 py-2.5 border-b border-zinc-200 dark:border-zinc-800 bg-zinc-50/10 select-none">
              <div className="flex items-center justify-between">
                <span className="font-semibold text-zinc-600 dark:text-zinc-400">자동 승인 (Auto-Approve)</span>
                <button
                  onClick={() => {
                    const newVal = !autoApprove;
                    setAutoApprove(newVal);
                    localStorage.setItem("genesis-auto-approve", String(newVal));
                  }}
                  role="switch"
                  aria-checked={autoApprove}
                  aria-label="자동 승인 전환"
                  className={`w-9 h-5 flex items-center rounded-full p-0.5 transition-colors duration-200 cursor-default outline-none ${
                    autoApprove ? "bg-zinc-900 dark:bg-zinc-100 justify-end" : "bg-zinc-200 dark:bg-zinc-800 justify-start"
                  }`}
                >
                  <span className="w-4 h-4 rounded-full bg-white dark:bg-zinc-950 shadow-sm transition-transform" />
                </button>
              </div>
              <p className={`text-[9.5px] leading-snug font-normal transition-colors ${autoApprove ? "text-amber-500 dark:text-amber-400" : "text-zinc-400 dark:text-zinc-500"}`}>
                {autoApprove
                  ? "파일 수정·명령 실행을 검토 없이 즉시 적용합니다. 위험한 작업은 계속 확인을 거칩니다."
                  : "파일 수정·명령 실행 전 항상 승인을 요청합니다."}
              </p>
            </div>

            {/* LLM Provider Settings — full multi-provider UI */}
            <LLMProviderSettings
              theme={theme}
              onConfigChange={() => setProviderReady(LLMProviderService.isReady())}
            />

          </div>
        }
      />

      {/* 2. Main Workspace Layout */}
      <div className="flex flex-1 overflow-hidden">
        
        {/* A. Left Sidebar: Interactive Project Tree */}
        <aside
          style={{ width: sidebarCollapsed ? 0 : sidebarWidth }}
          className={`relative border-r border-zinc-200 dark:border-zinc-800 bg-zinc-50/30 dark:bg-zinc-900/10 flex flex-col shrink-0 overflow-hidden ${
            isSidebarResizing ? "" : "transition-[width] duration-150"
          }`}
        >
          {/* Sidebar header */}
          <div className="shrink-0 pt-2 pb-1">
            <ExplorerHeader
              isSearchOpen={explorerSearchOpen}
              onToggleSearch={() => setExplorerSearchOpen(v => !v)}
              onCollapseAll={() => setExplorerCollapseTrigger(k => k + 1)}
              onNewFile={() => setExplorerNewFileTrigger(k => k + 1)}
              onNewFolder={() => setExplorerNewFolderTrigger(k => k + 1)}
              onRefresh={() => ProjectManager.refreshProject()}
            />

            {/* Change Folder button with recent dropdown */}
            <div ref={recentDropdownRef} className="relative px-2 pb-1">
              <div className="flex gap-1">
                <button
                  onClick={handleOpenFolder}
                  title={projectRoot || "폴더를 선택하세요"}
                  className="flex-1 h-7 flex items-center justify-center gap-1.5 rounded bg-zinc-100 dark:bg-zinc-800 hover:bg-zinc-200 dark:hover:bg-zinc-700 border border-zinc-200 dark:border-zinc-700 text-[11.5px] font-medium text-zinc-600 dark:text-zinc-300 transition-colors cursor-default select-none"
                >
                  <FolderOpen size={12} className="text-zinc-500 shrink-0" />
                  <span className="truncate">
                    {projectRoot
                      ? projectRoot.replace(/\\/g, "/").split("/").pop() || "폴더 변경"
                      : "폴더 열기"}
                  </span>
                </button>
                {recentFolders.length > 0 && (
                  <button
                    onClick={() => setShowRecentFolders(v => !v)}
                    title="최근 폴더"
                    className={`h-7 w-7 flex items-center justify-center rounded border transition-colors cursor-default ${
                      showRecentFolders
                        ? "bg-zinc-200 dark:bg-zinc-700 border-zinc-300 dark:border-zinc-600"
                        : "bg-zinc-100 dark:bg-zinc-800 border-zinc-200 dark:border-zinc-700 hover:bg-zinc-200 dark:hover:bg-zinc-700"
                    }`}
                  >
                    <ChevronDown
                      size={11}
                      className={`text-zinc-500 transition-transform duration-150 ${showRecentFolders ? "rotate-180" : ""}`}
                    />
                  </button>
                )}
              </div>

              {/* Recent Folders dropdown */}
              {showRecentFolders && recentFolders.length > 0 && (
                <div className="absolute top-full left-2 right-2 mt-0.5 z-50 bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 rounded-lg shadow-xl overflow-hidden animate-in fade-in slide-in-from-top-1 duration-150">
                  <div className="px-3 py-1.5 text-[10px] font-semibold text-zinc-400 uppercase tracking-wider border-b border-zinc-100 dark:border-zinc-800">
                    최근 폴더
                  </div>
                  {recentFolders.map(folder => (
                    <button
                      key={folder}
                      onClick={() => handleOpenRecentFolder(folder)}
                      className="w-full flex items-center gap-2 px-3 py-2 text-left hover:bg-zinc-50 dark:hover:bg-zinc-800 transition-colors"
                    >
                      <FolderOpen size={12} className="text-amber-400 shrink-0" />
                      <span className="truncate text-[11.5px] text-zinc-700 dark:text-zinc-300">
                        {folder.replace(/\\/g, "/").split("/").pop()}
                      </span>
                      <span className="ml-auto text-[9.5px] text-zinc-300 dark:text-zinc-600 truncate max-w-[60px]">
                        {folder.replace(/\\/g, "/").split("/").slice(-2, -1)[0]}
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>

          {/* Project Explorer Tree */}
          <ProjectExplorer
            isSearchOpen={explorerSearchOpen}
            onSearchOpenChange={setExplorerSearchOpen}
            collapseAllTrigger={explorerCollapseTrigger}
            newFileTrigger={explorerNewFileTrigger}
            newFolderTrigger={explorerNewFolderTrigger}
            onFileSelect={() => {
              Workspace.setCursorPosition(1, 1);
            }}
            onAddToChatContext={async (path) => {
              try {
                const content = await FileSystemService.readFile(path);
                handleAddChatContext({ path, type: 'file', content });
              } catch (err) {
                handleAddChatContext({ path, type: 'file', content: '' });
              }
            }}
          />

          {/* Resize handle */}
          <div
            onMouseDown={handleSidebarResizeStart}
            className="absolute top-0 right-0 w-1 h-full cursor-col-resize hover:bg-zinc-300 dark:hover:bg-zinc-700 transition-colors z-10"
            title="드래그로 너비 조절"
          />
        </aside>

        {/* Sidebar toggle button */}
        <button
          onClick={handleToggleSidebar}
          title={sidebarCollapsed ? "사이드바 열기" : "사이드바 닫기"}
          className={`absolute left-0 top-1/2 -translate-y-1/2 z-20 w-3 h-8 bg-zinc-200/60 dark:bg-zinc-800/60 hover:bg-zinc-300 dark:hover:bg-zinc-700 rounded-r flex items-center justify-center cursor-default transition-colors ${
            isSidebarResizing ? "" : "transition-[left] duration-150"
          }`}
          style={{ left: sidebarCollapsed ? 0 : sidebarWidth }}
        >
          <ChevronRight
            size={10}
            className={`text-zinc-500 dark:text-zinc-400 transition-transform ${
              sidebarCollapsed ? "" : "rotate-180"
            }`}
          />
        </button>


        {/* B. Center Area: Workspace Tabs, Code Editor, Diff Approval & Terminal */}
        <main className="flex-1 bg-white dark:bg-zinc-950 flex flex-col min-w-0 overflow-hidden relative">
          
          {/* Editor Tabs bar */}
          <WorkspaceTabs
            onTabSelect={(path) => {
              Workspace.setActiveTab(path);
              if (reviewingFilePath && reviewingFilePath !== path) {
                setReviewingFilePath(null);
              }
            }}
          />


          {/* Core Code Editor & Sandbox Split View */}
          <div className="flex-1 flex flex-row min-h-0 overflow-hidden relative">
            {activeTabPath ? (
              reviewingFilePath === activeTabPath && SessionManager.getFileChange(activeTabPath) ? (
                <div className="flex-1 min-w-0 overflow-hidden relative">
                  <DiffEditor 
                    change={SessionManager.getFileChange(activeTabPath)!} 
                    onAccept={() => handleAcceptFile(activeTabPath)} 
                    onReject={() => handleRejectFile(activeTabPath)} 
                  />
                </div>
              ) : (
                <CodeEditor
                  ref={codeEditorRef}
                  theme={theme}
                  selectedModelId={selectedModelId}
                  sandboxCollapsed={sandboxCollapsed}
                  onToggleSandbox={() => setSandboxCollapsed(!sandboxCollapsed)}
                  onSave={async () => {
                    const flushed = codeEditorRef.current?.flushPendingChanges?.();
                    const tab = Workspace.getActiveTab();
                    if (!tab) return;
                    try {
                      await FileSystemService.writeFile(tab.path, flushed ?? tab.content);
                      Workspace.saveTab(tab.path);
                      ProjectManager.refreshProject();
                    } catch (err: any) {
                      DialogService.alert(`저장 실패: ${err?.message || err}`, "오류");
                    }
                  }}
                  onAddToChatContext={(path, startLine, endLine, text) => {
                    handleAddChatContext({ path, type: 'selection', lines: [startLine, endLine], content: text });
                  }}
                />
              )
            ) : (
              <div className="flex-1 flex flex-col items-center justify-center text-zinc-400 dark:text-zinc-600 select-none">
                <FileSpreadsheet size={32} className="stroke-[1] mb-2 text-zinc-300 dark:text-zinc-700" />
                <span className="text-sm">Select a file to preview, or create one in explorer</span>
              </div>
            )}
            
            {/* Sandbox Split Resize Handle */}
            {!sandboxCollapsed && projectRoot && (
              <div
                onMouseDown={handleSandboxResizeStart}
                className={`w-1 hover:w-1.5 h-full cursor-col-resize bg-zinc-200/60 dark:bg-zinc-800/80 hover:bg-zinc-400/50 dark:hover:bg-zinc-600/50 z-10 shrink-0 select-none ${
                  isSandboxResizing ? "" : "transition-all"
                }`}
                title="드래그로 미리보기 너비 조절"
              />
            )}

            {/* Split Sandbox View */}
            {!sandboxCollapsed && projectRoot && (
              <div style={{ width: sandboxWidth }} className={`h-full shrink-0 flex flex-col ${isSandboxResizing ? "" : "transition-[width] duration-150"}`}>
                <SandboxPreview
                  key={projectRoot}
                  projectRoot={projectRoot}
                  theme={theme}
                  refreshToken={previewRefreshToken}
                  autoActivate
                />
              </div>
            )}
          </div>

          {/* Diff Preview overlay if a file update is waiting for approval */}
          <DiffViewer 
            activePatch={pendingPatches.find(p => p.filePath === activeTabPath)} 
          />

          {/* Terminal resize handle */}
          <div
            onMouseDown={handleTerminalResizeStart}
            className="h-px bg-zinc-100 dark:bg-zinc-800 hover:bg-zinc-200 dark:hover:bg-zinc-700 cursor-row-resize shrink-0 z-10 transition-colors"
            title="드래그로 높이 조절"
          />

          {/* Terminal & TimeMachine Tab Bar */}
          <div className="h-[30px] border-t border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-900/50 flex items-center px-3 gap-2 select-none shrink-0">
            <button
              onClick={() => setLowerTab("terminal")}
              style={{
                fontSize: "10px",
                fontWeight: 600,
                textTransform: "uppercase",
                padding: "2px 8px",
                borderRadius: "4px",
                background: lowerTab === "terminal" ? (theme === "dark" ? "#27272a" : "#e4e4e7") : "transparent",
                color: lowerTab === "terminal" ? (theme === "dark" ? "#f4f4f5" : "#18181b") : (theme === "dark" ? "#71717a" : "#a1a1aa"),
                cursor: "default"
              }}
              className="hover:text-zinc-650 transition-colors"
            >
              Terminal
            </button>
            <button
              onClick={() => setLowerTab("timemachine")}
              style={{
                fontSize: "10px",
                fontWeight: 600,
                textTransform: "uppercase",
                padding: "2px 8px",
                borderRadius: "4px",
                background: lowerTab === "timemachine" ? (theme === "dark" ? "#27272a" : "#e4e4e7") : "transparent",
                color: lowerTab === "timemachine" ? (theme === "dark" ? "#f4f4f5" : "#18181b") : (theme === "dark" ? "#71717a" : "#a1a1aa"),
                cursor: "default",
                display: "flex",
                alignItems: "center",
                gap: "4px"
              }}
              className="hover:text-zinc-650 transition-colors"
            >
              <span>Time Machine</span>
              {snapshots.length > 0 && (
                <span className="bg-zinc-400 dark:bg-zinc-600 text-white text-[8px] px-1 rounded-full">{snapshots.length}</span>
              )}
            </button>
            <button
              onClick={() => setLowerTab("runinspector")}
              style={{
                fontSize: "10px",
                fontWeight: 600,
                textTransform: "uppercase",
                padding: "2px 8px",
                borderRadius: "4px",
                background: lowerTab === "runinspector" ? (theme === "dark" ? "#27272a" : "#e4e4e7") : "transparent",
                color: lowerTab === "runinspector" ? (theme === "dark" ? "#f4f4f5" : "#18181b") : (theme === "dark" ? "#71717a" : "#a1a1aa"),
                cursor: "default"
              }}
              className="hover:text-zinc-650 transition-colors"
            >
              Run Inspector
            </button>
          </div>

          {/* Lower Panel Container */}
          <div
            className={isTerminalResizing ? "" : "transition-[height] duration-150"}
            style={{ height: terminalHeight }}
          >
            {lowerTab === "timemachine" ? (
              /* Time Machine Snapshots list timeline UI (Premium) */
              <div className="w-full h-full bg-zinc-50/50 dark:bg-zinc-950/20 p-4 overflow-y-auto flex flex-col gap-2 font-sans select-none scrollbar-thin">
                <div className="flex items-center justify-between mb-2">
                  <div className="text-[10px] font-semibold text-zinc-500 uppercase tracking-wider">
                    AI 변경 이력 타임머신 (Undo Stack)
                  </div>
                  {snapshots.length > 0 && (
                    <button
                      onClick={() => {
                        SnapshotService.clear();
                      }}
                      className="text-[9.5px] font-medium text-red-500 hover:underline hover:opacity-85"
                    >
                      이력 비우기
                    </button>
                  )}
                </div>

                {snapshots.length === 0 ? (
                  <div className="flex-1 flex flex-col items-center justify-center text-zinc-400 dark:text-zinc-600 text-xs py-10">
                    기록된 스냅샷이 없습니다. 에이전트가 파일 수정 도구를 수행하면 히스토리가 적재됩니다.
                  </div>
                ) : (
                  <div className="relative border-l border-zinc-200 dark:border-zinc-800 ml-2.5 pl-4 space-y-3.5 pb-4">
                    {[...snapshots].reverse().map((snap) => {
                      const timeStr = new Date(snap.timestamp).toLocaleTimeString("ko-KR", {
                        hour: "2-digit",
                        minute: "2-digit",
                        second: "2-digit",
                      });
                      const fileBase = snap.filePath.replace(/\\/g, "/").split("/").pop() || snap.filePath;

                      return (
                        <div key={snap.id} className="relative group/snap">
                          {/* Dot indicator */}
                          <span className="absolute -left-[21px] top-1.5 flex h-2 w-2 items-center justify-center rounded-full bg-zinc-400 dark:bg-zinc-500 border border-white dark:border-zinc-950" />

                          <div className="bg-white dark:bg-zinc-900/50 border border-zinc-100 dark:border-zinc-800/80 rounded-lg p-2.5 flex items-center justify-between gap-3 hover:border-zinc-200 dark:hover:border-zinc-700 transition-colors">
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-2 mb-1.5">
                                <span className="text-[9px] font-semibold text-zinc-500 dark:text-zinc-400 font-mono bg-zinc-100 dark:bg-zinc-800 border border-zinc-200 dark:border-zinc-700 px-1.5 py-0.5 rounded">
                                  {snap.summary.split(" ")[0]}
                                </span>
                                <span className="text-[9.5px] text-zinc-400 dark:text-zinc-500 font-mono">
                                  {timeStr}
                                </span>
                              </div>
                              <div 
                                onClick={async () => {
                                  try {
                                    const existing = Workspace.getTab(snap.filePath);
                                    if (existing) {
                                      Workspace.setActiveTab(existing.path);
                                    } else {
                                      const content = await FileSystemService.readFile(snap.filePath);
                                      Workspace.openFile(snap.filePath, content);
                                    }
                                  } catch {}
                                }}
                                className="text-xs text-zinc-700 dark:text-zinc-200 font-medium truncate hover:underline cursor-pointer"
                                title={snap.filePath}
                              >
                                {fileBase}
                              </div>
                              <div className="text-[9.5px] text-zinc-400 dark:text-zinc-500 truncate mt-0.5 font-mono">
                                {snap.summary.split(" ").slice(1).join(" ") || "파일 수정 스냅샷"}
                              </div>
                            </div>

                            <button
                              onClick={async () => {
                                try {
                                  await SnapshotService.rollback(snap.id);
                                  DialogService.alert("성공적으로 이 파일의 변경 스냅샷 시점으로 롤백했습니다.", "성공");
                                } catch (err: any) {
                                  DialogService.alert(`롤백 실패: ${err.message || err}`, "오류");
                                }
                              }}
                              className="text-[9.5px] font-medium bg-zinc-100 hover:bg-zinc-200 dark:bg-zinc-800 dark:hover:bg-zinc-700 text-zinc-600 dark:text-zinc-300 px-3 py-1.5 rounded transition-colors whitespace-nowrap"
                            >
                              롤백 (Undo)
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            ) : lowerTab === "runinspector" ? (
              <div className="w-full h-full bg-zinc-50/50 dark:bg-zinc-950/20 p-4 overflow-y-auto">
                <RunInspector telemetry={latestTelemetry} />
              </div>
            ) : (
              <TerminalPanel
                height={terminalHeight}
                theme={theme}
                projectRoot={projectRoot}
                projectName={projectRoot.split(/[\\/]/).pop() || "project"}
                onOpenFile={async (path) => {
                  try {
                    const existing = Workspace.getTab(path);
                    if (existing) {
                      Workspace.setActiveTab(existing.path);
                    } else {
                      const content = await FileSystemService.readFile(path);
                      Workspace.openFile(path, content);
                    }
                  } catch (err) {
                    console.error("Failed to open file from terminal:", err);
                  }
                }}
                onAskAgent={(message) => {
                  setPrompt(message);
                }}
              />
            )}
          </div>
        </main>

        {/* C. Right Sidebar: Agent Log summary & Chat */}
        <aside
          style={{ width: rightSidebarWidth }}
          className={`border-l border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-950 flex flex-col shrink-0 overflow-hidden relative ${
            isRightSidebarResizing ? "" : "transition-[width] duration-150"
          }`}
        >
          {/* Resize handle */}
          <div
            onMouseDown={handleRightSidebarResizeStart}
            className="absolute top-0 left-0 w-1 h-full cursor-col-resize hover:bg-zinc-300 dark:hover:bg-zinc-700 transition-colors z-10"
            title="드래그로 너비 조절"
          />
          {/* Header */}
          <div className="h-11 border-b border-zinc-100 dark:border-zinc-800/80 px-4 flex items-center justify-between shrink-0 gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <span className="text-[11px] font-semibold text-zinc-500 dark:text-zinc-400 tracking-wide shrink-0">
                Agent
              </span>
              <div ref={chatThreadDropdownRef} className="relative">
                <button
                  type="button"
                  onClick={() => setShowThreadList((v) => !v)}
                  className="flex items-center gap-1 text-[10px] text-zinc-500 dark:text-zinc-400 hover:text-zinc-800 dark:hover:text-zinc-200 max-w-[120px] truncate"
                  title="대화 스레드"
                >
                  <MessageSquare size={11} />
                  <span className="truncate">
                    {ChatSessionService.getActive(chatThreads).title}
                  </span>
                  <ChevronDown
                    size={10}
                    className={`transition-transform duration-150 ${showThreadList ? "rotate-180" : ""}`}
                  />
                </button>
                {showThreadList && (
                  <div className="absolute top-full left-0 mt-1 z-50 w-56 max-h-64 overflow-y-auto bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 rounded-lg shadow-lg py-1 animate-in fade-in slide-in-from-top-1 duration-150">
                    {chatThreads.threads.map((th: any) => (
                      <div
                        key={th.id}
                        className={`group flex items-center gap-1 px-2 py-1.5 text-[11px] hover:bg-zinc-100 dark:hover:bg-zinc-800 ${
                          th.id === chatThreads.activeThreadId
                            ? "bg-zinc-50 dark:bg-zinc-800/80"
                            : ""
                        }`}
                      >
                        {editingThreadId === th.id ? (
                          <input
                            autoFocus
                            value={editThreadTitle}
                            onChange={(e) => setEditThreadTitle(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") handleRenameThread(th.id);
                              if (e.key === "Escape") setEditingThreadId(null);
                            }}
                            onBlur={() => handleRenameThread(th.id)}
                            className="flex-1 bg-white dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-700 rounded px-1.5 py-0.5 text-[11px] text-zinc-800 dark:text-zinc-200 outline-none w-full min-w-0"
                            onClick={(e) => e.stopPropagation()}
                          />
                        ) : (
                          <>
                            <button
                              type="button"
                              className="flex-1 text-left truncate text-zinc-700 dark:text-zinc-300"
                              onClick={() => handleSwitchThread(th.id)}
                            >
                              {th.title}
                            </button>
                            <button
                              type="button"
                              aria-label="이름 변경"
                              className="p-0.5 text-zinc-400 opacity-0 group-hover:opacity-100 hover:text-zinc-600 dark:hover:text-zinc-200 transition-opacity"
                              onClick={(e) => {
                                e.stopPropagation();
                                setEditingThreadId(th.id);
                                setEditThreadTitle(th.title);
                              }}
                            >
                              <Pencil size={10} />
                            </button>
                            <button
                              type="button"
                              aria-label="스레드 삭제"
                              className="p-0.5 text-zinc-400 opacity-0 group-hover:opacity-100 hover:text-red-500 transition-opacity"
                              onClick={(e) => {
                                e.stopPropagation();
                                handleDeleteThread(th.id);
                              }}
                            >
                              <X size={10} />
                            </button>
                          </>
                        )}
                      </div>
                    ))}
                    <button
                      type="button"
                      onClick={handleNewChatThread}
                      className="w-full flex items-center gap-1.5 px-2 py-1.5 text-[11px] text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800 border-t border-zinc-100 dark:border-zinc-800"
                    >
                      <Plus size={11} />
                      새 대화
                    </button>
                  </div>
                )}
              </div>
              <button
                type="button"
                onClick={handleNewChatThread}
                title="새 대화 (New Chat)"
                aria-label="새 대화 시작"
                className="shrink-0 w-5 h-5 flex items-center justify-center rounded text-zinc-400 dark:text-zinc-500 hover:text-zinc-700 dark:hover:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition-colors"
              >
                <Plus size={12} />
              </button>

              {pendingPatches.length > 0 && (
                <span className="text-[10px] px-1.5 py-0.5 rounded-full font-medium bg-amber-50 dark:bg-amber-950/20 text-amber-600 dark:text-amber-400 border border-amber-100 dark:border-amber-900/30 shrink-0">
                  Review {pendingPatches.length}
                </span>
              )}
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <EngineStatusBar />
              {isGenerating && (
                <div className="flex items-center gap-1.5" aria-live="polite" aria-busy="true">
                  <div className="flex gap-0.5">
                    <span className="w-1 h-1 rounded-full bg-zinc-400 dark:bg-zinc-500 animate-bounce" style={{ animationDelay: "0ms" }} />
                    <span className="w-1 h-1 rounded-full bg-zinc-400 dark:bg-zinc-500 animate-bounce" style={{ animationDelay: "150ms" }} />
                    <span className="w-1 h-1 rounded-full bg-zinc-400 dark:bg-zinc-500 animate-bounce" style={{ animationDelay: "300ms" }} />
                  </div>
                </div>
              )}
            </div>
          </div>

          <ChatThread
            messages={messages}
            theme={theme}
            isGenerating={isGenerating}
            projectRoot={projectRoot}
            copiedMessageId={copiedMessageId}
            isAtBottom={isAtBottom}
            reasoningOpen={reasoningOpen}
            chatScrollRef={chatScrollRef}
            chatEndRef={chatEndRef}
            onScroll={handleChatScroll}
            onScrollToBottom={scrollToBottom}
            onCopy={handleCopyMessage}
            onOpenFile={handleChatOpenFile}
            onReasoningToggle={(id, open) =>
              setReasoningOpen((prev) => ({ ...prev, [id]: open }))
            }
            onContinue={handleContinue}
            onSuggest={(text) => {
              setPrompt(text);
              requestAnimationFrame(() => textareaRef.current?.focus());
            }}
          />

          {/* User input box */}
          <footer className="px-3 py-2 pb-3 shrink-0 flex flex-col items-start relative">
            {/* C5: Pending approval in chat flow */}
            {pendingPatches.length > 0 && (
              <div className="w-full mb-1.5">
                <AgentActionReview
                  pendingPatches={pendingPatches}
                  onFileClick={(path) => {
                    Workspace.setActiveTab(path);
                    setReviewingFilePath(path);
                  }}
                  onUndoAll={() => {
                    void handleUndoAll();
                  }}
                  onKeepAll={() => {
                    ApprovalManager.approveAll();
                  }}
                />
                {/* S2: show queue when active tab is not the pending file */}
                {activeTabPath &&
                  !pendingPatches.some((p) => p.filePath === activeTabPath) && (
                  <div className="mx-2 mb-1 px-2.5 py-1.5 rounded-lg bg-amber-50 dark:bg-amber-950/30 border border-amber-200/80 dark:border-amber-900/40 text-[11px] text-amber-700 dark:text-amber-300 flex items-center justify-between gap-2">
                    <span className="truncate">
                      다른 파일 승인 대기:{" "}
                      {pendingPatches
                        .map((p) => p.filePath.split(/[/\\]/).pop())
                        .join(", ")}
                    </span>
                    <button
                      type="button"
                      className="shrink-0 font-medium underline underline-offset-2"
                      onClick={() => {
                        const first = pendingPatches[0];
                        Workspace.setActiveTab(first.filePath);
                        setReviewingFilePath(first.filePath);
                      }}
                    >
                      검토하기
                    </button>
                  </div>
                )}
              </div>
            )}
            <ComposerReviewPanel
              onSelectFile={(path) => {
                Workspace.setActiveTab(path);
                setReviewingFilePath(path);
              }}
              onUndoAll={handleUndoAll}
              onKeepAll={handleKeepAll}
            />
            <div className="relative w-full flex flex-col gap-1 bg-white dark:bg-zinc-900/95 border border-zinc-200 dark:border-zinc-700/70 rounded-xl px-3 py-2 focus-within:border-zinc-400 dark:focus-within:border-zinc-500 z-10">
              {attachWarning && (
                <div className="text-[10px] text-amber-600 dark:text-amber-400 flex items-center gap-1 pb-0.5" role="status">
                  <AlertCircle size={10} />
                  {attachWarning}
                </div>
              )}
              {/* Context Pills */}
              {chatContextFiles.length > 0 && (
                <div className="flex flex-wrap gap-1 pb-1.5">
                  {chatContextFiles.map((ctx, idx) => (
                    <div
                      key={idx}
                      role="button"
                      tabIndex={0}
                      onClick={() => { void openContextFile(ctx.path); }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          void openContextFile(ctx.path);
                        }
                      }}
                      className={`flex items-center gap-1 px-1.5 py-0.5 rounded-md text-[10px] font-medium cursor-pointer border transition-colors ${
                        !ctx.content
                          ? "bg-amber-50 dark:bg-amber-950/30 text-amber-700 dark:text-amber-300 border-amber-200 dark:border-amber-800"
                          : "bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-300 border-zinc-200 dark:border-zinc-700"
                      }`}
                      title={ctx.path}
                    >
                      <FileSpreadsheet size={10} className="text-zinc-400" />
                      <span className="truncate max-w-[120px]">{ctx.path.split(/[/\\]/).pop()}</span>
                      {ctx.type === 'selection' && <span className="opacity-60 font-mono text-[9px]">:{ctx.lines?.[0]}-{ctx.lines?.[1]}</span>}
                      {!ctx.content && <span className="text-[9px]">읽기 실패</span>}
                      <button
                        type="button"
                        aria-label="첨부 제거"
                        onClick={(e) => {
                          e.stopPropagation();
                          handleRemoveChatContext(idx);
                        }}
                        className="hover:bg-zinc-200 dark:hover:bg-zinc-700 rounded p-0.5 ml-0.5 transition-colors text-zinc-400"
                      >
                        <X size={9} />
                      </button>
                    </div>
                  ))}
                </div>
              )}

              {/* Mention Popup */}
              {mentionQuery !== null && (
                <div
                  className="absolute bottom-full mb-2 left-0 w-full max-w-[300px] bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 shadow-lg rounded-xl overflow-hidden flex flex-col z-50 animate-in fade-in slide-in-from-bottom-1 duration-150"
                  role="listbox"
                  aria-label="파일 참조"
                >
                  <div className="px-3 py-2 border-b border-zinc-100 dark:border-zinc-800 flex items-center gap-2 text-[11px] font-medium text-zinc-500 dark:text-zinc-400">
                    <Search size={11} />
                    <span>파일·심볼 참조 (@)</span>
                  </div>
                  <div className="max-h-[200px] overflow-y-auto">
                    {mentionResults.length > 0 ? (
                      mentionResults.map((res, i) => (
                        <div
                          key={`${res.kind}-${res.path}-${res.line || 0}-${i}`}
                          role="option"
                          aria-selected={i === mentionIndex}
                          onClick={() => handleSelectMention(res)}
                          className={`px-3 py-2 text-[11px] cursor-pointer flex items-center gap-2 truncate transition-colors ${
                            i === mentionIndex 
                              ? 'bg-zinc-100 dark:bg-zinc-800 text-zinc-800 dark:text-zinc-200' 
                              : 'text-zinc-600 dark:text-zinc-400 hover:bg-zinc-50 dark:hover:bg-zinc-800/50'
                          }`}
                        >
                          <FileSpreadsheet size={11} className="text-zinc-400 shrink-0" />
                          <span className="truncate flex-1">
                            {res.kind === "symbol" ? res.label : res.path.replace(/\\/g, "/")}
                          </span>
                          {res.kind === "symbol" && (
                            <span className="text-[9px] text-zinc-400 shrink-0">:{res.line}</span>
                          )}
                        </div>
                      ))
                    ) : (
                      <div className="px-3 py-4 text-[11px] text-zinc-400 text-center">결과 없음</div>
                    )}
                  </div>
                </div>
              )}

              <textarea
                ref={textareaRef}
                rows={1}
                value={prompt}
                onChange={handlePromptChange}
                onKeyDown={handlePromptKeyDown}
                disabled={isGenerating || !canSend || !projectRoot}
                aria-label="에이전트 메시지 입력"
                placeholder={
                  !projectRoot
                    ? "Open a folder to chat with the agent…"
                    : !providerReady
                    ? "Connecting to Genesis Engine…"
                    : "Ask Genesis to build, fix, or explain… (@ for files)"
                }
                className="w-full block resize-none bg-transparent border-0 p-0 m-0 text-[13px] leading-5 focus:outline-none focus:ring-0 text-zinc-800 dark:text-zinc-100 placeholder:text-zinc-400 dark:placeholder:text-zinc-600 disabled:cursor-not-allowed min-h-5 max-h-[100px] overflow-hidden"
                style={{ height: COMPOSER_LINE_PX }}
              />
              
              <div className="flex items-center justify-between pt-1.5 border-t border-zinc-100/90 dark:border-zinc-800/90 select-none gap-2">
                <div className="flex items-center gap-2 min-w-0 flex-1">
                  <ComposerModelPicker
                    selectedModelId={selectedModelId}
                    onSelectModel={handleSelectModel}
                    disabled={isGenerating}
                  />
                  <div className="text-[10.5px] text-zinc-400 dark:text-zinc-600 truncate hidden sm:block">
                    {pendingPatches.length > 0
                      ? `Review ${pendingPatches.length} · Y keep / N undo`
                      : isGenerating
                      ? (status !== "Idle" && status !== "Done" ? status : "Agent is working…")
                      : "Enter to send · Shift+Enter newline"}
                  </div>
                </div>
                
                <div className="flex items-center gap-1.5 shrink-0">
                  {isGenerating ? (
                    <button
                      type="button"
                      onClick={handleStop}
                      aria-label="Stop"
                      title="Stop"
                      className="h-7 px-2.5 inline-flex items-center gap-1.5 bg-zinc-100 dark:bg-zinc-800 hover:bg-zinc-200 dark:hover:bg-zinc-700 active:scale-95 text-zinc-600 dark:text-zinc-300 rounded-lg transition-all text-[11px] font-medium"
                    >
                      <Square size={9} fill="currentColor" className="stroke-none" />
                      Stop
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => handleGenerate()}
                      disabled={!prompt.trim() || !canSend || !projectRoot}
                      aria-label="Send"
                      title="Send"
                      className="w-7 h-7 flex items-center justify-center bg-zinc-900 hover:bg-zinc-800 dark:bg-zinc-100 dark:hover:bg-zinc-200 active:scale-90 text-white dark:text-zinc-900 rounded-lg disabled:opacity-25 disabled:cursor-not-allowed disabled:active:scale-100 transition-all"
                    >
                      <ArrowUp size={13} className="stroke-[2.25]" />
                    </button>
                  )}
                </div>
              </div>
            </div>
          </footer>
        </aside>
      </div>
      <CustomDialog />
      <CommandPalette
        fileTree={fileTree}
        projectRoot={projectRoot}
        theme={theme}
        onToggleTheme={handleToggleTheme}
        selectedModelId={selectedModelId}
        onSelectModel={handleSelectModel}
        sidebarCollapsed={sidebarCollapsed}
        onToggleSidebar={handleToggleSidebar}
        autoApprove={autoApprove}
        onToggleAutoApprove={handleToggleAutoApprove}
        onCollapseExplorer={handleCollapseExplorer}
      />
    </div>
  );
}

export default App;
