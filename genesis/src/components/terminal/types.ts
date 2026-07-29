export type ShellProfile = "powershell" | "cmd" | "bash";

export interface TerminalSession {
  id: string;
  name: string;
  shell: ShellProfile;
  cwd: string;
  isActive: boolean;
}

export type PanelTab = "problems" | "output" | "debug" | "terminal" | "ports";

export interface TerminalPanelProps {
  projectRoot: string;
  projectName: string;
  theme?: "light" | "dark";
  onOpenFile?: (path: string, line?: number) => void;
  onAskAgent?: (message: string) => void;
  /** External panel height (px) — when set, internal resize handle is hidden */
  height?: number | string;
}
