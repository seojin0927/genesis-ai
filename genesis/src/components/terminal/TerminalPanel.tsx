import React, { useState, useEffect, useCallback, useRef } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { AlertCircle } from "lucide-react";
import type { PanelTab, ShellProfile, TerminalPanelProps } from "./types";
import { TerminalPanelTabs } from "./TerminalPanelTabs";
import { TerminalSessionSidebar } from "./TerminalSessionSidebar";
import { TerminalToolbar } from "./TerminalToolbar";
import { TerminalOutputView } from "./TerminalOutputView";
import { TerminalPlaceholderView } from "./TerminalPlaceholderView";
import { TerminalXterm } from "./TerminalXterm";
import { useTerminalPty, getSessionOutputBuffer, subscribePtyExit } from "./hooks/useTerminalPty";
import { useTerminalSessions } from "./hooks/useTerminalSessions";
import { TerminalService } from "../../services/terminal/terminal";

const MIN_HEIGHT = 35;
const DEFAULT_HEIGHT = 300;
const MAX_HEIGHT = 700;
const COLLAPSED_HEIGHT = 35;

function shellExecutable(shell: ShellProfile): string {
  if (shell === "cmd") return "cmd.exe";
  if (shell === "bash") return "bash";
  return "powershell.exe";
}

