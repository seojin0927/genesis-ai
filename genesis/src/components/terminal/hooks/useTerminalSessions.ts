import { useState, useCallback, useMemo } from "react";
import type { ShellProfile, TerminalSession } from "../types";

let sessionCounter = 0;
const newSessionId = () => `term_${Date.now()}_${++sessionCounter}`;

function defaultShell(): ShellProfile {
  return typeof navigator !== "undefined" && navigator.userAgent.toLowerCase().includes("win")
    ? "powershell"
    : "bash";
}

function shellLabel(shell: ShellProfile): string {
  if (shell === "powershell") return "powershell";
  if (shell === "cmd") return "cmd";
  return "bash";
}

export function useTerminalSessions(projectRoot: string, projectName: string) {
  const [sessions, setSessions] = useState<TerminalSession[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [splitSessionId, setSplitSessionId] = useState<string | null>(null);

  const createSession = useCallback(
    (cwd?: string, shell?: ShellProfile) => {
      const sh = shell || defaultShell();
      const id = newSessionId();
      const name = `${shellLabel(sh)}...`;
      const session: TerminalSession = {
        id,
        name,
        shell: sh,
        cwd: cwd || projectRoot,
        isActive: true,
      };
      setSessions((prev) => [...prev, session]);
      setActiveSessionId(id);
      return id;
    },
    [projectRoot, projectName]
  );

  const closeSession = useCallback(
    (id: string) => {
      setSessions((prev) => {
        const next = prev.filter((s) => s.id !== id);
        if (activeSessionId === id) {
          setActiveSessionId(next[next.length - 1]?.id ?? null);
        }
        if (splitSessionId === id) {
          setSplitSessionId(null);
        }
        return next;
      });
    },
    [activeSessionId, splitSessionId]
  );

  const splitTerminal = useCallback(() => {
    if (!activeSessionId) return null;
    const id = createSession();
    setSplitSessionId(id);
    return id;
  }, [activeSessionId, createSession]);

  const activeSession = useMemo(
    () => sessions.find((s) => s.id === activeSessionId) ?? null,
    [sessions, activeSessionId]
  );

  const splitSession = useMemo(
    () => (splitSessionId ? sessions.find((s) => s.id === splitSessionId) ?? null : null),
    [sessions, splitSessionId]
  );

  return {
    sessions,
    activeSessionId,
    activeSession,
    splitSessionId,
    splitSession,
    setActiveSessionId,
    createSession,
    closeSession,
    splitTerminal,
    setSplitSessionId,
  };
}
