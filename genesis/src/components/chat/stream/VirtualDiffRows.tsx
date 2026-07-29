import React, { useCallback, useMemo, useRef, useState } from "react";
import type { DiffLineView } from "../../../services/stream/streamProtocol";
import {
  CHAT_DIFF_COMPACT_ROWS,
  ROW_HEIGHT_PX,
  VIRTUAL_OVERSCAN,
} from "../../../services/stream/diff/diffBudget";

interface VirtualDiffRowsProps {
  lines: readonly DiffLineView[];
  streaming: boolean;
  followTail?: boolean;
  viewportRows?: number;
}

function rowClass(type: DiffLineView["type"]): string {
  if (type === "added") {
    return "bg-emerald-500/15 text-emerald-300";
  }
  if (type === "removed") {
    return "bg-red-500/15 text-red-300/90 line-through decoration-red-500/30 opacity-80";
  }
  return "text-zinc-400";
}

function prefix(type: DiffLineView["type"]): string {
  if (type === "added") return "+";
  if (type === "removed") return "-";
  return " ";
}

const DiffRow = React.memo(function DiffRow({
  line,
  top,
}: {
  line: DiffLineView;
  top: number;
}) {
  return (
    <div
      className={`absolute left-0 right-0 px-2 font-mono text-[12px] leading-[20px] whitespace-pre ${rowClass(line.type)}`}
      style={{ top, height: ROW_HEIGHT_PX }}
    >
      <span className="select-none opacity-50 mr-2">{prefix(line.type)}</span>
      {line.content || " "}
    </div>
  );
});

export const VirtualDiffRows: React.FC<VirtualDiffRowsProps> = ({
  lines,
  streaming,
  followTail,
  viewportRows = CHAT_DIFF_COMPACT_ROWS,
}) => {
  const scrollerRef = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const displayCount = Math.max(lines.length, 1);
  // `lines` can be a bounded tail window. Using the source file's total line
  // count here creates blank scroll regions because those omitted rows have no
  // corresponding DiffLineView.
  const extentRows = Math.min(displayCount, 400);
  const extent = extentRows * ROW_HEIGHT_PX;
  const viewport = Math.max(1, viewportRows) * ROW_HEIGHT_PX;

  const onScroll = useCallback(() => {
    const el = scrollerRef.current;
    if (!el) return;
    setScrollTop(el.scrollTop);
  }, []);

  // Follow tail while streaming
  React.useEffect(() => {
    if (!streaming || !followTail) return;
    const el = scrollerRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [streaming, followTail, lines.length, viewportRows]);

  const { start, end } = useMemo(() => {
    const startIdx = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT_PX) - VIRTUAL_OVERSCAN);
    const visible = Math.ceil(viewport / ROW_HEIGHT_PX) + VIRTUAL_OVERSCAN * 2;
    const endIdx = Math.min(lines.length, startIdx + visible);
    return { start: startIdx, end: endIdx };
  }, [scrollTop, lines.length, viewport]);

  const slice = lines.slice(start, end);

  return (
    <div
      ref={scrollerRef}
      onScroll={onScroll}
      className="relative overflow-auto custom-scrollbar"
      style={{ maxHeight: viewport }}
    >
      <div className="relative" style={{ height: Math.max(extent, slice.length * ROW_HEIGHT_PX) }}>
        {slice.map((line, i) => {
          const idx = start + i;
          return (
            <DiffRow
              key={`${idx}:${line.type}:${line.content.slice(0, 24)}`}
              line={line}
              top={idx * ROW_HEIGHT_PX}
            />
          );
        })}
      </div>
    </div>
  );
};
