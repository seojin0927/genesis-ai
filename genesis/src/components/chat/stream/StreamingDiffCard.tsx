import React, { useState } from "react";
import type { StreamBlock } from "../../../services/stream/streamProtocol";
import { languageBadge } from "../../../services/stream/streamProtocol";
import { VirtualDiffRows } from "./VirtualDiffRows";
import { FileCode2, Maximize2, Minimize2 } from "lucide-react";
import {
  CHAT_DIFF_COMPACT_ROWS,
  CHAT_DIFF_EXPANDED_ROWS,
} from "../../../services/stream/diff/diffBudget";

interface StreamingDiffCardProps {
  block: Extract<StreamBlock, { kind: "diff" }>;
  onOpenFile?: (path: string) => void;
}

function basename(path: string): string {
  return path.split(/[/\\]/).pop() || path;
}

export const StreamingDiffCard = React.memo(
  function StreamingDiffCard({ block, onOpenFile }: StreamingDiffCardProps) {
    const [expanded, setExpanded] = useState(false);
    const [localUncollapsed, setLocalUncollapsed] = useState(false);
    const badge = languageBadge(block.file);
    const name = basename(block.file);

    if (block.collapsed && !localUncollapsed) {
      return (
        <button
          type="button"
          onClick={() => {
            setLocalUncollapsed(true);
            setExpanded(true);
          }}
          className="w-full text-left rounded-lg border border-zinc-800 bg-zinc-900/50 px-3 py-2 text-[12px] text-zinc-400 hover:text-zinc-200 transition-colors"
        >
          <span className="text-sky-400 font-mono mr-2">{badge}</span>
          {name}
          <span className="ml-2 text-emerald-500">+{block.added}</span>
          <span className="ml-1 text-red-400">-{block.removed}</span>
          <span className="ml-2 opacity-60">collapsed · click to expand</span>
        </button>
      );
    }

    return (
      <div className="rounded-lg border border-zinc-700/80 bg-[#1e1e1e] overflow-hidden shadow-sm">
        <div className="flex items-center gap-2 px-2.5 py-1.5 border-b border-zinc-700/80 text-[12px] select-none">
          <FileCode2 size={13} className="text-zinc-500 shrink-0" />
          <span className="text-sky-400 font-semibold tracking-wide shrink-0">
            {badge}
          </span>
          <button
            type="button"
            title={block.file}
            onClick={() => onOpenFile?.(block.file)}
            className="truncate text-zinc-200 hover:text-white font-medium min-w-0"
          >
            {name}
          </button>
          <span className="ml-auto flex items-center gap-1.5 tabular-nums shrink-0">
            <span className="text-emerald-400">+{block.added}</span>
            <span className="text-red-400">-{block.removed}</span>
            {block.status === "streaming" && (
              <span className="ml-1 size-1.5 rounded-full bg-emerald-400/80 animate-pulse" />
            )}
          </span>
          <button
            type="button"
            title={expanded ? "미리보기 접기" : "미리보기 확장"}
            aria-label={expanded ? "미리보기 접기" : "미리보기 확장"}
            onClick={() => setExpanded((value) => !value)}
            className="ml-1 rounded p-0.5 text-zinc-500 hover:bg-zinc-700/70 hover:text-zinc-200 transition-colors"
          >
            {expanded ? <Minimize2 size={12} /> : <Maximize2 size={12} />}
          </button>
        </div>
        <VirtualDiffRows
          lines={block.lines}
          streaming={block.status === "streaming"}
          followTail={block.status === "streaming"}
          viewportRows={
            expanded ? CHAT_DIFF_EXPANDED_ROWS : CHAT_DIFF_COMPACT_ROWS
          }
        />
      </div>
    );
  },
  (prev, next) =>
    prev.block.rev === next.block.rev &&
    prev.block.id === next.block.id &&
    prev.onOpenFile === next.onOpenFile
);
