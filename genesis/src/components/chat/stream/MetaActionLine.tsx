import React from "react";
import type { StreamBlock } from "../../../services/stream/streamProtocol";

interface MetaActionLineProps {
  block: Extract<StreamBlock, { kind: "meta" }>;
}

export const MetaActionLine = React.memo(
  function MetaActionLine({ block }: MetaActionLineProps) {
    return (
      <div
        className="text-[12px] text-zinc-500 dark:text-zinc-500 leading-snug select-none"
        title={block.detail}
      >
        {block.label}
        {block.detail && block.variant === "tool" ? (
          <span className="opacity-50 ml-1.5 font-mono text-[10.5px]">
            {block.detail.split(/[/\\]/).pop()}
          </span>
        ) : null}
      </div>
    );
  },
  (a, b) => a.block.rev === b.block.rev && a.block.id === b.block.id
);
