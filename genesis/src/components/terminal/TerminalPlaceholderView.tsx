import React from "react";

interface TerminalPlaceholderViewProps {
  title: string;
  description?: string;
}

export const TerminalPlaceholderView: React.FC<TerminalPlaceholderViewProps> = ({
  title,
  description = "No data available.",
}) => (
  <div className="flex-1 flex flex-col items-center justify-center text-zinc-600 text-[12px] select-none gap-1">
    <span className="text-zinc-500">{title}</span>
    <span className="text-[11px] text-zinc-600">{description}</span>
  </div>
);
