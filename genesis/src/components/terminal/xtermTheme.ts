import type { ITheme, ITerminalOptions } from "@xterm/xterm";

const darkTheme: ITheme = {
  background: "#0d0d0e",
  foreground: "#d4d4d4",
  cursor: "#a1a1aa",
  cursorAccent: "#0d0d0e",
  selectionBackground: "rgba(113, 113, 122, 0.35)",
  selectionForeground: "#fafafa",
  black: "#27272a",
  red: "#f87171",
  green: "#4ade80",
  yellow: "#fbbf24",
  blue: "#60a5fa",
  magenta: "#c084fc",
  cyan: "#22d3ee",
  white: "#e4e4e7",
  brightBlack: "#52525b",
  brightRed: "#fca5a5",
  brightGreen: "#86efac",
  brightYellow: "#fde68a",
  brightBlue: "#93c5fd",
  brightMagenta: "#d8b4fe",
  brightCyan: "#67e8f9",
  brightWhite: "#fafafa",
};

const lightTheme: ITheme = {
  background: "#ffffff",
  foreground: "#18181b",
  cursor: "#52525b",
  cursorAccent: "#ffffff",
  selectionBackground: "rgba(9, 9, 11, 0.12)",
  selectionForeground: "#18181b",
  black: "#e4e4e7",
  red: "#dc2626",
  green: "#16a34a",
  yellow: "#ca8a04",
  blue: "#2563eb",
  magenta: "#9333ea",
  cyan: "#0891b2",
  white: "#3f3f46",
  brightBlack: "#a1a1aa",
  brightRed: "#ef4444",
  brightGreen: "#22c55e",
  brightYellow: "#eab308",
  brightBlue: "#3b82f6",
  brightMagenta: "#a855f7",
  brightCyan: "#06b6d4",
  brightWhite: "#09090b",
};

export function getXtermOptions(theme: "light" | "dark" = "dark"): ITerminalOptions {
  return {
    theme: theme === "dark" ? darkTheme : lightTheme,
    fontFamily: "'JetBrains Mono', 'Cascadia Code', Consolas, monospace",
    fontSize: 13,
    lineHeight: 1.35,
    cursorBlink: true,
    cursorStyle: "block",
    scrollback: 5000,
    allowProposedApi: true,
  };
}
