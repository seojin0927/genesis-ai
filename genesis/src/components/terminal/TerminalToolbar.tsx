import React, { useState, useRef, useEffect } from "react";
import { Plus, ChevronDown, Columns2, ChevronUp, X } from "lucide-react";
import type { ShellProfile } from "./types";

interface TerminalToolbarProps {
  isOpen: boolean;
  onNewTerminal: (shell?: ShellProfile) => void;
  onSplit: () => void;
  onToggle: () => void;
  onClose: () => void;
}

export const TerminalToolbar: React.FC<TerminalToolbarProps> = ({
  isOpen,
  onNewTerminal,
  onSplit,
  onToggle,
  onClose,
}) => {
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!menuOpen) return;
    const onClick = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };
    window.addEventListener("mousedown", onClick);
    return () => window.removeEventListener("mousedown", onClick);
  }, [menuOpen]);

  const shellOptions: { id: ShellProfile; label: string }[] = [
    { id: "powershell", label: "PowerShell" },
    { id: "cmd", label: "Command Prompt" },
  ];

  return (
    <div className="flex items-center gap-0.5 shrink-0 pr-1">
      <button
        type="button"
        onClick={() => onNewTerminal()}
        className="toolbar-btn"
        title="New Terminal (Ctrl+Shift+`)"
      >
        <Plus size={14} />
      </button>

      <div className="relative" ref={menuRef}>
        <button
          type="button"
          onClick={() => setMenuOpen((v) => !v)}
          className="toolbar-btn"
          title="Select Default Profile"
        >
          <ChevronDown size={14} />
        </button>
        {menuOpen && (
          <div className="absolute right-0 top-full mt-0.5 z-50 min-w-[160px] py-1 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 shadow-lg">
            {shellOptions.map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => {
                  onNewTerminal(opt.id);
                  setMenuOpen(false);
                }}
                className="w-full px-3 py-1.5 text-left text-[11px] text-zinc-700 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition-colors"
              >
                {opt.label}
              </button>
            ))}
          </div>
        )}
      </div>

      <button type="button" onClick={onSplit} className="toolbar-btn" title="Split Terminal">
        <Columns2 size={14} />
      </button>
      <button
        type="button"
        onClick={onToggle}
        className="toolbar-btn"
        title={isOpen ? "Maximize Panel Size" : "Restore Panel Size"}
      >
        <ChevronUp size={14} />
      </button>
      <button type="button" onClick={onClose} className="toolbar-btn" title="Close Panel">
        <X size={14} />
      </button>
    </div>
  );
};
