import type { TaskItem } from "../../services/agent/planner";
import type { StreamBlock } from "../../services/stream/streamProtocol";

export interface ChatContextFile {
  path: string;
  type: "file" | "selection";
  content?: string;
  lines?: [number, number];
}

export interface ToolLogEntry {
  type: "info" | "tool_call" | "tool_response" | "error" | "done" | "think";
  message: string;
  toolName?: string;
  success?: boolean;
  agentRole?: "planner" | "coder" | "verifier";
  /** True when this error stop is a budget/limit hit (not a real failure) — UI can offer a "Continue" action. */
  recoverable?: boolean;
  timestamp: number;
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  /** Structured stream timeline (text / diff cards / meta). Preferred over content when present. */
  blocks?: StreamBlock[];
  contextFiles?: ChatContextFile[];
  reasoning?: string;
  toolLogs?: ToolLogEntry[];
  tasks?: TaskItem[];
  planRationale?: string;
  intentSummary?: string;
  isDone?: boolean;
  isError?: boolean;
  isCancelled?: boolean;
  /** True when the stop was a budget/limit hit rather than a real failure — shows a "Continue" action. */
  recoverable?: boolean;
  doneMessage?: string;
  verification?: {
    status: "running" | "passed" | "failed";
    summary: string;
    log?: string;
  };
  timestamp: number;
}

export function formatChatTime(ts: number): string {
  return new Date(ts).toLocaleTimeString("ko-KR", {
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function fileBasename(path: string): string {
  return path.split(/[/\\]/).pop() || path;
}
