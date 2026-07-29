import React from "react";
import { PendingPatch } from "../services/agent/approvalManager";

interface DiffViewerProps {
  activePatch?: PendingPatch;
}

export const DiffViewer: React.FC<DiffViewerProps> = ({ activePatch }) => {
  if (!activePatch) return null;

  return (
    <div className="absolute inset-0 z-40 bg-white/60 dark:bg-[#1e1e1e]/60 backdrop-blur-[1px] flex flex-col font-mono text-[13px] leading-relaxed overflow-hidden">
      {/* Code diff list */}
      <div className="flex-1 overflow-auto p-4 md:p-6 pb-24 scrollbar-thin">
        <div className="min-w-max bg-white dark:bg-[#1e1e1e] border border-zinc-200 dark:border-zinc-800 rounded-lg shadow-2xl overflow-hidden">
          {activePatch.diffLines.map((line, idx) => {
            let lineBg = "";
            let prefix = "  ";
            let textClass = "";

            if (line.type === "added") {
              lineBg = "bg-emerald-500/10 border-l-2 border-emerald-500/60";
              textClass = "text-emerald-800 dark:text-emerald-400";
              prefix = "+ ";
            } else if (line.type === "removed") {
              lineBg = "bg-red-500/10 border-l-2 border-red-500/60";
              textClass = "text-red-800 dark:text-red-400 line-through decoration-red-500/30";
              prefix = "- ";
            } else {
              lineBg = "border-l-2 border-transparent";
              textClass = "text-zinc-600 dark:text-zinc-400";
            }

            return (
              <div key={idx} className={`flex items-start whitespace-pre px-2 py-[1px] ${lineBg}`}>
                {/* Line markers */}
                <span className="w-10 select-none text-right pr-3 text-zinc-400 dark:text-zinc-600 text-[11px] leading-[20px]">
                  {line.oldLineNumber || ""}
                </span>
                <span className="w-10 select-none text-right pr-3 text-zinc-400 dark:text-zinc-600 border-r border-zinc-200/50 dark:border-zinc-800/50 text-[11px] leading-[20px]">
                  {line.newLineNumber || ""}
                </span>
                <span className={`pl-4 tracking-tight ${textClass}`}>{prefix}{line.content}</span>
              </div>
            );
          })}
        </div>
      </div>

      {/* Floating Action Buttons (Bottom Right) */}
      <div className="absolute bottom-6 right-8 flex items-center gap-2 select-none animate-in slide-in-from-bottom-2">
        <button
          onClick={(e) => { e.stopPropagation(); activePatch.onReject(); }}
          className="flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-zinc-800 hover:bg-zinc-700 text-zinc-200 dark:bg-zinc-200 dark:hover:bg-white dark:text-zinc-800 text-[11px] font-semibold transition-colors shadow-lg"
          title="거절 (N)"
          aria-label="변경 거절"
        >
          <span>Undo</span>
          <span className="opacity-50 font-sans ml-1 text-[10px]">N</span>
        </button>
        <button
          onClick={(e) => { e.stopPropagation(); activePatch.onApprove(activePatch.proposedContent); }}
          className="flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-emerald-600 hover:bg-emerald-500 text-white text-[11px] font-semibold transition-colors shadow-lg"
          title="승인 (Y)"
          aria-label="변경 승인"
        >
          <span>Keep</span>
          <span className="opacity-70 font-sans ml-1 text-[10px]">Y</span>
        </button>
      </div>
    </div>
  );
};

