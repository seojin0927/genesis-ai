import React from "react";
import type { PanelTab } from "./types";

interface TerminalPanelTabsProps {
  active: PanelTab;
  onChange: (tab: PanelTab) => void;
}

const PANEL_TABS: { id: PanelTab; label: string }[] = [
  { id: "problems", label: "Problems" },
  { id: "output", label: "Output" },
  { id: "debug", label: "Debug Console" },
  { id: "terminal", label: "Terminal" },
  { id: "ports", label: "Ports" },
];

export const TerminalPanelTabs: React.FC<TerminalPanelTabsProps> = ({ active, onChange }) => (
  <div className="flex items-center h-full min-w-0 overflow-x-auto scrollbar-none px-1">
    {PANEL_TABS.map((tab) => (
      <button
        key={tab.id}
        type="button"
        onClick={() => onChange(tab.id)}
        className={`h-8 px-2.5 text-[11px] font-medium whitespace-nowrap transition-colors rounded-t border-b-2 ${
          active === tab.id
            ? "text-zinc-900 dark:text-zinc-100 border-zinc-900 dark:border-zinc-100"
            : "text-zinc-500 dark:text-zinc-500 border-transparent hover:text-zinc-700 dark:hover:text-zinc-300"
        }`}
      >
        {tab.label}
      </button>
    ))}
  </div>
);
