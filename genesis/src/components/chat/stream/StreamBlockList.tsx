import React from "react";
import type { StreamBlock } from "../../../services/stream/streamProtocol";
import { StreamingDiffCard } from "./StreamingDiffCard";
import { MetaActionLine } from "./MetaActionLine";
import { StreamTextBlock } from "./StreamTextBlock";

interface StreamBlockListProps {
  blocks: StreamBlock[];
  theme: "dark" | "light";
  onOpenFile?: (path: string) => void;
}

export const StreamBlockList = React.memo(function StreamBlockList({
  blocks,
  theme,
  onOpenFile,
}: StreamBlockListProps) {
  if (!blocks.length) return null;

  return (
    <div className="flex flex-col gap-2.5 w-full">
      {blocks.map((block) => {
        if (block.kind === "meta") {
          return <MetaActionLine key={block.id} block={block} />;
        }
        if (block.kind === "diff") {
          return (
            <StreamingDiffCard
              key={block.id}
              block={block}
              onOpenFile={onOpenFile}
            />
          );
        }
        if (block.kind === "text") {
          return (
            <StreamTextBlock
              key={block.id}
              text={block.text}
              theme={theme}
              partial={block.partial}
            />
          );
        }
        // think blocks rendered in ChatMessageView collapsible — skip duplicate
        if (block.kind === "think") return null;
        return null;
      })}
    </div>
  );
});
