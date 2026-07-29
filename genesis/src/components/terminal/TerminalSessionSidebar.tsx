import React from "react";
import { Terminal, AlertTriangle, X } from "lucide-react";
import type { TerminalSession } from "./types";

interface TerminalSessionSidebarProps {
  sessions: TerminalSession[];
  activeSessionId: string | null;
  erroredSessionIds: Set<string>;
  onSelect: (id: string) => void;
  onClose?: (id: string) => void;
}

export const TerminalSessionSidebar: React.FC<TerminalSessionSidebarProps> = ({
  sessions,
  activeSessionId,
  erroredSessionIds,
  onSelect,
  onClose,
}) => {
  if (sessions.length === 0) return null;

  const displayName = (sess: TerminalSession) => {
    const base = sess.shell === "powershell" ? "powershell" : sess.shell;
    return base;
  };

  return (
    <div className="w-[min(148px,32%)] min-w-[72px] shrink-0 border-l border-zinc-200 dark:border-zinc-800 bg-zinc-50/80 dark:bg-zinc-900/40 flex flex-col overflow-y-auto overflow-x-hidden select-none">
      {sessions.map((sess) => {
        const isActive = sess.id === activeSessionId;
        const hasError = erroredSessionIds.has(sess.id);
        return (
          <div
            key={sess.id}
            className={`group flex items-center w-full min-w-0 ${
              isActive
                ? "bg-zinc-200/70 dark:bg-zinc-800/80"
                : "hover:bg-zinc-100 dark:hover:bg-zinc-800/40"
            }`}
          >
            <button
              type="button"
              onClick={() => onSelect(sess.id)}
              title={sess.name}
              className={`flex items-center gap-1.5 flex-1 min-w-0 px-2 py-1.5 text-left text-[10.5px] transition-colors ${
                isActive
                  ? "text-zinc-900 dark:text-zinc-100"
                  : "text-zinc-500 dark:text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200"
              }`}
            >
              {hasError ? (
                <AlertTriangle size={11} className="shrink-0 text-amber-500" />
              ) : (
                <Terminal size={11} className={`shrink-0 ${isActive ? "text-zinc-600 dark:text-zinc-300" : "text-zinc-400"}`} />
              )}
              <span className="truncate min-w-0">{displayName(sess)}</span>
            </button>
            {sessions.length > 1 && onClose && (
              <button
                type="button"
                onClick={() => onClose(sess.id)}
                className="opacity-0 group-hover:opacity-100 p-1 mr-0.5 text-zinc-400 hover:text-red-500 transition-opacity shrink-0"
                title="Close terminal"
              >
                <X size={10} />
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
};
