import React from "react";
import { MarkdownLite } from "../../MarkdownLite";

interface StreamTextBlockProps {
  text: string;
  theme: "dark" | "light";
  partial?: boolean;
}

export const StreamTextBlock = React.memo(
  function StreamTextBlock({ text, theme }: StreamTextBlockProps) {
    if (!text) return null;
    return (
      <div className="text-[13.5px] text-zinc-700 dark:text-zinc-300 leading-[1.6]">
        <MarkdownLite text={text} theme={theme} />
      </div>
    );
  },
  (a, b) => a.text === b.text && a.theme === b.theme && a.partial === b.partial
);