export const TerminalPanel: React.FC<TerminalPanelProps> = ({
  projectRoot,
  projectName,
  theme = "dark",
  onOpenFile,
  onAskAgent,
  height: externalHeight,
}) => {
  const inTauri = isTauri();
  const [isOpen, setIsOpen] = useState(true);
  const [panelHeight, setPanelHeight] = useState(DEFAULT_HEIGHT);
  const [panelTab, setPanelTab] = useState<PanelTab>("terminal");
  const [erroredSessions, setErroredSessions] = useState<Set<string>>(new Set());
  const [spawnErrors, setSpawnErrors] = useState<Map<string, string>>(new Map());
  const dragRef = useRef<{ startY: number; startH: number } | null>(null);

  const { spawn, write, resize, kill } = useTerminalPty();
  const {
    sessions,
    activeSessionId,
    splitSessionId,
    setActiveSessionId,
    createSession,
    closeSession,
    splitTerminal,
  } = useTerminalSessions(projectRoot, projectName);

  const spawnedRef = useRef<Map<string, ShellProfile>>(new Map());

  const effectiveHeight = externalHeight ?? (isOpen ? panelHeight : COLLAPSED_HEIGHT);
  const useExternalHeight = externalHeight !== undefined;

  const ensureSpawned = useCallback(
    async (sessionId: string, cwd: string, shell: ShellProfile, cols = 80, rows = 24) => {
      if (!inTauri || spawnedRef.current.has(sessionId)) return;
      try {
        await spawn(sessionId, cwd, cols, rows, shellExecutable(shell));
        spawnedRef.current.set(sessionId, shell);
        setSpawnErrors((prev) => {
          const next = new Map(prev);
          next.delete(sessionId);
          return next;
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setSpawnErrors((prev) => new Map(prev).set(sessionId, msg));
        throw err;
      }
    },
    [inTauri, spawn]
  );

  const waitForSpawn = useCallback(async (sessionId: string, timeoutMs = 5000) => {
    const deadline = Date.now() + timeoutMs;
    while (!spawnedRef.current.has(sessionId) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    if (!spawnedRef.current.has(sessionId)) {
      throw new Error("터미널 세션 시작 시간이 초과되었습니다.");
    }
  }, []);

  useEffect(() => {
    if (projectRoot && sessions.length === 0) {
      createSession(projectRoot);
    }
  }, [projectRoot, sessions.length, createSession]);

  useEffect(() => {
    return subscribePtyExit((sessionId) => {
      setErroredSessions((prev) => new Set(prev).add(sessionId));
    });
  }, []);

  const handleSessionReady = useCallback(
    (sessionId: string, cwd: string, shell: ShellProfile) => async (cols: number, rows: number) => {
      try {
        await ensureSpawned(sessionId, cwd, shell, cols, rows);
        await resize(sessionId, cols, rows);
      } catch {
        // spawn error is stored in spawnErrors state
      }
    },
    [ensureSpawned, resize]
  );

  const handleSessionData = useCallback(
    (sessionId: string) => (data: string) => {
      write(sessionId, data);
    },
    [write]
  );

  const handleSessionResize = useCallback(
    (sessionId: string) => (cols: number, rows: number) => {
      resize(sessionId, cols, rows);
    },
    [resize]
  );

  const handleNewTerminal = useCallback(
    (shell?: ShellProfile) => {
      if (!projectRoot) return;
      createSession(projectRoot, shell);
      setPanelTab("terminal");
      setIsOpen(true);
    },
    [projectRoot, createSession]
  );

  const handleCloseSession = useCallback(
    async (id: string) => {
      await kill(id);
      spawnedRef.current.delete(id);
      setErroredSessions((prev) => {
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
      setSpawnErrors((prev) => {
        const next = new Map(prev);
        next.delete(id);
        return next;
      });
      closeSession(id);
    },
    [kill, closeSession]
  );

  const handleOpenPath = useCallback(
    (path: string, line?: number) => {
      onOpenFile?.(path, line);
    },
    [onOpenFile]
  );

  useEffect(() => {
    window.__genesisTerminalRunAI = async (command: string, cwd?: string) => {
      let sid = activeSessionId;
      if (!sid && projectRoot) {
        sid = createSession(cwd || projectRoot);
        await waitForSpawn(sid);
      }
      if (!sid) throw new Error("활성 터미널 세션이 없습니다.");

      const prefix = "\x1b[35m[AI Agent]\x1b[0m\r\n";
      await write(sid, prefix);
      await write(sid, `${command}\r`);

      await new Promise((r) => setTimeout(r, 1500));
      const output = getSessionOutputBuffer(sid).slice(-8000);
      TerminalService.recordLog({
        command,
        cwd: cwd || projectRoot,
        output,
        timestamp: Date.now(),
        executor: "ai",
      });
      return output;
    };
    return () => {
      delete window.__genesisTerminalRunAI;
    };
  }, [activeSessionId, projectRoot, createSession, waitForSpawn, write]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey && e.key === "`") {
        e.preventDefault();
        setIsOpen((p) => !p);
      }
      if (e.ctrlKey && e.shiftKey && e.key === "`") {
        e.preventDefault();
        handleNewTerminal();
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k" && panelTab === "terminal") {
        e.preventDefault();
        onAskAgent?.("터미널에서 도움이 필요합니다. 현재 상황을 분석해 주세요.");
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [handleNewTerminal, onAskAgent, panelTab]);

  const handleDragStart = (e: React.MouseEvent) => {
    if (useExternalHeight) return;
    e.preventDefault();
    dragRef.current = { startY: e.clientY, startH: panelHeight };
    const onMove = (ev: MouseEvent) => {
      if (!dragRef.current) return;
      const delta = dragRef.current.startY - ev.clientY;
      const newH = Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT + 40, dragRef.current.startH + delta));
      setPanelHeight(newH);
      if (!isOpen) setIsOpen(true);
    };
    const onUp = () => {
      dragRef.current = null;
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  const handleMaximize = () => {
    if (useExternalHeight) return;
    setPanelHeight((h) => (h >= MAX_HEIGHT - 20 ? DEFAULT_HEIGHT : MAX_HEIGHT));
    setIsOpen(true);
  };

  const renderXterm = (sessionId: string, cwd: string, shell: ShellProfile, active: boolean) => (
    <TerminalXterm
      key={sessionId}
      sessionId={sessionId}
      cwd={cwd}
      isActive={active}
      theme={theme}
      onReady={handleSessionReady(sessionId, cwd, shell)}
      onData={handleSessionData(sessionId)}
      onResize={handleSessionResize(sessionId)}
      onOpenPath={handleOpenPath}
    />
  );

  const renderPanelBody = () => {
    if (panelTab === "output") return <TerminalOutputView />;
    if (panelTab === "problems") {
      return <TerminalPlaceholderView title="Problems" description="No problems have been detected." />;
    }
    if (panelTab === "debug") {
      return <TerminalPlaceholderView title="Debug Console" description="No debug output." />;
    }
    if (panelTab === "ports") {
      return <TerminalPlaceholderView title="Ports" description="No forwarded ports." />;
    }

    // Terminal tab
    if (!projectRoot) {
      return (
        <div className="flex-1 flex flex-col items-center justify-center gap-2 text-zinc-500">
          <AlertCircle size={24} className="text-zinc-600" />
          <p className="text-[12px]">폴더를 열어 프로젝트를 먼저 선택해 주세요.</p>
        </div>
      );
    }
    if (!inTauri) {
      return (
        <div className="flex-1 flex items-center justify-center text-zinc-500 text-[12px]">
          Tauri 데스크톱 앱에서만 터미널을 사용할 수 있습니다.
        </div>
      );
    }

    return (
      <div className="flex flex-1 min-h-0">
        <div className={`flex-1 min-w-0 flex ${splitSessionId ? "flex-row" : "flex-col"}`}>
          {sessions.map((sess) => (
            <div
              key={sess.id}
              className={`relative ${
                splitSessionId
                  ? sess.id === activeSessionId || sess.id === splitSessionId
                    ? "flex-1 min-w-0 border-r border-zinc-200 dark:border-zinc-800 last:border-r-0"
                    : "hidden"
                  : sess.id === activeSessionId
                  ? "flex-1 min-h-0"
                  : "hidden"
              }`}
            >
              {spawnErrors.has(sess.id) && (
                <div className="absolute inset-0 z-20 flex items-center justify-center bg-zinc-950/90 px-4">
                  <div className="flex items-start gap-2 text-red-400 text-[11px] max-w-md">
                    <AlertCircle size={14} className="shrink-0 mt-0.5" />
                    <span>터미널 시작 실패: {spawnErrors.get(sess.id)}</span>
                  </div>
                </div>
              )}
              {renderXterm(
                sess.id,
                sess.cwd,
                sess.shell,
                sess.id === activeSessionId || sess.id === splitSessionId
              )}
            </div>
          ))}
        </div>
        <TerminalSessionSidebar
          sessions={sessions}
          activeSessionId={activeSessionId}
          erroredSessionIds={erroredSessions}
          onSelect={setActiveSessionId}
          onClose={handleCloseSession}
        />
      </div>
    );
  };

  return (
    <div
      className="bg-white dark:bg-zinc-950 flex flex-col shrink-0 h-full"
      style={{ height: effectiveHeight, minHeight: COLLAPSED_HEIGHT }}
    >
      {!useExternalHeight && isOpen && (
        <div
          onMouseDown={handleDragStart}
          className="h-[3px] bg-transparent hover:bg-zinc-300/60 dark:hover:bg-zinc-600/40 cursor-ns-resize shrink-0"
        />
      )}

      {/* Panel header — matches WorkspaceTabs / editor chrome */}
      <div className="h-[35px] flex items-center border-b border-zinc-200 dark:border-zinc-800 bg-zinc-50/80 dark:bg-zinc-900/50 shrink-0 select-none min-w-0">
        <TerminalPanelTabs active={panelTab} onChange={setPanelTab} />
        <div className="flex-1 min-w-0" />
        {panelTab === "terminal" && (
          <TerminalToolbar
            isOpen={isOpen}
            onNewTerminal={handleNewTerminal}
            onSplit={() => splitTerminal()}
            onToggle={handleMaximize}
            onClose={() => setIsOpen(false)}
          />
        )}
      </div>

      {isOpen && (
        <div className="flex flex-col flex-1 min-h-0 bg-white dark:bg-zinc-950">
          {renderPanelBody()}
        </div>
      )}
    </div>
  );
};

